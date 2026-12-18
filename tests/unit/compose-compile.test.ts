import { Cause, Effect, Exit } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  COMPOSITION_BRAND,
  compileComposition,
  composition,
  isComposition,
  runCompose,
  type Composition,
} from '../../src/compose/compile.js';
import {
  CompositionInvalid,
  type CompositionIssue,
} from '../../src/compose/errors.js';
import {
  backend,
  fleet,
  frontend,
  postgres,
  redis,
  server,
  worker,
} from '../../src/compose/resources.js';
import { ConfigError } from '../../src/shared/errors.js';

async function compileIssues(value: Composition): Promise<ReadonlyArray<CompositionIssue>> {
  const exit = await Effect.runPromiseExit(compileComposition(value));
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

    expect(config.accessories?.database).toEqual({
      image: 'postgres:18',
      on: 'production',
      port: '127.0.0.1:5432:5432',
      directories: ['shipnode-database-data:/var/lib/postgresql'],
      env: { POSTGRES_PASSWORD: 'secret' },
      healthCheck: { command: 'pg_isready -U postgres' },
    });
    expect(config.apps[0]?.dependsOn).toEqual(['database']);
    expect(config.apps[0]?.pm2?.apps[0]?.env).toEqual({
      DATABASE_URL: 'postgres://postgres:secret@127.0.0.1:5432/postgres',
      SHIPNODE_DATABASE_HOST: '127.0.0.1',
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
      healthCheck: { command: 'redis-cli ping' },
    });
    expect(config.apps[0]?.dependsOn).toEqual(['cache']);
  });

  it('reports a missing postgres password', async () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('database').on(production);

    const issues = await compileIssues(composition([db]));

    expect(issues).toEqual([
      {
        resource: 'accessory:database',
        message: 'needs a password',
        hint: 'call .password(process.env.DB_PASSWORD)',
      },
    ]);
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
      DATABASE_URL: 'postgres://postgres:secret@10.0.0.5:5432/postgres',
      SHIPNODE_POSTGRES_HOST: '10.0.0.5',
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
      DATABASE_URL: 'postgres://postgres:secret@203.0.113.5:5432/postgres',
      SHIPNODE_POSTGRES_HOST: '203.0.113.5',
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
      CACHE_URL: 'redis://203.0.113.7:6379',
      REDIS_URL: 'redis://203.0.113.7:6379',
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
        hint: 'run it on another server',
      },
    ]);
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
      DATABASE_URL: 'x',
      CACHE_URL: 'redis://127.0.0.1:6379',
      REDIS_URL: 'redis://127.0.0.1:6379',
      OTHERAPI_URL: 'http://127.0.0.1:4000',
      SHIPNODE_DB_HOST: '127.0.0.1',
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

  it('passes connected backend URLs to the frontend build, with .env() winning', () => {
    const production = server('production').ssh('203.0.113.10');
    const api = backend('core').on(production).port(3000).domain('core.example.com');
    const web = frontend('web').on(production).domain('example.com').connect(api);
    const vite = frontend('vite').on(production).domain('v.example.com').connect(api)
      .env({ API_URL: 'https://override.example.com', VITE_MODE: 'prod' });

    const config = runCompose(composition([web, vite]));

    expect(config.apps.find((app) => app.name === 'web')?.buildEnv).toEqual({
      CORE_URL: 'https://core.example.com',
      API_URL: 'https://core.example.com',
    });
    expect(config.apps.find((app) => app.name === 'vite')?.buildEnv).toEqual({
      CORE_URL: 'https://core.example.com',
      API_URL: 'https://override.example.com',
      VITE_MODE: 'prod',
    });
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
    const db = postgres('database').on(broken);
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
    const db = postgres('database').on(a);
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

  it('passes workspace options through', () => {
    const production = server('production').ssh('203.0.113.10');
    const api = backend('api').on(production).port(3000);

    const config = runCompose(
      composition([api], { remotePath: '/srv/app', nodeVersion: '22', pkgManager: 'pnpm' }),
    );

    expect(config.remotePath).toBe('/srv/app');
    expect(config.nodeVersion).toBe('22');
    expect(config.pkgManager).toBe('pnpm');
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
