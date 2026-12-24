import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { postgresTuning, type PostgresTuningMode } from '../../src/services/postgres-tuning.js';
import { buildAccessoryRunCommand } from '../../src/services/accessory.service.js';
import { composition, runCompose } from '../../src/compose/compile.js';
import { backend, fleet, postgres, server, type Resource } from '../../src/compose/resources.js';

/** Runs the real shell arithmetic with a server size of our choosing. */
function settingsOn(mode: PostgresTuningMode, memoryMb: number, cores: number): string {
  const tuning = postgresTuning(mode);
  const steps = tuning.preamble.split('; ').filter((step) => step.trim().length > 0);
  // The first two steps read the real machine; replace them.
  const script = [
    `pg_mem=${memoryMb}`,
    `pg_cores=${cores}`,
    ...steps.slice(2),
    `echo ${tuning.dockerArgs} ${tuning.serverArgs} spec${tuning.specSuffix}`,
  ].join('; ');
  return execFileSync('sh', ['-c', script], { encoding: 'utf8' }).trim();
}

describe('postgresTuning', () => {
  it('reads memory and cores on the server', () => {
    const { preamble } = postgresTuning('shared');
    expect(preamble).toContain('/proc/meminfo');
    expect(preamble).toContain('pg_cores=$(nproc)');
  });

  it('plans for half the memory of a server shared with apps', () => {
    const out = settingsOn('shared', 4096, 2);
    expect(out).toContain('shared_buffers=512MB');
    expect(out).toContain('effective_cache_size=1536MB');
    expect(out).toContain('maintenance_work_mem=128MB');
    expect(out).toContain('work_mem=5MB');
    expect(out).toContain('max_parallel_workers=8');
    expect(out).toContain('max_parallel_workers_per_gather=2');
    expect(out).toContain('--shm-size 256m');
  });

  it('plans for all the memory of a dedicated server', () => {
    const out = settingsOn('dedicated', 16384, 8);
    expect(out).toContain('shared_buffers=4096MB');
    expect(out).toContain('effective_cache_size=12288MB');
    expect(out).toContain('maintenance_work_mem=1024MB');
    expect(out).toContain('work_mem=40MB');
    expect(out).toContain('max_worker_processes=8');
    expect(out).toContain('max_parallel_workers=8');
    expect(out).toContain('max_parallel_workers_per_gather=4');
  });

  it('never goes below PostgreSQL defaults on a tiny server', () => {
    const out = settingsOn('shared', 512, 1);
    expect(out).toContain('shared_buffers=128MB');
    expect(out).toContain('work_mem=4MB');
    expect(out).toContain('maintenance_work_mem=64MB');
    expect(out).toContain('--shm-size 64m');
  });

  it('caps maintenance_work_mem and work_mem on a very large server', () => {
    const out = settingsOn('dedicated', 262144, 64);
    expect(out).toContain('max_worker_processes=64');
    expect(out).toContain('max_parallel_workers=64');
    expect(out).toContain('maintenance_work_mem=2048MB');
    expect(out).toContain('work_mem=64MB');
    expect(out).toContain('max_parallel_workers_per_gather=4');
  });

  it('puts the server size in the spec, so a resized server is retuned', () => {
    expect(settingsOn('shared', 4096, 2)).toContain('spec-shared-4096-2');
    expect(settingsOn('dedicated', 8192, 4)).toContain('spec-dedicated-8192-4');
  });
});

describe('buildAccessoryRunCommand with tuning', () => {
  it('passes the settings to the postgres server after the image', () => {
    const cmd = buildAccessoryRunCommand('database', {
      image: 'postgres:17',
      postgresTuning: 'shared',
    });
    expect(cmd).toContain(`'postgres:17' -c "shared_buffers=\${pg_sb}MB"`);
    expect(cmd).toContain('--shm-size "${pg_shm}m" \'postgres:17\'');
  });

  it('adds nothing for an accessory without tuning', () => {
    const cmd = buildAccessoryRunCommand('cache', { image: 'redis:7' });
    expect(cmd).not.toContain('shared_buffers');
    expect(cmd).not.toContain('--shm-size');
  });
});

describe('buildAccessoryRunCommand keeps an unchanged container', () => {
  it('compares the running container with the wanted spec and image before replacing it', () => {
    const cmd = buildAccessoryRunCommand('cache', { image: 'redis:7' });
    const check = cmd.indexOf('if [ ');
    const remove = cmd.indexOf('sudo docker rm -f');
    const run = cmd.indexOf('sudo docker run');
    expect(cmd).toContain('{{index .Config.Labels "shipnode.spec"}} {{.State.Running}} {{.Image}}');
    expect(cmd).toContain("sudo docker image inspect -f '{{.Id}}' 'redis:7'");
    expect(cmd).toContain("echo 'shipnode-cache is unchanged, left running'");
    expect(check).toBeGreaterThan(cmd.indexOf('sudo docker pull'));
    expect(remove).toBeGreaterThan(check);
    expect(run).toBeGreaterThan(remove);
    expect(cmd).toContain('--label "shipnode.spec=$spec"');
  });

  it('gives a different spec when any setting changes, and the same one when none does', () => {
    const spec = (cmd: string): string => /spec="([^"]+)"/.exec(cmd)?.[1] ?? '';
    const base = buildAccessoryRunCommand('cache', { image: 'redis:7', env: { A: '1' } });
    const same = buildAccessoryRunCommand('cache', { image: 'redis:7', env: { A: '1' } });
    const env = buildAccessoryRunCommand('cache', { image: 'redis:7', env: { A: '2' } });
    const image = buildAccessoryRunCommand('cache', { image: 'redis:8', env: { A: '1' } });
    expect(spec(base)).toHaveLength(16);
    expect(spec(same)).toBe(spec(base));
    expect(spec(env)).not.toBe(spec(base));
    expect(spec(image)).not.toBe(spec(base));
  });

  it('is valid shell', () => {
    for (const accessory of [
      { image: 'redis:7' },
      { image: 'postgres:17', postgresTuning: 'dedicated' as const, env: { POSTGRES_PASSWORD: "it's" } },
    ]) {
      const cmd = buildAccessoryRunCommand('x', accessory);
      expect(() => execFileSync('sh', ['-n', '-c', cmd])).not.toThrow();
    }
  });
});

describe('postgres() tuning in a composition', () => {
  const tuningOf = (resources: Resource[]): string | undefined =>
    runCompose(composition(resources)).accessories?.database?.postgresTuning;

  it('is shared when an app runs on the same server', () => {
    const box = server('box').ssh('203.0.113.10');
    const db = postgres().on(box).password('secret');
    expect(tuningOf([backend('api').on(box).connect(db)])).toBe('shared');
  });

  it('is dedicated when the database has a server to itself', () => {
    const web = server('web').ssh('203.0.113.10');
    const data = server('data').ssh('203.0.113.20').privateAddress('10.0.0.2');
    const db = postgres().on(data).password('secret');
    expect(tuningOf([backend('api').on(web).connect(db)])).toBe('dedicated');
  });

  it('follows .tune() when it is called', () => {
    const box = server('box').ssh('203.0.113.10');
    expect(tuningOf([backend('api').on(box).connect(postgres().on(box).password('s').tune('dedicated'))])).toBe('dedicated');
    expect(tuningOf([backend('api').on(box).connect(postgres().on(box).password('s').tune('off'))])).toBeUndefined();
  });

  it('is dedicated next to a provider fleet that has no servers yet', () => {
    const data = server('data').ssh('203.0.113.20').privateAddress('10.0.0.2');
    const web = fleet('web');
    const db = postgres().on(data).password('secret');
    const mode = tuningOf([backend('api').on(web.add(server('w1').ssh('203.0.113.11'), server('w2').ssh('203.0.113.12'))).connect(db)]);
    expect(mode).toBe('dedicated');
  });
});

describe('query tracking', () => {
  it('creates pg_stat_statements when the databases are set up', async () => {
    const { postgresInitSql } = await import('../../src/compose/postgres-init.js');
    expect(postgresInitSql('secret', ['shop'])).toContain('CREATE EXTENSION IF NOT EXISTS pg_stat_statements;');
  });

  it('lists the statements with the most total time', async () => {
    const { AccessoryService } = await import('../../src/services/accessory.service.js');
    const { FakeRemoteExecutor } = await import('../testing/fake-executor.js');
    const executor = new FakeRemoteExecutor();
    executor.when((command) => command.includes('pg_stat_statements'), { stdout: ' calls | total_ms\n 12 | 340\n', stderr: '', exitCode: 0 });
    const service = new AccessoryService(executor, { accessories: {} } as never);
    expect(await service.queries('database', 5)).toContain('340');
    const command = executor.getLastCommand()?.command ?? '';
    expect(command).toContain('docker exec');
    expect(command).toContain('shipnode-database');
    expect(command).toContain('order by total_exec_time desc limit 5');
  });

  it('says how to turn tracking on when the server has not loaded it', async () => {
    const { AccessoryService } = await import('../../src/services/accessory.service.js');
    const { FakeRemoteExecutor } = await import('../testing/fake-executor.js');
    const executor = new FakeRemoteExecutor();
    executor.when((command) => command.includes('pg_stat_statements'), {
      stdout: '',
      stderr: 'ERROR:  pg_stat_statements must be loaded via "shared_preload_libraries"',
      exitCode: 1,
    });
    const service = new AccessoryService(executor, { accessories: {} } as never);
    await expect(service.queries('database')).rejects.toThrow(/next deploy/);
  });
});

describe('write and maintenance settings (ADR 0034)', () => {
  it('sizes the write-ahead log to the server, between 2 and 16 GB', () => {
    expect(settingsOn('shared', 4096, 2)).toContain('max_wal_size=2048MB');
    expect(settingsOn('shared', 4096, 2)).toContain('min_wal_size=512MB');
    expect(settingsOn('dedicated', 32_768, 8)).toContain('max_wal_size=16384MB');
    expect(settingsOn('dedicated', 262_144, 64)).toContain('max_wal_size=16384MB');
  });

  it('checkpoints by the clock and tracks queries', () => {
    const settings = settingsOn('dedicated', 32_768, 8);
    for (const wanted of [
      'checkpoint_timeout=15min',
      'wal_buffers=64MB',
      'jit=off',
      'autovacuum_vacuum_scale_factor=0.05',
      'shared_preload_libraries=pg_stat_statements',
      'track_io_timing=on',
    ]) {
      expect(settings).toContain(wanted);
    }
    expect(settingsOn('shared', 1024, 1)).toContain('wal_buffers=16MB');
  });

  it('uses lz4 only where the server version is known to accept it', () => {
    expect(postgresTuning('shared', 17).serverArgs).toContain('wal_compression=lz4');
    expect(postgresTuning('shared', 14).serverArgs).toContain('wal_compression=on');
    expect(postgresTuning('shared').serverArgs).toContain('wal_compression=on');
    const run = (image: string): string =>
      buildAccessoryRunCommand('database', { image, postgresTuning: 'shared' } as never);
    expect(run('postgres:17')).toContain('wal_compression=lz4');
    expect(run('postgres:13.4')).toContain('wal_compression=on');
    expect(run('ghcr.io/acme/pg:latest')).toContain('wal_compression=on');
  });
});
