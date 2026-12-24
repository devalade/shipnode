import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, loadProviderFleets } from '../../src/config/loader.js';
import { ConfigError } from '../../src/shared/errors.js';
import { backend, server } from '../../src/compose/resources.js';
import { composition, runCompose } from '../../src/compose/compile.js';
import type { ShipnodeConfig } from '../../src/shared/types.js';

const srcIndex = join(process.cwd(), 'src/index.ts').replace(/\\/g, '/');

const compositionConfig = `
import { defineConfig, server, postgres, backend } from '${srcIndex}';

const production = server('production').ssh('203.0.113.10');
const db = postgres('database').on(production).password('secret');
const api = backend('api')
  .source('apps/api')
  .on(production)
  .port(3000)
  .connect(db);

export default defineConfig([api, db, production]);
`;

const passwordlessCompositionConfig = `
import { defineConfig, server, postgres, backend } from '${srcIndex}';

const box = server('production').ssh('203.0.113.10');
const db = postgres('database').on(box).password(undefined);
const api = backend('api')
  .source('apps/api')
  .on(box)
  .port(3000)
  .connect(db);

export default defineConfig([api, db, box]);
`;

const builderConfig = `
import { defineConfig, ShipnodeBuilder } from '${join(process.cwd(), 'src/config/builder.ts').replace(/\\/g, '/')}';

export default defineConfig(
  new ShipnodeBuilder()
    .backend()
    .ssh({ host: '1.2.3.4', user: 'deploy' })
    .deployTo('/var/www/app')
    .pm2('myapp'),
);
`;

const invalidCompositionConfig = `
import { defineConfig, server, backend } from '${srcIndex}';

const production = server('production');
const api = backend('api').on(production);

export default defineConfig([api, production]);
`;

const explicitRemotePathCompositionConfig = `
import { defineConfig, server, backend } from '${srcIndex}';

const production = server('203.0.113.10');
const api = backend('api').on(production).port(3000);

export default defineConfig([api], { remotePath: '/srv/shop' });
`;

describe('loadConfig — compositions and 3.x configs', () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'shipnode-compose-loader-'));
    await writeFile(join(dir, 'shipnode.config.ts'), compositionConfig);
    await writeFile(join(dir, 'shipnode.builder.config.ts'), builderConfig);
    await writeFile(join(dir, 'shipnode.invalid.config.ts'), invalidCompositionConfig);
    await writeFile(join(dir, 'shipnode.passwordless.config.ts'), passwordlessCompositionConfig);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('compiles a composition config into a ShipnodeConfig', async () => {
    const config: ShipnodeConfig = await loadConfig(dir);

    expect(config.servers.production).toEqual({
      host: '203.0.113.10',
      user: 'deploy',
      port: 22,
    });
    expect(config.apps).toHaveLength(1);
    expect(config.apps[0]).toMatchObject({
      name: 'api',
      appType: 'backend',
      appRoot: 'apps/api',
      on: 'production',
      dependsOn: ['database', 'database-pooler'],
      pm2: { apps: [{ name: 'api', port: 3000 }] },
    });
    expect(config.accessories?.database.image).toBe('postgres:17');
    expect(config.accessories?.database.on).toBe('production');
  });

  it('still loads a 3.x builder config unchanged', async () => {
    const config = await loadConfig(dir, 'shipnode.builder.config.ts');

    expect(config.apps[0].appType).toBe('backend');
    expect(config.apps[0].pm2?.apps[0].name).toBe('myapp');
    expect(config.remotePath).toBe('/var/www/app');
    expect(config.ssh.host).toBe('1.2.3.4');
  });

  it('rejects an invalid composition with a ConfigError naming the resource', async () => {
    const error = await loadConfig(dir, 'shipnode.invalid.config.ts').catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain('server:production');
  });

  it('defaults remotePath from package.json for a composition', async () => {
    const projectDir = join(dir, 'project');
    await mkdir(projectDir);
    await writeFile(join(projectDir, 'package.json'), JSON.stringify({ name: '@acme/shop' }));
    await writeFile(join(projectDir, 'shipnode.config.ts'), compositionConfig);

    const config = await loadConfig(projectDir);

    expect(config.remotePath).toBe('/var/www/shop');
    expect(config.project).toBe('shop');
  });

  it('sets project from the unscoped package.json name of the config directory', async () => {
    const projectDir = join(dir, 'named-project');
    await mkdir(projectDir);
    await writeFile(join(projectDir, 'package.json'), JSON.stringify({ name: '@acme/my-shop' }));
    await writeFile(join(projectDir, 'shipnode.config.ts'), compositionConfig);

    const config = await loadConfig(projectDir);

    expect(config.project).toBe('my-shop');
  });

  it('keeps an explicit composition remotePath over the project default', async () => {
    const projectDir = join(dir, 'explicit-project');
    await mkdir(projectDir);
    await writeFile(join(projectDir, 'package.json'), JSON.stringify({ name: '@acme/shop' }));
    await writeFile(join(projectDir, 'shipnode.config.ts'), explicitRemotePathCompositionConfig);

    const config = await loadConfig(projectDir);

    expect(config.remotePath).toBe('/srv/shop');
  });

  it('keeps /var/www/app when runCompose has no defaultRemotePath or explicit path', () => {
    const production = server('203.0.113.10');
    const api = backend('api').on(production).port(3000);

    const config = runCompose(composition([api]));

    expect(config.remotePath).toBe('/var/www/app');
  });

  it('loads a passwordless composition with optional secrets and rejects it by default', async () => {
    const config = await loadConfig(dir, 'shipnode.passwordless.config.ts', {
      secrets: 'optional',
    });
    expect(config.accessories?.database).toBeDefined();

    const error = await loadConfig(dir, 'shipnode.passwordless.config.ts').catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain('needs a password');
  });
});

describe('loadConfig — Hetzner fleets and the local state file', () => {
  const hetznerConfig = `
import { defineConfig, backend, fleet, hetzner } from '${srcIndex}';

const web = fleet('web').provider(hetzner({ type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'] }));

export default defineConfig([backend('api').on(web).replicas(1).domain('api.example.com')]);
`;
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'shipnode-hetzner-loader-'));
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'shop' }));
    await writeFile(join(dir, 'shipnode.config.ts'), hetznerConfig);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('rejects without the state file and still lists the fleet', async () => {
    const error = await loadConfig(dir).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain('runs on fleet:web which has no servers yet');
    expect((error as Error).message).toContain('Run: shipnode scale web');

    const fleets = await loadProviderFleets(dir);
    expect(fleets.map((item) => item.name)).toEqual(['web']);
    expect(fleets[0]?.apps.map((app) => app.replicas)).toEqual([1]);
  });

  it('compiles the servers named in .shipnode/servers.json', async () => {
    await mkdir(join(dir, '.shipnode'));
    await writeFile(
      join(dir, '.shipnode', 'servers.json'),
      JSON.stringify({
        version: 1,
        fleets: { web: [{ name: 'shop-web-1', id: 1, host: '203.0.113.10' }] },
      }),
    );

    const config = await loadConfig(dir);

    expect(config.servers['shop-web-1']).toEqual({
      host: '203.0.113.10',
      user: 'deploy',
      port: 22,
      // Uploads to a server a provider created trust the project's own known_hosts.
      knownHostsFile: join(dir, '.shipnode/known_hosts'),
    });
    expect(config.apps[0]?.on).toEqual(['shop-web-1']);
    const fleets = await loadProviderFleets(dir);
    expect(fleets.map((item) => item.name)).toEqual(['web']);
  });

  it('returns no provider fleets for a plain composition', async () => {
    await writeFile(join(dir, 'plain.config.ts'), compositionConfig);

    expect(await loadProviderFleets(dir, 'plain.config.ts')).toEqual([]);
  });
});
