import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/config/loader.js';
import { ConfigError } from '../../src/shared/errors.js';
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
      dependsOn: ['database'],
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
