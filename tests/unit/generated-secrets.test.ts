import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadResolvedConfig,
  pendingGeneratedSecrets,
  resolveGeneratedSecrets,
  secretFetchCommand,
} from '../../src/services/generated-secrets.js';
import { UNRESOLVED_SECRET } from '../../src/shared/secrets.js';
import type { ShipnodeConfig } from '../../src/shared/types.js';
import { FakeRemoteExecutor } from '../testing/fake-executor.js';

vi.mock('../../src/infrastructure/ssh/connection.js', () => ({
  SshConnection: class {
    async connect(): Promise<void> {}
    async exec(): Promise<{ stdout: string; stderr: string; exitCode: number }> {
      return { stdout: 'd'.repeat(48), stderr: '', exitCode: 0 };
    }
    disconnect(): void {}
  },
}));

const HEX_ONE = 'a'.repeat(48);
const HEX_TWO = 'b'.repeat(48);
const HEX_THREE = 'c'.repeat(48);

function baseConfig(overrides: Partial<ShipnodeConfig> = {}): ShipnodeConfig {
  return {
    ssh: { host: '203.0.113.10', user: 'deploy', port: 22 },
    servers: { box: { host: '203.0.113.10', user: 'deploy', port: 22 } },
    remotePath: '/var/www/app',
    nodeVersion: 'lts',
    apps: [],
    ...overrides,
  };
}

describe('secretFetchCommand', () => {
  it('rejects names with shell metacharacters', () => {
    expect(() => secretFetchCommand('a;b')).toThrow(/Invalid secret name/);
  });

  it('builds a root command that creates the secret with mode 600 and prints it', () => {
    const command = secretFetchCommand('database');

    expect(command).toContain('sudo sh -c');
    expect(command).toContain('f="$d/database"');
    expect(command).toContain('head -c 24 /dev/urandom');
    expect(command).toContain('cat "$f"');
  });
});

describe('pendingGeneratedSecrets', () => {
  it('finds only marker accessories and resolves the single-server default', () => {
    const config = baseConfig({
      accessories: {
        generated: {
          image: 'postgres:17',
          env: { POSTGRES_PASSWORD: UNRESOLVED_SECRET },
        },
        explicit: {
          image: 'postgres:17',
          on: 'other',
          env: { POSTGRES_PASSWORD: 'secret' },
        },
        placed: {
          image: 'postgres:17',
          on: 'other',
          env: { POSTGRES_PASSWORD: UNRESOLVED_SECRET },
        },
      },
    });

    expect(pendingGeneratedSecrets(config)).toEqual([
      { accessory: 'generated', server: 'box' },
      { accessory: 'placed', server: 'other' },
    ]);
  });
});

describe('pendingGeneratedSecrets for redis', () => {
  it('collects a redis accessory with an unresolved password', () => {
    const config = baseConfig({
      accessories: {
        cache: { image: 'redis:7', env: { REDISCLI_AUTH: UNRESOLVED_SECRET } },
        explicit: { image: 'redis:7', env: { REDISCLI_AUTH: 'secret' } },
      },
    });

    expect(pendingGeneratedSecrets(config)).toEqual([{ accessory: 'cache', server: 'box' }]);
  });
});

describe('resolveGeneratedSecrets', () => {
  it('returns trimmed values, opens one connection per server and closes each', async () => {
    const config = baseConfig({
      servers: {
        box: { host: '203.0.113.10', user: 'deploy', port: 22 },
        data: { host: '203.0.113.11', user: 'deploy', port: 22 },
      },
      accessories: {
        one: { image: 'postgres:17', on: 'box', env: { POSTGRES_PASSWORD: UNRESOLVED_SECRET } },
        two: { image: 'postgres:17', on: 'box', env: { POSTGRES_PASSWORD: UNRESOLVED_SECRET } },
        three: { image: 'postgres:17', on: 'data', env: { POSTGRES_PASSWORD: UNRESOLVED_SECRET } },
      },
    });
    const connections: Array<{ host: string; closed: boolean; executor: FakeRemoteExecutor }> = [];
    const values: Record<string, string> = {
      one: HEX_ONE,
      two: HEX_TWO,
      three: HEX_THREE,
    };

    const passwords = await resolveGeneratedSecrets(config, async (ssh) => {
      const executor = new FakeRemoteExecutor();
      for (const [name, value] of Object.entries(values)) {
        executor.when(
          (command) => command.includes(`f="$d/${name}"`),
          { stdout: `  ${value}\n`, stderr: '', exitCode: 0 },
        );
      }
      const entry = { host: ssh.host, closed: false, executor };
      connections.push(entry);
      return {
        executor,
        close: () => {
          entry.closed = true;
        },
      };
    });

    expect(passwords).toEqual({ one: HEX_ONE, two: HEX_TWO, three: HEX_THREE });
    expect(connections.map((connection) => connection.host)).toEqual([
      '203.0.113.10',
      '203.0.113.11',
    ]);
    expect(connections.every((connection) => connection.closed)).toBe(true);
    expect(connections[0]?.executor.getHistory()).toHaveLength(2);
    expect(connections[1]?.executor.getHistory()).toHaveLength(1);
  });

  it('rejects a non-hex answer and still closes the connection', async () => {
    const config = baseConfig({
      accessories: {
        database: {
          image: 'postgres:17',
          env: { POSTGRES_PASSWORD: UNRESOLVED_SECRET },
        },
      },
    });
    const executor = new FakeRemoteExecutor().when(
      () => true,
      { stdout: 'not-a-secret', stderr: '', exitCode: 0 },
    );
    let closed = false;

    const caught = await resolveGeneratedSecrets(config, async () => ({
      executor,
      close: () => {
        closed = true;
      },
    })).catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(Error);
    if (caught instanceof Error) {
      expect(caught.message).toContain('database');
      expect(caught.message).toContain('box');
    }
    expect(closed).toBe(true);
  });
});

describe('loadResolvedConfig with provider servers', () => {
  const srcIndex = join(process.cwd(), 'src/index.ts').replace(/\\/g, '/');
  let dir: string;

  function configWith(database: string): string {
    return `
import { defineConfig, backend, fleet, hetzner, postgres, server } from '${srcIndex}';

const box = server('box').ssh('203.0.113.10');
const db = ${database};
const web = fleet('web').provider(hetzner({ type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'] }));
const api = backend('api').on(web).replicas(1).domain('api.example.com');

export default defineConfig([api, db, box]);
`;
  }

  async function writeServers(count: number): Promise<void> {
    const web = Array.from({ length: count }, (_, index) => ({
      name: `shop-web-${index + 1}`,
      id: String(index + 1),
      host: `203.0.113.${20 + index}`,
    }));
    await writeFile(
      join(dir, '.shipnode', 'servers.json'),
      JSON.stringify({ version: 1, fleets: { web } }),
    );
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'shipnode-resolved-'));
    await mkdir(join(dir, '.shipnode'));
    await writeServers(1);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('sets knownHostsFile only on provider servers without generated secrets', async () => {
    await writeFile(
      join(dir, 'shipnode.config.ts'),
      configWith("postgres('database').on(box).password('secret')"),
    );

    const config = await loadResolvedConfig(dir);

    expect(config.servers['shop-web-1']?.knownHostsFile).toBe(join(dir, '.shipnode/known_hosts'));
    expect(config.servers['box']).toBeDefined();
    expect(config.servers['box']?.knownHostsFile).toBeUndefined();
  });

  it('keeps knownHostsFile after resolving a generated postgres password', async () => {
    await writeFile(join(dir, 'shipnode.config.ts'), configWith("postgres('database').on(box)"));

    const config = await loadResolvedConfig(dir);

    expect(config.accessories?.['database']?.env?.['POSTGRES_PASSWORD']).toBe('d'.repeat(48));
    expect(config.servers['shop-web-1']?.knownHostsFile).toBe(join(dir, '.shipnode/known_hosts'));
    expect(config.servers['box']?.knownHostsFile).toBeUndefined();
  });

  it('compiles again when the provider state changes, and caches it otherwise', async () => {
    await writeFile(join(dir, 'shipnode.config.ts'), configWith("postgres('database').on(box)"));
    const first = await loadResolvedConfig(dir);
    expect(await loadResolvedConfig(dir)).toBe(first);

    await writeServers(2);
    const second = await loadResolvedConfig(dir);

    expect(Object.keys(second.servers)).toEqual(expect.arrayContaining(['shop-web-1', 'shop-web-2']));
  });
});
