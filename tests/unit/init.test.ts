import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { generateConfig } from '../../src/cli/commands/init.js';
import { loadConfig } from '../../src/config/loader.js';
import { UNRESOLVED_SECRET } from '../../src/shared/secrets.js';

// Every config `init` can write must load as-is: a generated file that fails
// validation is the first thing a newcomer sees go wrong.
describe('init — generated config', () => {
  let dir: string;
  const srcIndex = join(process.cwd(), 'src/index.ts').replace(/\\/g, '/');

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'shipnode-init-'));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function load(source: string, name: string) {
    const isolated = source.replace("'@devalade/shipnode'", `'${srcIndex}'`);
    expect(isolated).not.toBe(source);
    await writeFile(join(dir, name), isolated);
    return loadConfig(dir, name);
  }

  it('loads the generated config outside a project with Shipnode installed', async () => {
    const source = generateConfig({ app: 'backend', appName: 'shop', sshHost: 'example.org' });
    await writeFile(join(dir, 'shipnode.config.ts'), source.replace("'@devalade/shipnode'", `'${srcIndex}'`));
    const config = await loadConfig(dir);
    expect(config.ssh.host).toBe('example.org');
    expect(config.remotePath).toBe(`/var/www/${basename(dir)}`);
    expect(source).not.toContain('.on(');
    expect(source).not.toContain('remotePath');
  });

  it('writes a backend that deploys as the deploy user and probes leniently', async () => {
    const source = generateConfig({ app: 'backend', appName: 'shop', sshHost: '1.2.3.4', backendPort: 4000, pkgManager: 'pnpm' });
    const config = await load(source, 'backend.config.ts');

    expect(config.ssh).toMatchObject({ host: '1.2.3.4', user: 'deploy', port: 22 });
    expect(config.remotePath).toBe(`/var/www/${basename(dir)}`);
    expect(config.apps[0].pm2?.apps[0]).toMatchObject({ name: 'shop', port: 4000 });
    expect(config.apps[0].envFile).toBe('.env');
    expect(config.apps[0].healthCheck).toMatchObject({ enabled: true, strict: false });
    expect(source).toContain('defineConfig(');
    expect(source).toContain("backend('shop').port(4000),");
    expect(source).toContain("], { pkgManager: 'pnpm' });");
    expect(source).not.toContain('.build()');
    expect(source).not.toContain('healthCheck');
    expect(source).not.toContain('.on(');
    expect(source).not.toContain('remotePath');
  });

  it('writes a backend with a domain, a generated-password database and Redis', async () => {
    const previousPassword = process.env.DB_PASSWORD;
    delete process.env.DB_PASSWORD;
    try {
      const source = generateConfig({
        app: 'backend', appName: 'shop', sshHost: '1.2.3.4', backendPort: 3000,
        domain: 'api.example.com', dbType: 'postgres', redis: true,
      });
      const config = await load(source, 'full.config.ts');

      expect(source).toBe(
        [
          "import { backend, defineConfig, postgres, redis, server } from '@devalade/shipnode';",
          '',
          'export default defineConfig([',
          "  // `shipnode setup` creates the 'deploy' user this logs in as.",
          "  server('1.2.3.4'),",
          "  backend('shop')",
          '    .port(3000)',
          "    .domain('api.example.com')",
          "    .connect(postgres().version('18'), redis()),",
          ']);',
          '',
        ].join('\n'),
      );
      expect(source).not.toContain('DB_PASSWORD');
      expect(source).not.toContain('.on(');
      expect(source).not.toContain('remotePath');
      expect(config.remotePath).toBe(`/var/www/${basename(dir)}`);
      expect(config.apps[0].domain).toBe('api.example.com');
      expect(config.accessories).toBeDefined();
      expect(Object.keys(config.accessories ?? {}).sort()).toEqual(['cache', 'database', 'database-pooler']);
      expect(config.apps[0].dependsOn).toEqual(['database', 'database-pooler', 'cache']);
      const databaseUrl = config.apps[0].pm2?.apps[0].env?.DATABASE_URL ?? '';
      expect(databaseUrl.startsWith('postgres://database:')).toBe(true);
      expect(databaseUrl.endsWith('@127.0.0.1:5432/database')).toBe(true);
      expect(config.apps[0].pm2?.apps[0].env?.REDIS_URL).toBe(`redis://:${UNRESOLVED_SECRET}@127.0.0.1:6379`);
    } finally {
      if (previousPassword === undefined) {
        delete process.env.DB_PASSWORD;
      } else {
        process.env.DB_PASSWORD = previousPassword;
      }
    }
  });

  it('writes a MySQL accessory', async () => {
    const source = generateConfig({ app: 'backend', appName: 'shop', sshHost: '1.2.3.4', dbType: 'mysql' });
    const config = await load(source, 'mysql.config.ts');

    expect(source).toContain("import { accessory, backend, defineConfig, server } from '@devalade/shipnode';");
    expect(source).not.toContain('.on(');
    expect(source).not.toContain('remotePath');
    expect(config.accessories?.mysql.image).toBe('mysql:8');
    expect(config.accessories?.mysql.port).toBe('127.0.0.1:3306:3306');
  });

  it('writes a static site', async () => {
    const source = generateConfig({ app: 'frontend', appName: 'site', sshHost: '1.2.3.4', domain: 'example.com' });
    const config = await load(source, 'frontend.config.ts');

    expect(source).toContain("  frontend('site').domain('example.com'),");
    expect(source).not.toContain('.on(');
    expect(source).not.toContain('remotePath');
    expect(config.apps[0].appType).toBe('frontend');
    expect(config.apps[0].domain).toBe('example.com');
  });

  it('writes SQLite without a server to install', async () => {
    const source = generateConfig({ app: 'backend', appName: 'shop', sshHost: '1.2.3.4', dbType: 'sqlite' });
    const config = await load(source, 'sqlite.config.ts');

    expect(source).not.toContain('.on(');
    expect(source).not.toContain('remotePath');
    expect(config.apps[0].sharedDirs).toEqual(['data']);
    expect(Object.keys(config.accessories ?? {})).toHaveLength(0);
  });

  it('loads an app name with a dash', async () => {
    const source = generateConfig({ app: 'backend', appName: 'my-shop', sshHost: '1.2.3.4' });
    const config = await load(source, 'dashed.config.ts');

    expect(source).toContain("backend('my-shop').port(3000),");
    expect(config.apps[0].name).toBe('my-shop');
  });

  it('renders an app name with a dot inline', () => {
    const source = generateConfig({ app: 'backend', appName: 'my-shop.api', sshHost: '1.2.3.4' });

    expect(source).toContain("backend('my-shop.api').port(3000),");
    expect(source).not.toContain('const ');
  });

  it('renders the production ssh placeholder when no host is given', () => {
    const source = generateConfig({ app: 'backend', appName: 'shop' });

    expect(source).toContain("  server('production').ssh('YOUR_SERVER_IP'),");
    expect(source).not.toContain('.on(');
    expect(source).not.toContain('remotePath');
  });
});
