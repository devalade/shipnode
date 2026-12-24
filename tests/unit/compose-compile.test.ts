import { Cause, Effect, Exit } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  COMPOSITION_BRAND,
  compileComposition,
  composition,
  isComposition,
  runCompose,
  type CompileCompositionOptions,
  type Composition,
} from '../../src/compose/compile.js';
import {
  CompositionInvalid,
  type CompositionIssue,
} from '../../src/compose/errors.js';
import { hetzner } from '../../src/domain/hetzner/provider.js';
import {
  accessory,
  backend,
  fleet,
  frontend,
  postgres,
  redis,
  server,
  worker,
} from '../../src/compose/resources.js';
import { pickReplicas } from '../../src/compose/placement.js';
import { ShipnodeAppSchema } from '../../src/config/schema.js';
import { ConfigError } from '../../src/shared/errors.js';
import { UNRESOLVED_SECRET } from '../../src/shared/secrets.js';
import { rolePassword } from '../../src/compose/postgres-init.js';

async function compileIssues(
  value: Composition,
  options: CompileCompositionOptions = {},
): Promise<ReadonlyArray<CompositionIssue>> {
  const exit = await Effect.runPromiseExit(compileComposition(value, options));
  if (Exit.isSuccess(exit)) {
    throw new Error('expected compileComposition to fail');
  }
  const error: unknown = Cause.squash(exit.cause);
  if (!(error instanceof CompositionInvalid)) {
    throw new Error(`unexpected error: ${String(error)}`);
  }
  return error.issues;
}

function cloneValue<T>(value: T): T {
  if (typeof value === 'function') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => cloneValue(item)) as unknown as T;
  }
  if (typeof value === 'object' && value !== null) {
    const copy = Object.create(Object.getPrototypeOf(value)) as Record<PropertyKey, unknown>;
    for (const key of Reflect.ownKeys(value)) {
      copy[key] = cloneValue(Reflect.get(value, key));
    }
    return copy as unknown as T;
  }
  return value;
}

describe('composition value', () => {
  it('brands a composition and recognizes only branded values', () => {
    const resources = [backend('api')];
    const value = composition(resources, { remotePath: '/srv/app' });

    expect(value[COMPOSITION_BRAND]).toBe(true);
    expect(isComposition(value)).toBe(true);
    expect(isComposition({ resources })).toBe(false);
    expect(isComposition(null)).toBe(false);
  });
});

describe('compiling apps and servers', () => {
  it('compiles a single backend with servers, app fields and the default health check', () => {
    const production = server('production').ssh('203.0.113.10');
    const api = backend('api')
      .source('apps/api')
      .on(production)
      .port(3000)
      .domain('api.example.com');

    const config = runCompose(composition([api]));

    expect(config.servers).toEqual({
      production: { host: '203.0.113.10', user: 'deploy', port: 22 },
    });
    expect(config.apps).toHaveLength(1);
    expect(config.apps[0]).toMatchObject({
      name: 'api',
      appType: 'backend',
      on: 'production',
      appRoot: 'apps/api',
      domain: 'api.example.com',
      pm2: { apps: [{ name: 'api', port: 3000 }] },
      healthCheck: { enabled: true, path: '/health' },
    });
  });

  it('uses an address-looking server name as its SSH host', () => {
    const ip = server('203.0.113.10');
    const hostname = server('db.example.com');
    const api = backend('api').on(ip).port(3000);
    const web = backend('web').on(hostname).port(3001);

    const config = runCompose(composition([api, web]));

    expect(config.servers['203.0.113.10']).toEqual({
      host: '203.0.113.10',
      user: 'deploy',
      port: 22,
    });
    expect(config.servers['db.example.com']).toEqual({
      host: 'db.example.com',
      user: 'deploy',
      port: 22,
    });
  });

  it('keeps an explicit ssh host over an address-looking server name', () => {
    const box = server('203.0.113.10').ssh('10.0.0.1');
    const api = backend('api').on(box).port(3000);

    const config = runCompose(composition([api]));

    expect(config.servers['203.0.113.10']).toEqual({
      host: '10.0.0.1',
      user: 'deploy',
      port: 22,
    });
  });

  it('applies other server settings to an address-named server and treats a plain name as addressless', async () => {
    const box = server('203.0.113.10').port(2222).identityFile('/keys/id_ed25519').privateAddress('10.0.0.10');
    const api = backend('api').on(box).port(3000);
    const config = runCompose(composition([api]));

    expect(config.servers['203.0.113.10']).toEqual({
      host: '203.0.113.10',
      user: 'deploy',
      port: 2222,
      identityFile: '/keys/id_ed25519',
      privateAddress: '10.0.0.10',
    });

    const plain = server('production');
    const issues = await compileIssues(composition([backend('other').on(plain)]));
    expect(issues).toEqual([
      {
        resource: 'server:production',
        message: 'has no address',
        hint: 'call .ssh("203.0.113.10")',
      },
    ]);
  });

  it('uses an address-named accessory server host for a cross-server connection', () => {
    const databaseServer = server('203.0.113.20');
    const webServer = server('web').ssh('203.0.113.6');
    const db = postgres().on(databaseServer).password('secret');
    const api = backend('api').on(webServer).port(3000).connect(db);

    const config = runCompose(composition([api]));

    expect(config.apps[0]?.pm2?.apps[0]?.env?.DATABASE_URL).toBe(
      'postgres://postgres:secret@203.0.113.20:5432/postgres',
    );
  });

  it('compiles a server private address alongside its ssh host', () => {
    const databaseServer = server('db').ssh('203.0.113.5').privateAddress('10.0.0.5');
    const api = backend('api').on(databaseServer).port(3000);

    const config = runCompose(composition([api]));

    expect(config.servers).toEqual({
      db: { host: '203.0.113.5', privateAddress: '10.0.0.5', user: 'deploy', port: 22 },
    });
  });

  it('maps hooks with only the defined keys', () => {
    const production = server('production').ssh('203.0.113.10');
    const preDeploy = (): void => undefined;
    const postDeploy = (): void => undefined;
    const api = backend('api').on(production).port(3000).preDeploy(preDeploy).postDeploy(postDeploy);
    const jobs = worker('jobs').on(production).preDeploy(preDeploy);

    const config = runCompose(composition([api, jobs]));

    expect(config.apps.find((app) => app.name === 'api')?.hooks).toEqual({ preDeploy, postDeploy });
    expect(config.apps.find((app) => app.name === 'jobs')?.hooks).toEqual({ preDeploy });
    expect(config.apps.find((app) => app.name === 'jobs')?.hooks).not.toHaveProperty('postDeploy');
  });

  it('places unplaced apps and accessories on the only server', () => {
    const production = server('production').ssh('203.0.113.10');
    const api = backend('api').source('apps/api').port(3000);
    const db = postgres('database').password('secret');

    const config = runCompose(composition([production, api, db]));

    expect(config.apps[0]?.on).toBe('production');
    expect(config.accessories?.database.on).toBe('production');
  });

  it('reports an unplaced app when there is more than one server', () => {
    const first = server('first').ssh('203.0.113.10');
    const second = server('second').ssh('203.0.113.11');
    const api = backend('api');

    return expect(compileIssues(composition([first, second, api]))).resolves.toEqual([
      {
        resource: 'app:api',
        message: 'does not say where it runs',
        hint: 'call .on(server) or .on(fleet)',
      },
    ]);
  });

  it('compiles a fleet to an on array and lets the schema default zeroDowntime', () => {
    const first = server('first').ssh('203.0.113.10');
    const second = server('second').ssh('203.0.113.11');
    const live = fleet('live').add(second, first);
    const api = backend('api')
      .source('apps/api')
      .on(live)
      .port(3000)
      .domain('api.example.com');

    const config = runCompose(composition([api]));

    expect(config.apps[0]?.on).toEqual(['second', 'first']);
    expect(config.apps[0]?.zeroDowntime).toBe(true);
  });

  it('reports an empty fleet', async () => {
    const empty = fleet('empty');
    const api = backend('api').on(empty);

    const issues = await compileIssues(composition([api]));

    expect(issues).toEqual([
      {
        resource: 'fleet:empty',
        message: 'has no servers',
        hint: 'call .add(server(...))',
      },
    ]);
  });

  it('compiles a balancer on the first fleet server for balancer()', () => {
    const first = server('first').ssh('203.0.113.10').privateAddress('10.0.0.1');
    const second = server('second').ssh('203.0.113.11').privateAddress('10.0.0.2');
    const web = fleet('web').add(first, second).balancer();
    const api = backend('api').on(web).port(3000).domain('api.example.com').healthCheck('/health');

    const config = runCompose(composition([api]));

    expect(config.apps[0]?.on).toEqual(['first', 'second']);
    expect(config.apps[0]?.balancer).toEqual({ on: 'first' });
  });

  it('compiles a dedicated balancer server and includes it in servers', () => {
    const first = server('first').ssh('203.0.113.10');
    const second = server('second').ssh('203.0.113.11');
    const lb = server('lb').ssh('203.0.113.20').privateAddress('10.0.0.20');
    const web = fleet('web').add(first, second).balancer(lb);
    const api = backend('api').on(web).port(3000).domain('api.example.com');

    const config = runCompose(composition([api]));

    expect(config.apps[0]?.balancer).toEqual({ on: 'lb' });
    expect(config.servers.lb).toEqual({
      host: '203.0.113.20',
      privateAddress: '10.0.0.20',
      user: 'deploy',
      port: 22,
    });
  });

  it('reports a balanced app without a domain on the app id', async () => {
    const first = server('first').ssh('203.0.113.10');
    const second = server('second').ssh('203.0.113.11');
    const web = fleet('web').add(first, second).balancer();
    const api = backend('api').on(web).port(3000);

    const issues = await compileIssues(composition([api]));

    expect(issues).toEqual([
      {
        resource: 'app:api',
        message: 'needs a domain to be load balanced',
        hint: 'call .domain("app.example.com")',
      },
    ]);
  });

  it('reports a one-server fleet with a balancer on the fleet id', async () => {
    const first = server('first').ssh('203.0.113.10');
    const web = fleet('web').add(first).balancer();
    const api = backend('api').on(web).port(3000).domain('api.example.com');

    const issues = await compileIssues(composition([api]));

    expect(issues).toEqual([
      {
        resource: 'fleet:web',
        message: 'needs two or more servers to balance',
        hint: 'call .add(server(...)) or remove .balancer()',
      },
    ]);
  });

  it('leaves a fleet app without a balancer without a balancer field', () => {
    const first = server('first').ssh('203.0.113.10');
    const second = server('second').ssh('203.0.113.11');
    const web = fleet('web').add(first, second);
    const api = backend('api').on(web).port(3000).domain('api.example.com');

    const config = runCompose(composition([api]));

    expect(config.apps[0]?.balancer).toBeUndefined();
  });

  it('compiles a worker without a port and with health checks disabled', () => {
    const production = server('production').ssh('203.0.113.10');
    const jobs = worker('jobs')
      .source('apps/jobs')
      .on(production)
      .start('node worker.js')
      .instances(2)
      .env({ QUEUE: 'default' });

    const config = runCompose(composition([jobs]));
    const app = config.apps[0];

    expect(app).toMatchObject({
      name: 'jobs',
      appType: 'backend',
      appRoot: 'apps/jobs',
      pm2: {
        apps: [
          {
            name: 'jobs',
            command: 'node worker.js',
            instances: 2,
            env: { QUEUE: 'default' },
          },
        ],
      },
      healthCheck: { enabled: false },
    });
    expect(app?.pm2?.apps[0]).not.toHaveProperty('port');
  });

  it('compiles a frontend with buildDir and no pm2', () => {
    const production = server('production').ssh('203.0.113.10');
    const web = frontend('web').source('apps/web').on(production).buildDir('dist').domain('example.com');

    const config = runCompose(composition([web]));

    expect(config.apps[0]).toMatchObject({
      name: 'web',
      appType: 'frontend',
      appRoot: 'apps/web',
      buildDir: 'dist',
      domain: 'example.com',
    });
    expect(config.apps[0]?.pm2).toBeUndefined();
  });

  it('orders a monorepo by connect edges regardless of input order', () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('database').on(production).password('secret');
    const api = backend('api').source('apps/api').on(production).port(3000).connect(db);
    const dashboard = frontend('dashboard').source('apps/dashboard').on(production).connect(api);
    const admin = frontend('admin').source('apps/admin').on(production).connect(api);
    const jobs = worker('jobs').source('apps/jobs').on(production).connect(api, db);

    const first = runCompose(composition([api, dashboard, admin, jobs, db, production]));
    const second = runCompose(composition([[jobs, [admin]], dashboard, api, db, production]));

    expect(first.apps.map((app) => app.name)).toEqual(['api', 'admin', 'dashboard', 'jobs']);
    expect(second.apps.map((app) => app.name)).toEqual(first.apps.map((app) => app.name));
    expect(Object.fromEntries(first.apps.map((app) => [app.name, app.appRoot]))).toEqual({
      api: 'apps/api',
      admin: 'apps/admin',
      dashboard: 'apps/dashboard',
      jobs: 'apps/jobs',
    });
  });
});

describe('compiling accessories', () => {
  it('maps postgres with version 18 data dir, dependsOn and injected host env', () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('database').on(production).version('18').password('secret');
    const api = backend('api').on(production).port(3000).connect(db);

    const config = runCompose(composition([api, db]));

    expect(config.accessories?.database).toMatchObject({
      image: 'postgres:18',
      on: 'production',
      port: '127.0.0.1:5432:5432',
      directories: ['shipnode-database-data:/var/lib/postgresql'],
      env: { POSTGRES_PASSWORD: 'secret' },
      healthCheck: { command: 'pg_isready -U postgres' },
    });
    const initCommand = config.accessories?.database.init?.command ?? '';
    const payload = /echo (\S+) \| base64 -d/.exec(initCommand)?.[1] ?? '';
    const sql = Buffer.from(payload, 'base64').toString('utf8');
    expect(initCommand).not.toContain('ALTER USER');
    expect(sql).toContain('ALTER USER');
    expect(sql).not.toContain('CREATE ROLE');
    expect(config.apps[0]?.dependsOn).toEqual(['database', 'database-pooler']);
    expect(config.apps[0]?.pm2?.apps[0]?.env).toEqual({
      DATABASE_URL: 'postgres://postgres:secret@127.0.0.1:5432/postgres',
      DATABASE_POOL_URL: 'postgres://postgres:secret@127.0.0.1:6432/postgres',
      SHIPNODE_DATABASE_HOST: '127.0.0.1',
      SHIPNODE_DATABASE_POOLER_HOST: '127.0.0.1',
    });
  });

  it('gives a connected app the shop role and database without the super password', () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('database').on(production).password('s3cr3t').database('shop');
    const api = backend('api').on(production).port(3000).connect(db);

    const config = runCompose(composition([api, db]));
    const databaseUrl = config.apps[0]?.pm2?.apps[0]?.env?.DATABASE_URL ?? '';
    const initCommand = config.accessories?.database.init?.command ?? '';
    const payload = /echo (\S+) \| base64 -d/.exec(initCommand)?.[1] ?? '';
    const sql = Buffer.from(payload, 'base64').toString('utf8');

    expect(databaseUrl).toBe(
      `postgres://shop:${rolePassword('s3cr3t', 'shop')}@127.0.0.1:5432/shop`,
    );
    expect(databaseUrl).not.toContain('s3cr3t');
    expect(sql).toContain('CREATE ROLE "shop" LOGIN');
    expect(sql).toContain('CREATE DATABASE "shop" OWNER "shop"');
  });

  it('gives each connected app its own role and database with databasePerApp()', () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('database').on(production).password('s3cr3t').databasePerApp();
    const api = backend('api').on(production).port(3000).connect(db);
    const jobs = worker('jobs-runner').on(production).connect(db);

    const config = runCompose(composition([api, jobs, db]));
    const apiUrl = config.apps.find((app) => app.name === 'api')?.pm2?.apps[0]?.env?.DATABASE_URL;
    const jobsUrl = config.apps.find((app) => app.name === 'jobs-runner')?.pm2?.apps[0]?.env?.DATABASE_URL;
    const initCommand = config.accessories?.database.init?.command ?? '';
    const payload = /echo (\S+) \| base64 -d/.exec(initCommand)?.[1] ?? '';
    const sql = Buffer.from(payload, 'base64').toString('utf8');

    expect(apiUrl).toBe(`postgres://api:${rolePassword('s3cr3t', 'api')}@127.0.0.1:5432/api`);
    expect(jobsUrl).toBe(
      `postgres://jobs_runner:${rolePassword('s3cr3t', 'jobs_runner')}@127.0.0.1:5432/jobs_runner`,
    );
    expect(apiUrl).not.toContain('s3cr3t');
    expect(jobsUrl).not.toContain('s3cr3t');
    expect(sql).toContain('CREATE ROLE "api" LOGIN');
    expect(sql).toContain('CREATE DATABASE "api" OWNER "api"');
    expect(sql).toContain('CREATE ROLE "jobs_runner" LOGIN');
    expect(sql).toContain('CREATE DATABASE "jobs_runner" OWNER "jobs_runner"');
  });

  it('reports an invalid database name', async () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('database').on(production).password('s3cr3t').database('Shop');

    const issues = await compileIssues(composition([db]));

    expect(issues).toEqual([
      {
        resource: 'accessory:database',
        message: 'database name must be lowercase letters, digits and underscores',
        hint: 'use a name like shop or shop_db',
      },
    ]);
  });

  it('rejects backup with databasePerApp()', async () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('database')
      .on(production)
      .password('s3cr3t')
      .databasePerApp()
      .backup({ s3Bucket: 'backups' });

    const issues = await compileIssues(composition([db]));

    expect(issues).toEqual([
      {
        resource: 'accessory:database',
        message: 'cannot back up with databasePerApp()',
        hint: 'use .database(name), or back up each database yourself',
      },
    ]);
  });

  it('backs up the database named by .database()', () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('database')
      .on(production)
      .password('s3cr3t')
      .database('shop')
      .backup({ s3Bucket: 'backups' });
    const api = backend('api').on(production).port(3000).connect(db);

    const config = runCompose(composition([api, db]));

    expect(config.database).toEqual({
      type: 'postgres',
      on: 'production',
      host: '127.0.0.1',
      port: 5432,
      name: 'shop',
      user: 'postgres',
      password: 's3cr3t',
    });
  });

  it('uses the version 17 data directory by default', () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('database').on(production).password('secret');

    const config = runCompose(composition([db, backend('api').on(production).port(3000)]));

    expect(config.accessories?.database.directories).toEqual([
      'shipnode-database-data:/var/lib/postgresql/data',
    ]);
  });

  it('maps redis', () => {
    const production = server('production').ssh('203.0.113.10');
    const cache = redis('cache').on(production).version('7');
    const api = backend('api').on(production).port(3000).connect(cache);

    const config = runCompose(composition([api, cache]));

    expect(config.accessories?.cache).toEqual({
      image: 'redis:7',
      on: 'production',
      port: '127.0.0.1:6379:6379',
      directories: ['shipnode-cache-data:/data'],
      env: { REDISCLI_AUTH: UNRESOLVED_SECRET },
      command: ['sh', '-c', 'exec docker-entrypoint.sh redis-server --requirepass "$REDISCLI_AUTH"'],
      healthCheck: { command: 'redis-cli ping' },
    });
    expect(config.apps[0]?.dependsOn).toEqual(['cache']);
  });

  it('reports a missing postgres password when .password(undefined) was declared', async () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('database').on(production).password(undefined);

    const issues = await compileIssues(composition([db]));

    expect(issues).toEqual([
      {
        resource: 'accessory:database',
        message: 'needs a password',
        hint: 'call .password(process.env.DB_PASSWORD)',
      },
    ]);
  });

  it('allows a declared missing postgres password when secrets are optional', () => {
    const box = server('box').ssh('203.0.113.10');
    const db = postgres('db').on(box).password(undefined);
    const api = backend('api').on(box).port(3000).connect(db);
    const value = composition([api, db]);

    expect(() => runCompose(value)).toThrow(/needs a password/);
    const config = runCompose(value, { secrets: 'optional' });
    expect(config.accessories?.db).toBeDefined();
    expect(config.accessories?.db.env).toEqual({ POSTGRES_PASSWORD: '' });
  });

  it('uses a supplied generated password and gives apps a non-superuser role by default', () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('database').on(production);
    const api = backend('api').on(production).port(3000).connect(db);

    const config = runCompose(composition([api, db]), { passwords: { database: 'abc' } });

    expect(config.apps[0]?.pm2?.apps[0]?.env?.DATABASE_URL).toBe(
      `postgres://database:${rolePassword('abc', 'database')}@127.0.0.1:5432/database`,
    );
    expect(config.accessories?.database.env).toEqual({ POSTGRES_PASSWORD: 'abc' });
    expect(config.accessories?.database.init).toBeDefined();
  });

  it('compiles an unresolved generated password with the marker and no init in required mode', () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('database').on(production);
    const api = backend('api').on(production).port(3000).connect(db);

    const config = runCompose(composition([api, db]));

    expect(config.apps[0]?.pm2?.apps[0]?.env?.DATABASE_URL).toBe(
      `postgres://database:${UNRESOLVED_SECRET}@127.0.0.1:5432/database`,
    );
    expect(config.accessories?.database.env).toEqual({ POSTGRES_PASSWORD: UNRESOLVED_SECRET });
    expect(config.accessories?.database.init).toBeUndefined();
  });

  it('gives a generated postgres accessory named postgres the app role and database', () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('postgres').on(production);
    const api = backend('api').on(production).port(3000).connect(db);

    const config = runCompose(composition([api, db]), { passwords: { postgres: 'abc' } });

    expect(config.apps[0]?.pm2?.apps[0]?.env?.DATABASE_URL).toBe(
      `postgres://app:${rolePassword('abc', 'app')}@127.0.0.1:5432/app`,
    );
    expect(config.accessories?.postgres.init).toBeDefined();
  });

  it('keeps databasePerApp() in generated password mode', () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('database').on(production).databasePerApp();
    const api = backend('api').on(production).port(3000).connect(db);
    const jobs = worker('jobs').on(production).connect(db);

    const config = runCompose(composition([api, jobs, db]), { passwords: { database: 'abc' } });

    expect(config.apps.find((app) => app.name === 'api')?.pm2?.apps[0]?.env?.DATABASE_URL).toBe(
      `postgres://api:${rolePassword('abc', 'api')}@127.0.0.1:5432/api`,
    );
    expect(config.apps.find((app) => app.name === 'jobs')?.pm2?.apps[0]?.env?.DATABASE_URL).toBe(
      `postgres://jobs:${rolePassword('abc', 'jobs')}@127.0.0.1:5432/jobs`,
    );

    const unresolved = runCompose(composition([api, jobs, db]));
    expect(unresolved.apps.find((app) => app.name === 'api')?.pm2?.apps[0]?.env?.DATABASE_URL).toBe(
      `postgres://api:${UNRESOLVED_SECRET}@127.0.0.1:5432/api`,
    );
  });

  it('binds a cross-server postgres to the accessory server private address', () => {
    const databaseServer = server('db').ssh('203.0.113.5').privateAddress('10.0.0.5');
    const webServer = server('web').ssh('203.0.113.6').privateAddress('10.0.0.6');
    const db = postgres('postgres').on(databaseServer).password('secret');
    const api = backend('api').on(webServer).port(3000).connect(db);

    const config = runCompose(composition([api]));

    expect(config.accessories?.postgres.port).toBe('10.0.0.5:5432:5432');
    expect(config.apps[0]?.pm2?.apps[0]?.env).toEqual({
      POSTGRES_URL: 'postgres://postgres:secret@10.0.0.5:5432/postgres',
      POSTGRES_POOL_URL: 'postgres://postgres:secret@10.0.0.5:6432/postgres',
      DATABASE_URL: 'postgres://postgres:secret@10.0.0.5:5432/postgres',
      DATABASE_POOL_URL: 'postgres://postgres:secret@10.0.0.5:6432/postgres',
      SHIPNODE_POSTGRES_HOST: '10.0.0.5',
      SHIPNODE_POSTGRES_POOLER_HOST: '10.0.0.5',
    });
  });

  it('binds a cross-server postgres to 0.0.0.0 and falls back to the ssh host', () => {
    const databaseServer = server('db').ssh('203.0.113.5');
    const webServer = server('web').ssh('203.0.113.6');
    const db = postgres('postgres').on(databaseServer).password('secret');
    const api = backend('api').on(webServer).port(3000).connect(db);

    const config = runCompose(composition([api]));

    expect(config.accessories?.postgres.port).toBe('0.0.0.0:5432:5432');
    expect(config.apps[0]?.pm2?.apps[0]?.env).toEqual({
      POSTGRES_URL: 'postgres://postgres:secret@203.0.113.5:5432/postgres',
      POSTGRES_POOL_URL: 'postgres://postgres:secret@203.0.113.5:6432/postgres',
      DATABASE_URL: 'postgres://postgres:secret@203.0.113.5:5432/postgres',
      DATABASE_POOL_URL: 'postgres://postgres:secret@203.0.113.5:6432/postgres',
      SHIPNODE_POSTGRES_HOST: '203.0.113.5',
      SHIPNODE_POSTGRES_POOLER_HOST: '203.0.113.5',
    });
  });

  it('binds a cross-server redis to 0.0.0.0 when the server has no private address', () => {
    const cacheServer = server('cache-box').ssh('203.0.113.7');
    const webServer = server('web').ssh('203.0.113.8');
    const cache = redis('cache').on(cacheServer);
    const api = backend('api').on(webServer).port(3000).connect(cache);

    const config = runCompose(composition([api]));

    expect(config.accessories?.cache.port).toBe('0.0.0.0:6379:6379');
    expect(config.apps[0]?.pm2?.apps[0]?.env).toEqual({
      CACHE_URL: `redis://:${UNRESOLVED_SECRET}@203.0.113.7:6379`,
      REDIS_URL: `redis://:${UNRESOLVED_SECRET}@203.0.113.7:6379`,
      SHIPNODE_CACHE_HOST: '203.0.113.7',
    });
  });

  it('keeps loopback when nothing connects to an accessory on a multi-server fleet', () => {
    const databaseServer = server('db').ssh('203.0.113.5').privateAddress('10.0.0.5');
    const webServer = server('web').ssh('203.0.113.6');
    const db = postgres('postgres').on(databaseServer).password('secret');
    const api = backend('api').on(webServer).port(3000);

    const config = runCompose(composition([api, db]));

    expect(config.accessories?.postgres.port).toBe('127.0.0.1:5432:5432');
  });

  it('reports two accessories using the same port on one server', async () => {
    const production = server('production').ssh('203.0.113.10');
    const first = postgres('database').on(production).password('secret');
    const second = postgres('replica').on(production).password('secret');

    const issues = await compileIssues(composition([first, second, backend('api').on(production).port(3000)]));

    expect(issues).toEqual([
      {
        resource: 'accessory:replica',
        message: 'uses port 5432 on server:production, already taken by accessory:database',
        hint: 'give it another port with .port(n), or run it on another server',
      },
    ]);
  });
});

describe('compiling custom accessories', () => {
  it('compiles a custom accessory and injects host and port into a connected backend', () => {
    const production = server('production').ssh('203.0.113.10');
    const mysql = accessory('mysql').image('mysql:8').port(3306).on(production);
    const api = backend('api').on(production).port(3000).connect(mysql);

    const config = runCompose(composition([api, mysql]));

    expect(config.accessories?.mysql).toEqual({
      image: 'mysql:8',
      on: 'production',
      port: '127.0.0.1:3306:3306',
    });
    expect(config.apps[0]?.dependsOn).toEqual(['mysql']);
    expect(config.apps[0]?.pm2?.apps[0]?.env).toMatchObject({
      MYSQL_HOST: '127.0.0.1',
      MYSQL_PORT: '3306',
    });
    expect(config.apps[0]?.pm2?.apps[0]?.env?.MYSQL_URL).toBeUndefined();
  });

  it('maps custom env, volumes, command and health check when set', () => {
    const production = server('production').ssh('203.0.113.10');
    const mysql = accessory('mysql')
      .image('mysql:8')
      .port(3306)
      .on(production)
      .env({ MYSQL_ROOT_PASSWORD: 'secret' })
      .volumes(['mysql-data:/var/lib/mysql'])
      .command(['mysqld', '--skip-name-resolve'])
      .healthCheck('mysqladmin ping');

    const config = runCompose(composition([mysql, backend('api').on(production).port(3000)]));

    expect(config.accessories?.mysql).toEqual({
      image: 'mysql:8',
      on: 'production',
      port: '127.0.0.1:3306:3306',
      env: { MYSQL_ROOT_PASSWORD: 'secret' },
      directories: ['mysql-data:/var/lib/mysql'],
      command: ['mysqld', '--skip-name-resolve'],
      healthCheck: { command: 'mysqladmin ping' },
    });
  });

  it('reports a custom accessory without an image', async () => {
    const production = server('production').ssh('203.0.113.10');
    const mysql = accessory('mysql').port(3306).on(production);

    const issues = await compileIssues(composition([mysql, backend('api').on(production).port(3000)]));

    expect(issues).toEqual([
      {
        resource: 'accessory:mysql',
        message: 'needs an image',
        hint: 'call .image("mysql:8")',
      },
    ]);
  });

  it('reports two custom accessories using the same port on one server', async () => {
    const production = server('production').ssh('203.0.113.10');
    const first = accessory('mysql').image('mysql:8').port(3306).on(production);
    const second = accessory('mariadb').image('mariadb:11').port(3306).on(production);

    const issues = await compileIssues(
      composition([first, second, backend('api').on(production).port(3000)]),
    );

    expect(issues).toEqual([
      {
        resource: 'accessory:mysql',
        message: 'uses port 3306 on server:production, already taken by accessory:mariadb',
        hint: 'run it on another server',
      },
    ]);
  });

  it('skips the port clash check and env injection for a custom accessory without a port', () => {
    const production = server('production').ssh('203.0.113.10');
    const first = accessory('worker-a').image('busybox:1').on(production);
    const second = accessory('worker-b').image('busybox:1').on(production);
    const api = backend('api').on(production).port(3000).connect(first);

    const config = runCompose(composition([api, first, second]));

    expect(config.accessories?.['worker-a']).toEqual({
      image: 'busybox:1',
      on: 'production',
    });
    expect(config.apps[0]?.dependsOn).toEqual(['worker-a']);
    expect(config.apps[0]?.pm2?.apps[0]?.env).toEqual({ SHIPNODE_WORKER_A_HOST: '127.0.0.1' });
    expect(config.apps[0]?.pm2?.apps[0]?.env?.WORKER_A_HOST).toBeUndefined();
    expect(config.apps[0]?.pm2?.apps[0]?.env?.WORKER_A_PORT).toBeUndefined();
  });
});

describe('accessory ports and redis passwords', () => {
  const production = server('production').ssh('203.0.113.10');

  it('runs two postgres on one server on different ports', () => {
    const first = postgres('database').on(production).password('secret');
    const second = postgres('replica').on(production).password('secret').port(5433);
    const api = backend('api').on(production).port(3000).connect(first, second);

    const config = runCompose(composition([api]));

    expect(config.accessories?.database.port).toBe('127.0.0.1:5432:5432');
    expect(config.accessories?.replica.port).toBe('127.0.0.1:5433:5432');
    expect(config.accessories?.database.directories).toEqual([
      'shipnode-database-data:/var/lib/postgresql/data',
    ]);
    expect(config.accessories?.replica.directories).toEqual([
      'shipnode-replica-data:/var/lib/postgresql/data',
    ]);
    expect(config.apps[0]?.pm2?.apps[0]?.env).toMatchObject({
      DATABASE_URL: 'postgres://postgres:secret@127.0.0.1:5432/postgres',
      REPLICA_URL: 'postgres://postgres:secret@127.0.0.1:5433/postgres',
    });
  });

  it('reports a port outside 1-65535', async () => {
    const cache = redis('cache').on(production).port(70000);

    const issues = await compileIssues(composition([cache]));

    expect(issues).toContainEqual({
      resource: 'accessory:cache',
      message: 'port must be a whole number from 1 to 65535',
      hint: 'call .port(n) with a port from 1 to 65535',
    });
  });

  it('puts a generated redis password in env and the URL, on the host port', () => {
    const cache = redis('cache').on(production).port(6380);
    const api = backend('api').on(production).port(3000).connect(cache);

    const config = runCompose(composition([api]), { passwords: { cache: 'abc' } });

    expect(config.accessories?.cache.port).toBe('127.0.0.1:6380:6379');
    expect(config.accessories?.cache.env).toEqual({ REDISCLI_AUTH: 'abc' });
    expect(config.apps[0]?.pm2?.apps[0]?.env?.REDIS_URL).toBe('redis://:abc@127.0.0.1:6380');
  });

  it('encodes an explicit redis password and keeps it out of the command', () => {
    const cache = redis('cache').on(production).password('p@ss/word');
    const api = backend('api').on(production).port(3000).connect(cache);

    const config = runCompose(composition([api]));

    expect(config.accessories?.cache.env).toEqual({ REDISCLI_AUTH: 'p@ss/word' });
    expect(JSON.stringify(config.accessories?.cache.command)).not.toContain('p@ss/word');
    expect(config.apps[0]?.pm2?.apps[0]?.env?.REDIS_URL).toBe('redis://:p%40ss%2Fword@127.0.0.1:6379');
  });
});

describe('connection variables', () => {
  it('injects connection URLs and lets .env() override them', () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('db').on(production).password('p@ss/w?rd');
    const cache = redis('cache').on(production);
    const otherApi = backend('otherApi').on(production).port(4000);
    const api = backend('api')
      .on(production)
      .port(3000)
      .domain('api.example.com')
      .connect(db, cache, otherApi)
      .env({ DATABASE_URL: 'x' });

    const config = runCompose(composition([api]));
    const app = config.apps.find((candidate) => candidate.name === 'api');

    expect(app?.pm2?.apps[0]?.env).toEqual({
      DB_URL: 'postgres://postgres:p%40ss%2Fw%3Frd@127.0.0.1:5432/postgres',
      DB_POOL_URL: 'postgres://postgres:p%40ss%2Fw%3Frd@127.0.0.1:6432/postgres',
      DATABASE_URL: 'x',
      DATABASE_POOL_URL: 'postgres://postgres:p%40ss%2Fw%3Frd@127.0.0.1:6432/postgres',
      CACHE_URL: `redis://:${UNRESOLVED_SECRET}@127.0.0.1:6379`,
      REDIS_URL: `redis://:${UNRESOLVED_SECRET}@127.0.0.1:6379`,
      OTHERAPI_URL: 'http://127.0.0.1:4000',
      SHIPNODE_DB_HOST: '127.0.0.1',
      SHIPNODE_DB_POOLER_HOST: '127.0.0.1',
      SHIPNODE_CACHE_HOST: '127.0.0.1',
    });
  });

  it('uses a connected backend domain for its URL', () => {
    const production = server('production').ssh('203.0.113.10');
    const gateway = backend('gateway').on(production).port(4000).domain('gateway.example.com');
    const api = backend('api').on(production).port(3000).connect(gateway);

    const config = runCompose(composition([api]));
    const env = config.apps.find((app) => app.name === 'api')?.pm2?.apps[0]?.env;

    expect(env).toMatchObject({ GATEWAY_URL: 'https://gateway.example.com' });
  });

  it('uses the target server ssh host for a backend on another server', () => {
    const first = server('first').ssh('10.0.0.1');
    const second = server('second').ssh('10.0.0.2');
    const other = backend('other').on(second).port(4000);
    const api = backend('api').on(first).port(3000).connect(other);

    const config = runCompose(composition([api]));
    const env = config.apps.find((app) => app.name === 'api')?.pm2?.apps[0]?.env;

    expect(env).toMatchObject({ OTHER_URL: 'http://10.0.0.2:4000' });
  });

  it('uses the target server private address for a backend on another server', () => {
    const first = server('first').ssh('203.0.113.1').privateAddress('10.0.0.1');
    const second = server('second').ssh('203.0.113.2').privateAddress('10.0.0.2');
    const other = backend('other').on(second).port(4000);
    const api = backend('api').on(first).port(3000).connect(other);

    const config = runCompose(composition([api]));
    const env = config.apps.find((app) => app.name === 'api')?.pm2?.apps[0]?.env;

    expect(env).toMatchObject({ OTHER_URL: 'http://10.0.0.2:4000' });
  });

  it('gives a backend without .port() a stable free port and connects to it', () => {
    const production = server('production').ssh('203.0.113.10');
    const other = backend('other').on(production);
    const api = backend('api').on(production).port(3000).connect(other);

    const first = runCompose(composition([api]));
    const second = runCompose(composition([backend('zzz').on(production), api]));

    const port = (config: typeof first, name: string) =>
      config.apps.find((app) => app.name === name)?.pm2?.apps[0]?.port;
    const otherPort = port(first, 'other');
    expect(otherPort).toBeGreaterThanOrEqual(4000);
    expect(otherPort).toBeLessThan(5000);
    expect(port(second, 'other')).toBe(otherPort);
    expect(port(second, 'zzz')).not.toBe(otherPort);
    expect(first.apps.find((app) => app.name === 'api')?.pm2?.apps[0]?.env?.OTHER_URL)
      .toBe(`http://127.0.0.1:${otherPort}`);
  });

  it('reserves one port per web instance and reports a clash inside the range', async () => {
    const production = server('production').ssh('203.0.113.10');
    const api = backend('api').on(production).port(3000).instances(3);

    const clash = await compileIssues(composition([api, backend('admin').on(production).port(3002)]));
    // Apps are checked in name order, so the clash is reported on the second one.
    expect(clash).toEqual([
      {
        resource: 'app:api',
        message: 'uses port 3002 on server:production, already taken by app:admin',
        hint: 'give one of them another .port(), or leave .port() out to get a free one',
      },
    ]);

    expect(() => runCompose(composition([api, backend('admin').on(production).port(3003)]))).not.toThrow();
  });

  it('automatic ports leave room for every instance', async () => {
    const production = server('production').ssh('203.0.113.10');
    const config = runCompose(composition([
      backend('api').on(production).instances(4),
      backend('admin').on(production).instances(4),
      backend('jobs').on(production).instances(4),
    ]));
    const bases = config.apps.map((app) => app.pm2?.apps.find((entry) => entry.port !== undefined)?.port ?? 0);
    const used = bases.flatMap((base) => [base, base + 1, base + 2, base + 3]);
    expect(new Set(used).size).toBe(12);
  });

  it('reports two apps on one port or one domain', async () => {
    const production = server('production').ssh('203.0.113.10');
    const a = backend('a').on(production).port(3000).domain('x.example.com');
    const b = backend('b').on(production).port(3000);
    const web = frontend('web').on(production).domain('x.example.com');

    const issues = await compileIssues(composition([a, b, web]));

    expect(issues).toEqual(expect.arrayContaining([
      {
        resource: 'app:b',
        message: 'uses port 3000 on server:production, already taken by app:a',
        hint: 'give one of them another .port(), or leave .port() out to get a free one',
      },
      {
        resource: 'app:web',
        message: 'uses domain x.example.com, already taken by app:a',
        hint: 'give one of them another .domain()',
      },
    ]));
  });

  it('injects connection variables into a worker', () => {
    const production = server('production').ssh('10.0.0.4');
    const db = postgres('primary').on(production).password('secret');
    const jobs = worker('jobs').on(production).connect(db).start('node worker.js');

    const config = runCompose(composition([jobs]));
    const env = config.apps[0]?.pm2?.apps[0]?.env;

    expect(env).toMatchObject({
      PRIMARY_URL: 'postgres://postgres:secret@127.0.0.1:5432/postgres',
      DATABASE_URL: 'postgres://postgres:secret@127.0.0.1:5432/postgres',
      SHIPNODE_PRIMARY_HOST: '127.0.0.1',
    });
  });

  it('adds nothing when connecting to a worker or frontend', () => {
    const production = server('production').ssh('203.0.113.10');
    const jobs = worker('jobs').on(production).start('node worker.js');
    const web = frontend('web').on(production).domain('example.com');
    const api = backend('api').on(production).port(3000).connect(jobs, web);

    const config = runCompose(composition([api, jobs, web]));
    const env = config.apps.find((app) => app.name === 'api')?.pm2?.apps[0]?.env;

    expect(env).toBeUndefined();
  });

  it('keeps frontend .connect() to a backend without a domain as ordering only', () => {
    const production = server('production').ssh('203.0.113.10');
    const api = backend('api').on(production);
    const web = frontend('web').on(production).connect(api).domain('example.com');

    const config = runCompose(composition([web]));

    expect(config.apps.map((app) => app.name)).toEqual(['api', 'web']);
    expect(config.apps.find((app) => app.name === 'web')?.pm2).toBeUndefined();
    expect(config.apps.find((app) => app.name === 'web')?.buildEnv).toBeUndefined();
    expect(config.apps.find((app) => app.name === 'api')?.pm2?.apps[0]?.env).toBeUndefined();
  });

  it('passes connected backend URLs to the frontend build with all prefixes, with .env() winning', () => {
    const production = server('production').ssh('203.0.113.10');
    const api = backend('core').on(production).port(3000).domain('core.example.com');
    const web = frontend('web').on(production).domain('example.com').connect(api);
    const vite = frontend('vite').on(production).domain('v.example.com').connect(api)
      .env({ API_URL: 'https://override.example.com', VITE_MODE: 'prod' });

    const config = runCompose(composition([web, vite]));
    const core = 'https://core.example.com';

    expect(config.apps.find((app) => app.name === 'web')?.buildEnv).toEqual({
      CORE_URL: core,
      VITE_CORE_URL: core,
      NEXT_PUBLIC_CORE_URL: core,
      PUBLIC_CORE_URL: core,
      API_URL: core,
      VITE_API_URL: core,
      NEXT_PUBLIC_API_URL: core,
      PUBLIC_API_URL: core,
    });
    expect(config.apps.find((app) => app.name === 'vite')?.buildEnv).toEqual({
      CORE_URL: core,
      VITE_CORE_URL: core,
      NEXT_PUBLIC_CORE_URL: core,
      PUBLIC_CORE_URL: core,
      API_URL: 'https://override.example.com',
      VITE_API_URL: core,
      NEXT_PUBLIC_API_URL: core,
      PUBLIC_API_URL: core,
      VITE_MODE: 'prod',
    });
  });

  it('lets .env() override a prefixed frontend URL variable', () => {
    const production = server('production').ssh('203.0.113.10');
    const api = backend('core').on(production).port(3000).domain('core.example.com');
    const web = frontend('web').on(production).domain('example.com').connect(api)
      .env({ VITE_API_URL: 'x' });

    const buildEnv = runCompose(composition([web]))
      .apps.find((app) => app.name === 'web')?.buildEnv;

    expect(buildEnv?.VITE_API_URL).toBe('x');
    expect(buildEnv?.API_URL).toBe('https://core.example.com');
    expect(buildEnv?.NEXT_PUBLIC_API_URL).toBe('https://core.example.com');
    expect(buildEnv?.PUBLIC_API_URL).toBe('https://core.example.com');
  });

  it('rejects a frontend that connects to a database', async () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('db').on(production).password('secret');
    const web = frontend('web').on(production).connect(db);

    const issues = await compileIssues(composition([web]));

    expect(issues).toContainEqual({
      resource: 'app:web',
      message: 'cannot connect to accessory:db: a browser cannot reach a database',
      hint: 'connect a backend to it instead',
    });
  });
});

describe('compile checks and schema mapping', () => {
  it('reports a server with no ssh address', async () => {
    const production = server('production');
    const api = backend('api').on(production);

    const issues = await compileIssues(composition([api]));

    expect(issues).toEqual([
      {
        resource: 'server:production',
        message: 'has no address',
        hint: 'call .ssh("203.0.113.10")',
      },
    ]);
  });

  it('maps an invalid app domain to the app id', async () => {
    const production = server('production').ssh('203.0.113.10');
    const api = backend('api').on(production).port(3000).domain('https://x.com');

    const issues = await compileIssues(composition([api]));

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      resource: 'app:api',
      hint: 'check domain',
    });
    expect(issues[0]?.message).toContain('Must be a valid domain');
  });

  it('throws a ConfigError listing all issues', () => {
    const broken = server('broken');
    const second = server('second').ssh('203.0.113.11');
    const db = postgres('database').on(broken).password(undefined);
    const orphan = backend('orphan');

    const value = composition([broken, second, db, orphan, backend('api').on(broken)]);

    let thrown: unknown;
    try {
      runCompose(value);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ConfigError);
    const message = (thrown as Error).message;
    expect(message.startsWith('Invalid shipnode composition:\n')).toBe(true);
    expect(message).toContain('server:broken: has no address. Call .ssh("203.0.113.10").');
    expect(message).toContain(
      'accessory:database: needs a password. Call .password(process.env.DB_PASSWORD).',
    );
    expect(message).toContain(
      'app:orphan: does not say where it runs. Call .on(server) or .on(fleet).',
    );
  });

  it('reports graph and compile issues together in one failure', async () => {
    const a = server('a').ssh('10.0.0.1');
    const b = server('b');
    const db = postgres('database').on(a).password(undefined);
    const x = backend('x').on(a).connect(db);
    const y = backend('y').connect(x);
    const x2 = backend('x').on(a).port(4000);
    const web = frontend('web').on(fleet('edge')).domain('https://bad.com');

    const issues = await compileIssues(composition([[x, y, x2], web, b]));

    expect(issues).toEqual([
      {
        resource: 'app:x',
        message: 'is defined twice with different settings',
        hint: 'make both definitions match or rename one; they differ at "connect"',
      },
      {
        resource: 'server:b',
        message: 'has no address',
        hint: 'call .ssh("203.0.113.10")',
      },
      {
        resource: 'fleet:edge',
        message: 'has no servers',
        hint: 'call .add(server(...))',
      },
      {
        resource: 'app:y',
        message: 'does not say where it runs',
        hint: 'call .on(server) or .on(fleet)',
      },
      {
        resource: 'accessory:database',
        message: 'needs a password',
        hint: 'call .password(process.env.DB_PASSWORD)',
      },
    ]);
  });

  it('uses defaultRemotePath when the composition has no remotePath', () => {
    const production = server('production').ssh('203.0.113.10');
    const api = backend('api').on(production).port(3000);

    const defaulted = runCompose(composition([api]), { defaultRemotePath: '/var/www/shop' });
    const explicit = runCompose(
      composition([api], { remotePath: '/srv/shop' }),
      { defaultRemotePath: '/var/www/shop' },
    );
    const schemaDefault = runCompose(composition([api]));

    expect(defaulted.remotePath).toBe('/var/www/shop');
    expect(explicit.remotePath).toBe('/srv/shop');
    expect(schemaDefault.remotePath).toBe('/var/www/app');
  });

  it('passes workspace options through', () => {
    const production = server('production').ssh('203.0.113.10');
    const api = backend('api').on(production).port(3000);

    const config = runCompose(
      composition([api], {
        remotePath: '/srv/app',
        nodeVersion: '22',
        pkgManager: 'pnpm',
        installCommand: 'pnpm install --frozen-lockfile',
        aliases: { migrate: 'pnpm prisma migrate deploy' },
        registry: {
          server: 'registry.example.com',
          username: 'deploy',
          passwordEnv: 'REGISTRY_PASSWORD',
        },
      }),
    );

    expect(config.remotePath).toBe('/srv/app');
    expect(config.nodeVersion).toBe('22');
    expect(config.pkgManager).toBe('pnpm');
    expect(config.installCommand).toBe('pnpm install --frozen-lockfile');
    expect(config.aliases).toEqual({ migrate: 'pnpm prisma migrate deploy' });
    expect(config.registry).toEqual({
      server: 'registry.example.com',
      username: 'deploy',
      passwordEnv: 'REGISTRY_PASSWORD',
    });
  });

  it('never mutates resources while compiling', () => {
    const production = server('production').ssh('203.0.113.10').port(2222);
    const db = postgres('database').on(production).password('secret');
    const api = backend('api')
      .source('apps/api')
      .on(production)
      .port(3000)
      .connect(db)
      .env({ NODE_ENV: 'production' });
    const resources = [production, db, api];
    const before = resources.map((resource) => cloneValue(resource.definition));

    runCompose(composition(resources));

    expect(resources.map((resource) => resource.definition)).toEqual(before);
  });
});

describe('compiling runtime, prebuilt, Cloudflare and backup resources', () => {
  it('compiles a watt backend', () => {
    const production = server('production').ssh('203.0.113.10');
    const api = backend('api')
      .on(production)
      .port(3000)
      .watt({ main: 'dist/server.js', maxHeapUsed: '512M' });

    const config = runCompose(composition([api]));

    expect(config.apps[0]).toMatchObject({
      name: 'api',
      appType: 'backend',
      runtime: 'watt',
      watt: { main: 'dist/server.js', maxHeapUsed: '512M' },
    });
    expect(config.apps[0]?.orange).toBeUndefined();
  });

  it('compiles an orange backend and lets schema defaults fill the rest', () => {
    const production = server('production').ssh('203.0.113.10');
    const api = backend('api')
      .on(production)
      .port(3000)
      .orange({ build: 'npm run build' });

    const config = runCompose(composition([api]));

    expect(config.apps[0]).toMatchObject({
      name: 'api',
      appType: 'backend',
      runtime: 'orange',
      orange: {
        config: 'wrangler.jsonc',
        build: 'npm run build',
        engineImage: 'rivetdev/engine:3.1.1',
      },
    });
    expect(config.apps[0]?.watt).toBeUndefined();
  });

  it('compiles prebuilt upload paths on a backend', () => {
    const production = server('production').ssh('203.0.113.10');
    const api = backend('api')
      .on(production)
      .port(3000)
      .prebuilt(['.output', 'package.json']);

    const config = runCompose(composition([api]));

    expect(config.apps[0]?.prebuilt).toEqual({ paths: ['.output', 'package.json'] });
  });

  it('compiles server Cloudflare access and workspace Cloudflare options', () => {
    const production = server('production')
      .ssh('203.0.113.10')
      .cloudflareAccess('cloudflared access ssh --hostname %h');
    const api = backend('api').on(production).port(3000);

    const config = runCompose(
      composition([api], {
        cloudflare: { zone: 'example.com', tunnelName: 'prod', lockdownFirewall: true },
      }),
    );

    expect(config.servers.production).toMatchObject({
      host: '203.0.113.10',
      proxyMode: 'cloudflare',
      proxyCommand: 'cloudflared access ssh --hostname %h',
    });
    expect(config.cloudflare).toMatchObject({
      zone: 'example.com',
      tunnelName: 'prod',
      lockdownFirewall: true,
    });
  });

  it('compiles postgres backup settings and the loopback database they read', () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('database').on(production).password('secret').backup({
      s3Bucket: 'backups',
      s3Prefix: 'prod',
      s3Endpoint: 'https://r2.example.com',
      schedule: 'daily',
      retentionDays: 30,
      strategy: 'restic',
      keepDaily: 7,
      keepWeekly: 4,
      keepMonthly: 6,
    });
    const api = backend('api').on(production).port(3000).connect(db);

    const config = runCompose(composition([api, db]));

    expect(config.backup).toEqual({
      s3Bucket: 'backups',
      s3Prefix: 'prod',
      s3Endpoint: 'https://r2.example.com',
      schedule: 'daily',
      retentionDays: 30,
      strategy: 'restic',
      keepDaily: 7,
      keepWeekly: 4,
      keepMonthly: 6,
    });
    expect(config.database).toEqual({
      type: 'postgres',
      on: 'production',
      host: '127.0.0.1',
      port: 5432,
      name: 'postgres',
      user: 'postgres',
      password: 'secret',
    });
  });

  it('reports a second postgres .backup()', async () => {
    const firstServer = server('first').ssh('203.0.113.10');
    const secondServer = server('second').ssh('203.0.113.11');
    const first = postgres('first-db')
      .on(firstServer)
      .password('secret')
      .backup({ s3Bucket: 'backups' });
    const second = postgres('second-db')
      .on(secondServer)
      .password('secret')
      .backup({ s3Bucket: 'backups' });

    const issues = await compileIssues(composition([first, second]));

    expect(issues).toEqual([
      {
        resource: 'accessory:second-db',
        message: 'only one database can be backed up per workspace',
        hint: 'remove .backup() from one of them',
      },
    ]);
  });
});

describe('compiling deployment settings and processes', () => {
  it('compiles env, shared paths, retention, caddy, hooks and backend settings', () => {
    const production = server('production').ssh('203.0.113.10');
    const beforeFleet = (): void => undefined;
    const afterFleet = (): void => undefined;
    const api = backend('api')
      .source('apps/api')
      .on(production)
      .port(3000)
      .envFile('.env.production')
      .sharedDirs(['storage/app'])
      .sharedFiles(['.env'])
      .keepReleases(10)
      .beforeFleet(beforeFleet)
      .afterFleet(afterFleet)
      .caddy({ append: 'encode gzip' })
      .plainHttp()
      .blueGreenRetention('rollback')
      .maxMemory('512M');

    const config = runCompose(composition([api]));
    const app = config.apps[0];

    expect(app).toMatchObject({
      name: 'api',
      envFile: '.env.production',
      sharedDirs: ['storage/app'],
      sharedFiles: ['.env'],
      keepReleases: 10,
      caddy: { append: 'encode gzip', http: true },
      blueGreenRetention: 'rollback',
    });
    expect(app?.hooks).toEqual({ beforeFleet, afterFleet });
    expect(app?.pm2?.apps[0]).toMatchObject({
      name: 'api',
      port: 3000,
      maxMemory: '512M',
    });
  });

  it('compiles base settings on a frontend', () => {
    const production = server('production').ssh('203.0.113.10');
    const web = frontend('web')
      .source('apps/web')
      .on(production)
      .domain('example.com')
      .envFile('.env.web')
      .sharedDirs(['uploads'])
      .sharedFiles(['robots.txt'])
      .keepReleases(3)
      .plainHttp();

    const config = runCompose(composition([web]));

    expect(config.apps[0]).toMatchObject({
      name: 'web',
      envFile: '.env.web',
      sharedDirs: ['uploads'],
      sharedFiles: ['robots.txt'],
      keepReleases: 3,
      caddy: { http: true },
    });
  });

  it('compiles healthCheck(false) as disabled and keeps given options', () => {
    const production = server('production').ssh('203.0.113.10');
    const off = backend('off').on(production).port(3000).healthCheck(false);
    const tuned = backend('tuned').on(production).port(3001).healthCheck('/up', { timeout: 60 });

    const config = runCompose(composition([off, tuned]));
    const offApp = config.apps.find((app) => app.name === 'off');
    const tunedApp = config.apps.find((app) => app.name === 'tuned');

    expect(offApp?.healthCheck.enabled).toBe(false);
    expect(tunedApp?.healthCheck).toMatchObject({
      enabled: true,
      path: '/up',
      timeout: 60,
      retries: 3,
      startupDelay: 3,
      strict: true,
    });
  });

  it('appends extra processes after the main pm2 app and replaces by name', () => {
    const production = server('production').ssh('203.0.113.10');
    const api = backend('api')
      .on(production)
      .port(3000)
      .process({
        name: 'queue',
        command: 'node queue.js',
        instances: 2,
        maxMemory: '256M',
        env: { QUEUE: 'mail' },
        placement: 'primary',
      })
      .process({ name: 'cron', command: 'node cron.js' });

    const config = runCompose(composition([api]));
    const apps = config.apps[0]?.pm2?.apps;

    expect(apps).toHaveLength(3);
    expect(apps?.[0]).toMatchObject({ name: 'api', port: 3000 });
    expect(apps?.[1]).toEqual({
      name: 'queue',
      command: 'node queue.js',
      instances: 2,
      maxMemory: '256M',
      env: { QUEUE: 'mail' },
      placement: 'primary',
    });
    expect(apps?.[2]).toEqual({ name: 'cron', command: 'node cron.js' });
    expect(apps?.[1]).not.toHaveProperty('port');
    expect(apps?.[2]).not.toHaveProperty('port');

    const replaced = runCompose(
      composition([api.process({ name: 'queue', command: 'node queue-v2.js' })]),
    );
    const replacedApps = replaced.apps[0]?.pm2?.apps;

    expect(replacedApps).toHaveLength(3);
    expect(replacedApps?.[1]).toEqual({ name: 'queue', command: 'node queue-v2.js' });
    expect(replacedApps?.[2]).toEqual({ name: 'cron', command: 'node cron.js' });
  });

  it('gives an extra process the connection env, with its own env winning', () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('database').on(production).password('secret');
    const api = backend('api')
      .on(production)
      .port(3000)
      .connect(db)
      .process({
        name: 'queue',
        command: 'node queue.js',
        env: { QUEUE: 'mail', DATABASE_URL: 'custom://override' },
      })
      .process({ name: 'cron', command: 'node cron.js' });

    const config = runCompose(composition([api]));
    const apps = config.apps[0]?.pm2?.apps;

    expect(apps?.[1]?.env).toEqual({
      DATABASE_URL: 'custom://override',
      DATABASE_POOL_URL: 'postgres://postgres:secret@127.0.0.1:6432/postgres',
      SHIPNODE_DATABASE_HOST: '127.0.0.1',
      SHIPNODE_DATABASE_POOLER_HOST: '127.0.0.1',
      QUEUE: 'mail',
    });
    expect(apps?.[2]?.env).toEqual({
      DATABASE_URL: 'postgres://postgres:secret@127.0.0.1:5432/postgres',
      DATABASE_POOL_URL: 'postgres://postgres:secret@127.0.0.1:6432/postgres',
      SHIPNODE_DATABASE_HOST: '127.0.0.1',
      SHIPNODE_DATABASE_POOLER_HOST: '127.0.0.1',
    });
  });

  it('compiles worker maxMemory and placement onto its pm2 app', () => {
    const production = server('production').ssh('203.0.113.10');
    const jobs = worker('jobs')
      .on(production)
      .start('node worker.js')
      .maxMemory('256M')
      .placement('primary');

    const config = runCompose(composition([jobs]));

    expect(config.apps[0]?.pm2?.apps[0]).toMatchObject({
      name: 'jobs',
      command: 'node worker.js',
      maxMemory: '256M',
      placement: 'primary',
    });
    expect(config.apps[0]?.healthCheck.enabled).toBe(false);
  });
});

describe('IPv6 servers and alternate blue-green port', () => {
  it('uses an IPv6 server name as its SSH host', () => {
    const ipv6 = server('2001:db8::1');
    const api = backend('api').on(ipv6).port(3000);

    const config = runCompose(composition([api]));

    expect(config.servers['2001:db8::1']?.host).toBe('2001:db8::1');
  });

  it('keeps an IPv4 cross-server backend URL unchanged', () => {
    const first = server('10.0.0.1');
    const second = server('10.0.0.2');
    const other = backend('other').on(second).port(3000);
    const api = backend('api').on(first).port(3000).connect(other);

    const config = runCompose(composition([api]));
    const env = config.apps.find((app) => app.name === 'api')?.pm2?.apps[0]?.env;

    expect(env).toMatchObject({ OTHER_URL: 'http://10.0.0.2:3000' });
  });

  it('brackets an IPv6 backend URL in a cross-server connection', () => {
    const ipv6 = server('2001:db8::1');
    const other = backend('other').on(ipv6).port(3000);
    const api = backend('api').on(server('203.0.113.1')).port(3000).connect(other);

    const config = runCompose(composition([api]));
    const env = config.apps.find((app) => app.name === 'api')?.pm2?.apps[0]?.env;

    expect(env).toMatchObject({ OTHER_URL: 'http://[2001:db8::1]:3000' });
  });

  it('reports cross-server accessory access that involves an IPv6 address', async () => {
    const ipv6 = server('2001:db8::1');
    const db = postgres('db').on(ipv6).password('secret');
    const api = backend('api').on(server('203.0.113.1')).port(3000).connect(db);

    const issues = await compileIssues(composition([api, db]));

    expect(issues).toEqual([
      {
        resource: 'accessory:db',
        message: 'cross-server access needs an IPv4 address',
        hint: 'give the servers an IPv4 .privateAddress()',
      },
    ]);
  });

  it('allows cross-server accessory access when the IPv6 server has an IPv4 private address', () => {
    const ipv6 = server('2001:db8::1').privateAddress('10.0.0.5');
    const db = postgres('db').on(ipv6).password('secret');
    const api = backend('api').on(server('203.0.113.1')).port(3000).connect(db);

    const config = runCompose(composition([api, db]));

    expect(config.accessories?.db.port).toBe('10.0.0.5:5432:5432');
    expect(config.apps[0]?.pm2?.apps[0]?.env).toMatchObject({
      DB_URL: 'postgres://postgres:secret@10.0.0.5:5432/postgres',
      DATABASE_URL: 'postgres://postgres:secret@10.0.0.5:5432/postgres',
    });
  });

  it('compiles .zeroDowntime(number) to zeroDowntime with altPort', () => {
    const box = server('production').ssh('203.0.113.10');
    const api = backend('api')
      .on(box)
      .port(3000)
      .domain('api.example.com')
      .zeroDowntime(3100);

    const config = runCompose(composition([api]));

    expect(config.apps[0]?.zeroDowntime).toBe(true);
    expect(config.apps[0]?.altPort).toBe(3100);
  });

  it('refuses an alternate port inside the range the instances use', () => {
    const production = server('production').ssh('203.0.113.10');
    const api = backend('api').on(production).port(3000).domain('api.example.com').instances(3);

    expect(() => runCompose(composition([api.zeroDowntime(3002)]))).toThrow(
      /altPort must leave room for 3 instances/,
    );
    expect(() => runCompose(composition([api.zeroDowntime(3003)]))).not.toThrow();
  });

  it('refuses instances that would run past the last TCP port', () => {
    const production = server('production').ssh('203.0.113.10');
    const api = backend('api').on(production).port(65534).instances(3);

    expect(() => runCompose(composition([api]))).toThrow(/not enough ports above the web port/);
  });

  it('clears altPort when zeroDowntime is turned off afterwards', () => {
    const box = server('production').ssh('203.0.113.10');
    const api = backend('api')
      .on(box)
      .port(3000)
      .domain('api.example.com')
      .zeroDowntime(3100)
      .zeroDowntime(false);

    const config = runCompose(composition([api]));

    expect(config.apps[0]?.zeroDowntime).toBe(false);
    expect(config.apps[0]?.altPort).toBeUndefined();
  });
});

describe('replicas and minReplicas placement', () => {
  function fourServerFleet() {
    return fleet('live').add(
      server('first').ssh('203.0.113.10'),
      server('second').ssh('203.0.113.11'),
      server('third').ssh('203.0.113.12'),
      server('fourth').ssh('203.0.113.13'),
    );
  }

  it('places replicas(2) on two selected servers and keeps every fleet server in config', () => {
    const live = fourServerFleet();
    const api = backend('api').on(live).replicas(2).port(3000).domain('api.example.com');

    const config = runCompose(composition([api]));
    const expected = pickReplicas('api', ['first', 'second', 'third', 'fourth'], 2);

    expect(config.apps[0]?.on).toEqual(expected);
    expect(config.apps[0]?.on).toHaveLength(2);
    expect(Object.keys(config.servers).sort()).toEqual(['first', 'fourth', 'second', 'third']);
  });

  it('runs on every fleet server without replicas()', () => {
    const live = fourServerFleet();
    const api = backend('api').on(live).port(3000);

    const config = runCompose(composition([api]));

    expect(config.apps[0]?.on).toEqual(['first', 'second', 'third', 'fourth']);
  });

  it('reports replicas() on an app that is not on a fleet', async () => {
    const box = server('box').ssh('203.0.113.10');
    const api = backend('api').on(box).replicas(2).port(3000);

    const issues = await compileIssues(composition([api]));

    expect(issues).toEqual([
      {
        resource: 'app:api',
        message: 'replicas() needs a fleet',
        hint: 'call .on(fleet(...))',
      },
    ]);
  });

  it('reports replicas that is not a whole number of one or more', async () => {
    const live = fourServerFleet();
    const zero = await compileIssues(composition([backend('zero').on(live).replicas(0).port(3000)]));
    const fractional = await compileIssues(
      composition([backend('fractional').on(live).replicas(1.5).port(3001)]),
    );

    const expected = [
      {
        resource: 'app:zero',
        message: 'replicas must be a whole number, 1 or more',
        hint: 'call .replicas(n) with a whole number',
      },
    ];
    expect(zero).toEqual(expected);
    expect(fractional).toEqual([
      {
        ...expected[0],
        resource: 'app:fractional',
      },
    ]);
  });

  it('reports replicas larger than the fleet', async () => {
    const live = fourServerFleet();
    const api = backend('api').on(live).replicas(5).port(3000);

    const issues = await compileIssues(composition([api]));

    expect(issues).toEqual([
      {
        resource: 'app:api',
        message: 'asks for 5 replicas but the fleet has 4 servers',
        hint: 'add servers to the fleet or lower .replicas()',
      },
    ]);
  });

  it('compiles minReplicas from a fleet onto its apps', () => {
    const live = fleet('live')
      .add(
        server('first').ssh('203.0.113.10'),
        server('second').ssh('203.0.113.11'),
        server('third').ssh('203.0.113.12'),
      )
      .minReplicas(2);
    const api = backend('api').on(live).port(3000).domain('api.example.com');

    const config = runCompose(composition([api]));

    expect(config.apps[0]?.minReplicas).toBe(2);
    expect(config.apps[0]?.on).toEqual(['first', 'second', 'third']);
  });

  it('reports minReplicas on a two-server fleet', async () => {
    const live = fleet('live')
      .add(server('first').ssh('203.0.113.10'), server('second').ssh('203.0.113.11'))
      .minReplicas(2);
    const api = backend('api').on(live).port(3000);

    const issues = await compileIssues(composition([api]));

    expect(issues).toEqual([
      {
        resource: 'app:api',
        message: 'minReplicas(2) must be lower than its 2 replicas',
        hint: 'a roll takes one replica at a time: lower minReplicas or add replicas',
      },
    ]);
  });

  it('reports minReplicas that is not lower than the app replicas(2) on a four-server fleet', async () => {
    const live = fourServerFleet().minReplicas(2);
    const api = backend('api').on(live).replicas(2).port(3000);

    const issues = await compileIssues(composition([api]));

    expect(issues).toEqual([
      {
        resource: 'app:api',
        message: 'minReplicas(2) must be lower than its 2 replicas',
        hint: 'a roll takes one replica at a time: lower minReplicas or add replicas',
      },
    ]);
  });

  it('reports minReplicas that is not a whole number of one or more', async () => {
    const live = fourServerFleet().minReplicas(0);
    const api = backend('api').on(live).port(3000);

    const issues = await compileIssues(composition([api]));

    expect(issues).toEqual([
      {
        resource: 'app:api',
        message: 'minReplicas must be a whole number, 1 or more',
        hint: 'call .minReplicas(n) with a whole number',
      },
    ]);
  });

  it('reports a balanced app with a single replica', async () => {
    const live = fourServerFleet().balancer();
    const api = backend('api').on(live).replicas(1).port(3000).domain('api.example.com');

    const issues = await compileIssues(composition([api]));

    expect(issues).toEqual([
      {
        resource: 'app:api',
        message: 'a balanced app needs two or more replicas',
        hint: 'raise .replicas() or remove .balancer()',
      },
    ]);
  });

  it('keeps the fleet balancer on the first fleet server even when replicas exclude it', () => {
    const names = ['first', 'second', 'third', 'fourth'];
    let appName = '';
    for (let index = 0; index < 100; index += 1) {
      const candidate = `api-${index}`;
      if (!pickReplicas(candidate, names, 2).includes('first')) {
        appName = candidate;
        break;
      }
    }
    expect(appName).not.toBe('');

    const live = fourServerFleet().balancer();
    const api = backend(appName).on(live).replicas(2).port(3000).domain('api.example.com');

    const config = runCompose(composition([api]));

    expect(config.apps[0]?.on).toEqual(pickReplicas(appName, names, 2));
    expect(config.apps[0]?.balancer).toEqual({ on: 'first' });
  });

  it('derives accessory addressing from the chosen replicas only', () => {
    const first = server('first').ssh('203.0.113.10').privateAddress('10.0.0.10');
    const second = server('second').ssh('203.0.113.11').privateAddress('10.0.0.11');
    const third = server('third').ssh('203.0.113.12').privateAddress('10.0.0.12');
    const fourth = server('fourth').ssh('203.0.113.13').privateAddress('10.0.0.13');
    const [chosen] = pickReplicas('api', ['first', 'second', 'third', 'fourth'], 1);
    const selected = [first, second, third, fourth].find((item) => item.name === chosen);
    expect(selected).toBeDefined();
    if (selected === undefined) return;

    const live = fleet('live').add(first, second, third, fourth);
    const db = postgres('database').on(selected).password('secret');
    const api = backend('api').on(live).replicas(1).port(3000).connect(db);

    const config = runCompose(composition([api]));

    expect(config.apps[0]?.on).toEqual([chosen]);
    expect(config.accessories?.database.port).toBe('127.0.0.1:5432:5432');
    expect(config.apps[0]?.pm2?.apps[0]?.env?.DATABASE_URL).toBe(
      'postgres://postgres:secret@127.0.0.1:5432/postgres',
    );
  });
});

describe('fleets with a provider', () => {
  const options = { type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'] };
  const provided = [
    { name: 'shop-web-1', id: '1', host: '203.0.113.10', privateAddress: '10.0.0.2' },
    { name: 'shop-web-2', id: '2', host: '203.0.113.11', privateAddress: '10.0.0.3' },
  ];
  const providerServers = { web: provided };

  it('asks an app on a provider fleet to say its replicas, before anything else', async () => {
    const web = fleet('web').provider(hetzner(options));
    const expected = [
      {
        resource: 'app:api',
        message: 'runs on fleet:web, whose servers a provider creates, and must say how many replicas it wants',
        hint: 'call .replicas(n)',
      },
    ];

    expect(await compileIssues(composition([backend('api').on(web)]))).toEqual(expected);
    expect(
      await compileIssues(composition([backend('api').on(web).domain('api.example.com')]), {
        providerServers,
      }),
    ).toEqual(expected);
  });

  it('reports more replicas than servers with the scale hint', async () => {
    const web = fleet('web').provider(hetzner(options));
    const issues = await compileIssues(
      composition([backend('api').on(web).replicas(3).domain('api.example.com')]),
      { providerServers },
    );

    expect(issues).toEqual([
      {
        resource: 'app:api',
        message: 'asks for 3 replicas but the fleet has 2 servers',
        hint: 'run: shipnode scale web',
      },
    ]);
  });

  it('compiles provider servers into config.servers and the app placement', () => {
    const web = fleet('web').provider(hetzner(options)).balancer();
    const api = backend('api').on(web).replicas(2).domain('api.example.com');

    const config = runCompose(composition([api]), { providerServers });

    expect(config.servers['shop-web-1']).toEqual({
      host: '203.0.113.10',
      privateAddress: '10.0.0.2',
      user: 'deploy',
      port: 22,
    });
    expect(config.servers['shop-web-2']).toEqual({
      host: '203.0.113.11',
      privateAddress: '10.0.0.3',
      user: 'deploy',
      port: 22,
    });
    expect(config.apps[0]?.on).toEqual(['shop-web-1', 'shop-web-2']);
    expect(config.apps[0]?.balancer).toEqual({ on: 'shop-web-1' });
  });

  it('uses the fleet user and identity file for provider servers', () => {
    const web = fleet('web').provider(hetzner({ ...options, user: 'ops', identityFile: '/keys/web' }));
    const api = backend('api').on(web).replicas(2).domain('api.example.com');

    const config = runCompose(composition([api]), {
      providerServers: {
        web: [
          { name: 'w1', id: '1', host: '203.0.113.10' },
          { name: 'w2', id: '2', host: '203.0.113.11' },
        ],
      },
    });

    expect(config.servers.w1).toEqual({
      host: '203.0.113.10',
      user: 'ops',
      port: 22,
      identityFile: '/keys/web',
    });
  });

  it('puts .add() members before provider servers', () => {
    const fixed = server('fixed').ssh('198.51.100.5');
    const web = fleet('web').add(fixed).provider(hetzner(options)).balancer();
    const api = backend('api').on(web).replicas(3).domain('api.example.com');

    const config = runCompose(composition([api]), { providerServers });

    expect(config.apps[0]?.on).toEqual(['fixed', 'shop-web-1', 'shop-web-2']);
    expect(config.apps[0]?.balancer).toEqual({ on: 'fixed' });
    expect(Object.keys(config.servers).sort()).toEqual(['fixed', 'shop-web-1', 'shop-web-2']);
  });

  it('picks replicas(1) from the combined list', () => {
    const fixed = server('fixed').ssh('198.51.100.5');
    const web = fleet('web').add(fixed).provider(hetzner(options));
    const api = backend('api').on(web).replicas(1).domain('api.example.com');

    const config = runCompose(composition([api]), { providerServers });

    expect(config.apps[0]?.on).toEqual(
      pickReplicas('api', ['fixed', 'shop-web-1', 'shop-web-2'], 1),
    );
  });

  it('checks minReplicas against the combined list', async () => {
    const web = fleet('web').provider(hetzner(options)).minReplicas(2);
    const api = backend('api').on(web).replicas(2).domain('api.example.com');

    const issues = await compileIssues(composition([api]), { providerServers });

    expect(issues.map((issue) => issue.message)).toEqual([
      'minReplicas(2) must be lower than its 2 replicas',
    ]);
  });

  it('reports an empty provider fleet with the scale hint', async () => {
    const web = fleet('web').provider(hetzner(options)).balancer();
    const issues = await compileIssues(
      composition([backend('api').on(web).replicas(2).domain('api.example.com')]),
    );

    expect(issues).toEqual([
      {
        resource: 'app:api',
        message: 'runs on fleet:web which has no servers yet',
        hint: 'run: shipnode scale web',
      },
    ]);
  });

  it('reports a provider server that clashes with a server in the config', async () => {
    const clash = server('shop-web-1').ssh('198.51.100.5');
    const web = fleet('web').add(clash).provider(hetzner(options));
    const issues = await compileIssues(
      composition([backend('api').on(web).replicas(2).domain('api.example.com')]),
      { providerServers },
    );

    expect(issues).toContainEqual({
      resource: 'fleet:web',
      message: 'server shop-web-1 from .shipnode/servers.json clashes with a server in the config',
      hint: 'remove it from .shipnode/servers.json or rename the server in the config',
    });
  });

  it('reports bad hetzner() options on the fleet', async () => {
    const noType = fleet('web').provider(hetzner({ type: '', location: 'nbg1', sshKeys: ['laptop'] }));
    const noKeys = fleet('db').provider(hetzner({ type: 'cpx22', location: 'nbg1', sshKeys: [] }));
    const issues = await compileIssues(
      composition([
        backend('api').on(noType).replicas(2).domain('api.example.com'),
        backend('jobs').on(noKeys).replicas(2).domain('jobs.example.com'),
      ]),
      {
        providerServers: {
          web: provided,
          db: [
            { name: 'db-1', id: '3', host: '203.0.113.20' },
            { name: 'db-2', id: '4', host: '203.0.113.21' },
          ],
        },
      },
    );

    expect(issues).toContainEqual({
      resource: 'fleet:web',
      message: 'hetzner() needs a type and a location',
      hint: '',
    });
    expect(issues).toContainEqual({
      resource: 'fleet:db',
      message: 'hetzner() needs at least one SSH key name',
      hint: '',
    });
  });

  it('ignores provider servers for a fleet without a provider', () => {
    const plain = fleet('web').add(server('one').ssh('203.0.113.1'), server('two').ssh('203.0.113.2'));
    const api = backend('api').on(plain).replicas(2).domain('api.example.com');

    const config = runCompose(composition([api]), { providerServers });

    expect(Object.keys(config.servers).sort()).toEqual(['one', 'two']);
    expect(config.apps[0]?.on).toEqual(pickReplicas('api', ['one', 'two'], 2));
  });
});

describe('autoscaled apps on provider fleets', () => {
  const options = { type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'] };
  const many = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      name: `shop-web-${index + 1}`,
      id: index + 1,
      host: `203.0.113.${10 + index}`,
    }));
  const state = (count: number): CompileCompositionOptions => ({ providerServers: { web: many(count) } });
  const limits = { min: 2, max: 6, load: 70 };

  it('needs no replicas(n): autoscale() answers the question', async () => {
    const web = fleet('web').provider(hetzner(options)).balancer();
    const api = backend('api').on(web).autoscale(limits).domain('api.example.com');
    const exit = await Effect.runPromiseExit(compileComposition(composition([api]), state(2)));
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('runs on every server of the fleet and carries its limits', () => {
    const web = fleet('web').provider(hetzner(options)).balancer();
    const api = backend('api').on(web).autoscale(limits).domain('api.example.com');

    for (const count of [2, 3, 5]) {
      const config = runCompose(composition([api]), state(count));
      expect(config.apps[0]?.on).toEqual(many(count).map((item) => item.name));
      expect(config.apps[0]?.autoscale).toEqual(limits);
    }
  });

  it('puts fixed members in front and still runs on all of them', () => {
    const fixed = server('fixed').ssh('198.51.100.5');
    const web = fleet('web').add(fixed).provider(hetzner(options)).balancer();
    const api = backend('api').on(web).autoscale(limits).domain('api.example.com');
    const config = runCompose(composition([api]), state(2));
    expect(config.apps[0]?.on).toEqual(['fixed', 'shop-web-1', 'shop-web-2']);
  });

  it('does not add autoscale to an app that has none', () => {
    const web = fleet('web').provider(hetzner(options)).balancer();
    const config = runCompose(composition([backend('api').on(web).replicas(2).domain('api.example.com')]), state(2));
    expect(config.apps[0]?.autoscale).toBeUndefined();
  });

  it('refuses an app with both replicas() and autoscale()', async () => {
    const web = fleet('web').provider(hetzner(options)).balancer();
    const api = backend('api').on(web).replicas(2).autoscale(limits).domain('api.example.com');
    expect(await compileIssues(composition([api]), state(2))).toEqual([
      { resource: 'app:api', message: 'has both replicas() and autoscale()', hint: 'keep one: a fixed count or limits' },
    ]);
  });

  it('refuses autoscale() on a fleet without .provider() and on a single server', async () => {
    const plain = fleet('plain').add(server('a').ssh('203.0.113.1'), server('b').ssh('203.0.113.2')).balancer();
    const expected = [
      { resource: 'app:api', message: 'autoscale() needs a fleet with a provider', hint: 'call .on(fleet(...).provider(hetzner({...})))' },
    ];
    expect(await compileIssues(composition([backend('api').on(plain).autoscale(limits).domain('api.example.com')]))).toEqual(expected);
    expect(await compileIssues(composition([backend('api').on(server('a').ssh('203.0.113.1')).autoscale(limits)]))).toEqual(expected);
  });

  it.each([
    { min: 0, max: 4, load: 70 },
    { min: 3, max: 2, load: 70 },
    { min: 2, max: 4, load: 0 },
    { min: 2, max: 4, load: 101 },
    { min: 1.5, max: 4, load: 70 },
    { min: 2, max: 4.5, load: 70 },
    { min: 2, max: 4, load: 70.5 },
    { min: Number.NaN, max: 4, load: 70 },
  ])('refuses the limits %j', async (bad) => {
    const web = fleet('web').provider(hetzner(options)).balancer();
    const api = backend('api').on(web).autoscale(bad).domain('api.example.com');
    expect(await compileIssues(composition([api]), state(2))).toEqual([
      {
        resource: 'app:api',
        message: 'autoscale needs whole numbers with 1 <= min <= max and 1 <= load <= 100',
        hint: 'call .autoscale({ min: 2, max: 6, load: 70 })',
      },
    ]);
  });

  it('refuses a balanced app whose autoscale min is 1, whatever number of servers there is now', async () => {
    const web = fleet('web').provider(hetzner(options)).balancer();
    const api = backend('api').on(web).autoscale({ min: 1, max: 3, load: 70 }).domain('api.example.com');
    // Two servers now: without this rule the config compiled, and stopped
    // compiling the moment autoscale shrank the fleet to one.
    expect(await compileIssues(composition([api]), state(2))).toContainEqual({
      resource: 'app:api',
      message: 'a balanced app needs two or more servers, but autoscale min is 1',
      hint: 'raise min to 2 or remove .balancer()',
    });
  });

  it('allows autoscale min 1 on a fleet without a balancer', () => {
    const web = fleet('web').provider(hetzner(options));
    const api = backend('api').on(web).autoscale({ min: 1, max: 3, load: 70 });
    expect(runCompose(composition([api]), state(2)).apps[0]?.autoscale).toEqual({ min: 1, max: 3, load: 70 });
  });

  it('refuses a balanced app with one replica before the fleet has any server', async () => {
    const web = fleet('web').provider(hetzner(options)).balancer();
    const api = backend('api').on(web).replicas(1).domain('api.example.com');
    expect(await compileIssues(composition([api]), state(0))).toContainEqual({
      resource: 'app:api',
      message: 'a balanced app needs two or more replicas',
      hint: 'raise .replicas() or remove .balancer()',
    });
  });

  it('requires min to be above the fleet minReplicas', async () => {
    const web = fleet('web').provider(hetzner(options)).balancer().minReplicas(2);
    const api = backend('api').on(web).autoscale({ min: 2, max: 6, load: 70 }).domain('api.example.com');
    const issues = await compileIssues(composition([api]), state(3));
    expect(issues).toContainEqual({
      resource: 'app:api',
      message: "autoscale min (2) must be above the fleet's minReplicas (2)",
      hint: 'a roll takes one replica at a time',
    });

    const fine = backend('api').on(web).autoscale({ min: 3, max: 6, load: 70 }).domain('api.example.com');
    const exit = await Effect.runPromiseExit(compileComposition(composition([fine]), state(3)));
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  it('says so when the fleet has fewer servers than min, and how to fix it', async () => {
    const web = fleet('web').provider(hetzner(options)).balancer();
    const api = backend('api').on(web).autoscale({ min: 3, max: 6, load: 70 }).domain('api.example.com');
    expect(await compileIssues(composition([api]), state(2))).toEqual([
      { resource: 'app:api', message: 'has 2 server(s) but autoscale min is 3', hint: 'run: shipnode scale web' },
    ]);
  });

  it('keeps the empty-fleet message when there are no servers at all', async () => {
    const web = fleet('web').provider(hetzner(options)).balancer();
    const api = backend('api').on(web).autoscale(limits).domain('api.example.com');
    expect(await compileIssues(composition([api]))).toEqual([
      { resource: 'app:api', message: 'runs on fleet:web which has no servers yet', hint: 'run: shipnode scale web' },
    ]);
  });

  it('applies the existing minReplicas check to the real server count', async () => {
    const web = fleet('web').provider(hetzner(options)).balancer().minReplicas(2);
    const api = backend('api').on(web).autoscale({ min: 3, max: 6, load: 70 }).domain('api.example.com');
    const issues = await compileIssues(composition([api]), state(2));
    expect(issues.map((issue) => issue.message)).toContain('minReplicas(2) must be lower than its 2 replicas');
  });

  it.each([1, 2.5, Number.NaN])('refuses replaceAfter %s', async (replaceAfter) => {
    const web = fleet('web').provider(hetzner(options)).balancer();
    const api = backend('api').on(web).autoscale({ ...limits, replaceAfter }).domain('api.example.com');
    expect((await compileIssues(composition([api]), state(2))).map((issue) => issue.message)).toEqual([
      'autoscale replaceAfter needs a whole number of 2 or more',
    ]);
  });

  it('carries replaceAfter into the config', () => {
    const web = fleet('web').provider(hetzner(options)).balancer();
    const api = backend('api').on(web).autoscale({ ...limits, replaceAfter: 3 }).domain('api.example.com');
    expect(runCompose(composition([api]), state(2)).apps[0]?.autoscale).toEqual({ ...limits, replaceAfter: 3 });
  });

  it('is accepted by the app schema only with whole limits in range', () => {
    const parse = (autoscale: unknown) => ShipnodeAppSchema.safeParse({ name: 'api', autoscale }).success;
    expect(parse({ min: 1, max: 1, load: 1 })).toBe(true);
    expect(parse({ min: 2, max: 6, load: 100 })).toBe(true);
    expect(parse({ min: 0, max: 6, load: 70 })).toBe(false);
    expect(parse({ min: 3, max: 2, load: 70 })).toBe(false);
    expect(parse({ min: 2, max: 6, load: 0 })).toBe(false);
    expect(parse({ min: 2, max: 6, load: 101 })).toBe(false);
    expect(parse({ min: 2.5, max: 6, load: 70 })).toBe(false);
    expect(parse({ min: 2, max: 6 })).toBe(false);
  });
});
