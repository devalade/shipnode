import { describe, expect, it } from 'vitest';
import {
  accessory,
  backend,
  fleet,
  frontend,
  isResource,
  postgres,
  redis,
  server,
  worker,
} from '../../src/compose/resources.js';
import { hetzner } from '../../src/domain/hetzner/provider.js';
import { fakeProvider } from '../testing/fake-provider.js';

describe('resource identity', () => {
  it('uses kind:name ids across every resource kind', () => {
    const db = postgres('database');
    const cache = redis('cache');

    expect(server('production').id).toBe('server:production');
    expect(fleet('production').id).toBe('fleet:production');
    expect(backend('api').id).toBe('app:api');
    expect(frontend('web').id).toBe('app:web');
    expect(worker('jobs').id).toBe('app:jobs');
    expect(db.id).toBe('accessory:database');
    expect(cache.id).toBe('accessory:cache');
  });

  it('exposes kind, name and branded definition for each kind', () => {
    const api = backend('api');
    const web = frontend('web');
    const jobs = worker('jobs');

    expect(api.kind).toBe('app');
    expect(api.definition.appKind).toBe('backend');
    expect(web.definition.appKind).toBe('frontend');
    expect(jobs.definition.appKind).toBe('worker');
    expect(postgres('db').definition.service).toBe('postgres');
    expect(redis('cache').definition.service).toBe('redis');
  });
});

describe('immutability', () => {
  it('returns a new server instance and leaves the original unchanged', () => {
    const base = server('production').ssh('203.0.113.10');
    const withPort = base.port(2222);
    const withIdentity = withPort.identityFile('~/.ssh/id_ed25519');

    expect(withPort).not.toBe(base);
    expect(withIdentity).not.toBe(withPort);
    expect(base.definition).toEqual({ ssh: { host: '203.0.113.10', user: 'deploy' } });
    expect(withPort.definition.ssh).toEqual({
      host: '203.0.113.10',
      user: 'deploy',
      port: 2222,
    });
    expect(withIdentity.definition.ssh.identityFile).toBe('~/.ssh/id_ed25519');
    expect(withPort.definition.ssh.identityFile).toBeUndefined();
  });

  it('returns a new app instance for every builder call', () => {
    const base = backend('api');
    const steps = [
      base.source('apps/api'),
      base.on(server('production')),
      base.port(3000),
      base.domain('api.example.com'),
      base.healthCheck('/health'),
      base.zeroDowntime(),
      base.start('node server.js'),
      base.instances(2),
      base.env({ NODE_ENV: 'production' }),
      base.preDeploy(() => undefined),
      base.postDeploy(() => undefined),
    ];

    for (const step of steps) {
      expect(step).not.toBe(base);
    }
    expect(base.definition).toEqual({ appKind: 'backend', connect: [], env: {} });
  });

  it('chains immutably and copies only the requested fields', () => {
    const production = server('production').ssh('203.0.113.10');
    const api = backend('api')
      .source('apps/api')
      .on(production)
      .port(3000)
      .domain('api.example.com');

    expect(api.definition.source).toBe('apps/api');
    expect(api.definition.on).toBe(production);
    expect(api.definition.port).toBe(3000);
    expect(api.definition.domain).toBe('api.example.com');
    expect(backend('api').definition.source).toBeUndefined();
  });

  it('supports frontend and worker specific builders immutably', () => {
    const web = frontend('web');
    const built = web.buildDir('dist/client');
    expect(built).not.toBe(web);
    expect(built.definition.buildDir).toBe('dist/client');
    expect(web.definition.buildDir).toBeUndefined();

    const jobs = worker('jobs');
    const deployed = jobs.start('node worker.js').instances(3).env({ QUEUE: 'default' });
    expect(deployed).not.toBe(jobs);
    expect(deployed.definition.start).toBe('node worker.js');
    expect(deployed.definition.instances).toBe(3);
    expect(deployed.definition.env).toEqual({ QUEUE: 'default' });
    expect(jobs.definition.start).toBeUndefined();
    expect(jobs.definition.env).toEqual({});
  });

  it('freezes resource definitions deeply and mutation throws', () => {
    const production = server('production').ssh('203.0.113.10').port(22);
    const db = postgres('database').version('16');
    const api = backend('api').source('apps/api').connect(db).env({ A: '1' });
    const web = frontend('web').connect(api);
    const jobs = worker('jobs').env({ B: '2' });
    const live = fleet('production').add(production);

    const definitions = [
      production.definition,
      production.definition.ssh,
      db.definition,
      api.definition,
      api.definition.connect,
      api.definition.env,
      web.definition.connect,
      jobs.definition.env,
      live.definition,
      live.definition.servers,
    ];

    for (const definition of definitions) {
      expect(Object.isFrozen(definition)).toBe(true);
    }

    expect(() => {
      (production.definition.ssh as { host?: string }).host = '198.51.100.1';
    }).toThrow(TypeError);
    expect(() => {
      (api.definition.env as Record<string, string>).A = '2';
    }).toThrow(TypeError);
    expect(() => {
      (api.definition.connect as unknown[]).push(db);
    }).toThrow(TypeError);
    expect(() => {
      (live.definition.servers as unknown[]).push(server('other'));
    }).toThrow(TypeError);
  });
});

describe('server builders', () => {
  it('defaults the ssh user to deploy', () => {
    expect(server('production').ssh('203.0.113.10').definition.ssh).toEqual({
      host: '203.0.113.10',
      user: 'deploy',
    });
  });

  it('sets a private address immutably while keeping ssh settings', () => {
    const base = server('db').ssh('203.0.113.5');
    const withPrivate = base.privateAddress('10.0.0.5');

    expect(withPrivate).not.toBe(base);
    expect(withPrivate.definition.ssh).toEqual({
      host: '203.0.113.5',
      user: 'deploy',
      privateAddress: '10.0.0.5',
    });
    expect(base.definition.ssh.privateAddress).toBeUndefined();
  });

  it('accepts an explicit ssh user', () => {
    expect(server('production').ssh('203.0.113.10', 'root').definition.ssh).toEqual({
      host: '203.0.113.10',
      user: 'root',
    });
  });

  it('keeps ssh fields when chained in any order', () => {
    const production = server('production')
      .port(2222)
      .identityFile('~/.ssh/id_ed25519')
      .ssh('203.0.113.10');

    expect(production.definition.ssh).toEqual({
      host: '203.0.113.10',
      user: 'deploy',
      port: 2222,
      identityFile: '~/.ssh/id_ed25519',
    });
  });
});

describe('fleet builders', () => {
  it('adds servers and skips duplicate ids', () => {
    const a = server('app-a');
    const b = server('app-b');
    const duplicateA = server('app-a').ssh('203.0.113.99');

    const live = fleet('production').add(a).add(b).add(duplicateA, b);

    expect(live.definition.servers).toEqual([a, b]);
    expect(live.definition.servers[0]).toBe(a);
  });

  it('appends across calls without mutating the original fleet', () => {
    const one = fleet('production').add(server('app-a'));
    const two = one.add(server('app-b'));

    expect(two).not.toBe(one);
    expect(one.definition.servers).toHaveLength(1);
    expect(two.definition.servers.map((item) => item.id)).toEqual([
      'server:app-a',
      'server:app-b',
    ]);
  });

  it('sets the balancer target immutably and clears it with false', () => {
    const a = server('app-a');
    const b = server('app-b');
    const lb = server('lb');
    const base = fleet('production').add(a, b);
    const onFirst = base.balancer();
    const onDedicated = base.balancer(lb);
    const cleared = onDedicated.balancer(false);

    expect(onFirst).not.toBe(base);
    expect(onDedicated).not.toBe(base);
    expect(cleared).not.toBe(onDedicated);
    expect(base.definition.balancer).toBeUndefined();
    expect(onFirst.definition.balancer).toBe(true);
    expect(onDedicated.definition.balancer).toBe(lb);
    expect(onDedicated.definition.servers).toEqual([a, b]);
    expect(cleared.definition.balancer).toBeUndefined();
    expect(onDedicated.definition.balancer).toBe(lb);
  });

  it('keeps the balancer setting across add()', () => {
    const a = server('app-a');
    const added = fleet('production').add(a).balancer().add(server('app-b'));

    expect(added.definition.balancer).toBe(true);
    expect(added.definition.servers.map((item) => item.id)).toEqual([
      'server:app-a',
      'server:app-b',
    ]);
  });

  it('sets provider() immutably and keeps the provider object as it is', () => {
    const { provider } = fakeProvider();
    const base = fleet('web');
    const provided = base.provider(provider);

    expect(provided).not.toBe(base);
    expect(base.definition.provider).toBeUndefined();
    expect(provided.definition.provider).toBe(provider);
    expect(Object.isFrozen(provided.definition)).toBe(true);
    // The provider is the user's own object: ShipNode never freezes it.
    expect(Object.isFrozen(provider)).toBe(false);
  });

  it('takes a hetzner() provider and keeps its explicit options', () => {
    const provided = fleet('web').provider(hetzner({
      type: 'cx22',
      location: 'fsn1',
      sshKeys: ['a', 'b'],
      image: 'debian-12',
      network: 'internal',
      user: 'ops',
      identityFile: '~/.ssh/web',
    }));

    expect(provided.definition.provider?.name).toBe('hetzner');
    expect(provided.definition.provider?.ssh).toEqual({ user: 'ops', identityFile: '~/.ssh/web' });
    expect(provided.definition.provider?.problems()).toEqual([]);
  });

  it('keeps provider() across add(), balancer() and minReplicas()', () => {
    const { provider } = fakeProvider();
    const provided = fleet('web').provider(provider);

    expect(provided.add(server('fixed')).definition.provider).toBe(provider);
    expect(provided.balancer().definition.provider).toBe(provider);
    expect(provided.balancer(false).definition.provider).toBe(provider);
    expect(provided.minReplicas(1).definition.provider).toBe(provider);
    const later = fleet('web')
      .add(server('fixed'))
      .balancer()
      .minReplicas(1)
      .provider(provider);
    expect(later.definition.balancer).toBe(true);
    expect(later.definition.minReplicas).toBe(1);
    expect(later.definition.servers).toHaveLength(1);
    expect(later.definition.provider).toBe(provider);
  });

  it('sets minReplicas immutably and keeps it across add() and balancer()', () => {
    const a = server('app-a');
    const b = server('app-b');
    const base = fleet('production').add(a);
    const guarded = base.minReplicas(2);
    const added = guarded.add(b);
    const onFirst = guarded.balancer();
    const cleared = guarded.balancer(false);
    const dedicated = guarded.balancer(server('lb'));

    expect(guarded).not.toBe(base);
    expect(base.definition.minReplicas).toBeUndefined();
    expect(guarded.definition.minReplicas).toBe(2);
    expect(added.definition.minReplicas).toBe(2);
    expect(onFirst.definition.minReplicas).toBe(2);
    expect(cleared.definition.minReplicas).toBe(2);
    expect(dedicated.definition.minReplicas).toBe(2);
    expect(onFirst.definition.balancer).toBe(true);
    expect(cleared.definition.balancer).toBeUndefined();
    expect(added.definition.balancer).toBeUndefined();
  });
});

describe('app placement and edges', () => {
  it('connects apps and accessories, appending and deduplicating by id', () => {
    const db = postgres('database');
    const api = backend('api');
    const web = frontend('web');

    const first = web.connect(db, api).connect(api);
    const second = first.connect(postgres('database'), backend('admin'));

    expect(first.definition.connect).toEqual([db, api]);
    expect(second.definition.connect).toEqual([db, api, backend('admin')]);
    expect(second.definition.connect[0]).toBe(db);
    expect(second.definition.connect[1]).toBe(api);
    expect(first.definition.connect).toHaveLength(2);
  });

  it('places apps on a server or a fleet', () => {
    const production = server('production');
    const live = fleet('production').add(production);

    expect(backend('api').on(production).definition.on).toBe(production);
    expect(frontend('web').on(live).definition.on).toBe(live);
    expect(worker('jobs').on(production).definition.on).toBe(production);
  });

  it('sets replicas immutably on every app kind', () => {
    const base = backend('api');
    const replica = base.replicas(2);

    expect(replica).not.toBe(base);
    expect(replica.definition.replicas).toBe(2);
    expect(base.definition.replicas).toBeUndefined();
    expect(frontend('web').replicas(2).definition.replicas).toBe(2);
    expect(frontend('web').definition.replicas).toBeUndefined();
    expect(worker('jobs').replicas(2).definition.replicas).toBe(2);
    expect(worker('jobs').definition.replicas).toBeUndefined();
  });

  it('merges env over previous values and freezes the result', () => {
    const base = backend('api').env({ A: '1', B: '2' });
    const merged = base.env({ B: '3', C: '4' });

    expect(merged.definition.env).toEqual({ A: '1', B: '3', C: '4' });
    expect(base.definition.env).toEqual({ A: '1', B: '2' });
    expect(Object.isFrozen(merged.definition.env)).toBe(true);
  });

  it('supports backend health check and zero downtime settings', () => {
    const api = backend('api').healthCheck('/health').zeroDowntime();
    const sync = backend('sync').zeroDowntime(false);

    expect(api.definition.healthCheck).toBe('/health');
    expect(api.definition.zeroDowntime).toBe(true);
    expect(sync.definition.zeroDowntime).toBe(false);
  });

  it('supports zeroDowntime with an alternate port immutably', () => {
    const base = backend('api');
    const withAlt = base.zeroDowntime(3100);
    const disabled = withAlt.zeroDowntime(false);
    const plain = withAlt.zeroDowntime(true);

    expect(withAlt).not.toBe(base);
    expect(withAlt.definition.zeroDowntime).toBe(true);
    expect(withAlt.definition.altPort).toBe(3100);
    expect(base.definition.altPort).toBeUndefined();
    expect(disabled.definition.zeroDowntime).toBe(false);
    expect(disabled.definition.altPort).toBeUndefined();
    expect(plain.definition.zeroDowntime).toBe(true);
    expect(plain.definition.altPort).toBeUndefined();
    expect(withAlt.definition.altPort).toBe(3100);
  });
});

describe('accessory builders', () => {
  it('defaults postgres and redis names', () => {
    expect(postgres().name).toBe('database');
    expect(redis().name).toBe('cache');
  });

  it('defaults postgres and redis versions', () => {
    const postgresDefault = postgres('database');
    const redisDefault = redis('cache');
    const postgresVersioned = postgresDefault.version('16');
    const redisVersioned = redisDefault.version('6');

    expect(postgresDefault.definition.version).toBe('17');
    expect(redisDefault.definition.version).toBe('7');
    expect(postgresVersioned.definition.version).toBe('16');
    expect(redisVersioned.definition.version).toBe('6');
    expect(postgresDefault.definition.version).toBe('17');
    expect(redisDefault.definition.version).toBe('7');
  });

  it('sets postgres placement and password immutably', () => {
    const production = server('production');
    const generated = postgres('database');
    const db = generated
      .on(production)
      .version('16')
      .password('secret');
    const cleared = db.password(undefined);

    expect(generated.definition.passwordDeclared).toBeUndefined();
    expect(db.definition.on).toBe(production);
    expect(db.definition.version).toBe('16');
    expect(db.definition.password).toBe('secret');
    expect(db.definition.passwordDeclared).toBe(true);
    expect(cleared.definition.password).toBeUndefined();
    expect(cleared.definition.passwordDeclared).toBe(true);
    expect(cleared.definition.on).toBe(production);
    expect(db.definition.password).toBe('secret');
  });

  it('sets database and databasePerApp immutably, each clearing the other', () => {
    const base = postgres('database');
    const named = base.database('shop');
    const perApp = named.databasePerApp();
    const namedAgain = perApp.database('shop_2');

    expect(named).not.toBe(base);
    expect(base.definition.database).toBeUndefined();
    expect(named.definition.database).toBe('shop');
    expect(named.definition.databasePerApp).toBeUndefined();
    expect(perApp).not.toBe(named);
    expect(perApp.definition.databasePerApp).toBe(true);
    expect(perApp.definition.database).toBeUndefined();
    expect(named.definition.database).toBe('shop');
    expect(namedAgain.definition.database).toBe('shop_2');
    expect(namedAgain.definition.databasePerApp).toBeUndefined();
  });

  it('places redis on a server immutably', () => {
    const production = server('production');
    const cache = redis('cache').on(production);

    expect(cache.definition.on).toBe(production);
    expect(redis('cache').definition.on).toBeUndefined();
  });

  it('builds a custom accessory immutably and merges env across calls', () => {
    const production = server('production');
    const base = accessory('mysql');
    const placed = base.image('mysql:8').port(3306).on(production);
    const configured = placed
      .env({ MYSQL_ROOT_PASSWORD: 'secret' })
      .env({ MYSQL_DATABASE: 'app' })
      .volumes(['mysql-data:/var/lib/mysql'])
      .command('--default-authentication-plugin=mysql_native_password')
      .healthCheck('mysqladmin ping');

    expect(base).not.toBe(placed);
    expect(placed).not.toBe(configured);
    expect(placed.definition.service).toBe('custom');
    expect(base.definition.image).toBeUndefined();
    expect(base.definition.port).toBeUndefined();
    expect(base.definition.env).toBeUndefined();
    expect(placed.definition.image).toBe('mysql:8');
    expect(placed.definition.port).toBe(3306);
    expect(placed.definition.on).toBe(production);
    expect(configured.definition.env).toEqual({
      MYSQL_ROOT_PASSWORD: 'secret',
      MYSQL_DATABASE: 'app',
    });
    expect(configured.definition.directories).toEqual(['mysql-data:/var/lib/mysql']);
    expect(configured.definition.command).toBe(
      '--default-authentication-plugin=mysql_native_password',
    );
    expect(configured.definition.healthCheck).toBe('mysqladmin ping');
    expect(Object.isFrozen(configured.definition.env)).toBe(true);
    expect(Object.isFrozen(configured.definition.directories)).toBe(true);
  });

  it('copies custom command and volume arrays', () => {
    const mounts = ['data:/data'];
    const cmd = ['--port=3306', '--bind-address=0.0.0.0'];
    const custom = accessory('mysql').volumes(mounts).command(cmd);
    mounts.push('mutated:/mutated');
    cmd.push('--mutated');

    expect(custom.definition.directories).toEqual(['data:/data']);
    expect(custom.definition.command).toEqual(['--port=3306', '--bind-address=0.0.0.0']);
  });
});

describe('runtime, prebuilt, Cloudflare and backup builders', () => {
  it('adds Cloudflare SSH access immutably and keeps an existing proxy command', () => {
    const base = server('production').ssh('203.0.113.10');
    const proxied = base.cloudflareAccess();
    const custom = base.cloudflareAccess('cloudflared access ssh --hostname %h');
    const customToDefault = custom.cloudflareAccess();

    expect(proxied).not.toBe(base);
    expect(proxied.definition.ssh.proxyMode).toBe('cloudflare');
    expect(proxied.definition.ssh.proxyCommand).toBeUndefined();
    expect(base.definition.ssh.proxyMode).toBeUndefined();
    expect(custom.definition.ssh.proxyCommand).toBe('cloudflared access ssh --hostname %h');
    expect(customToDefault.definition.ssh.proxyCommand).toBe('cloudflared access ssh --hostname %h');
  });

  it('sets prebuilt paths on a backend with the default runtime paths', () => {
    const base = backend('api');
    const defaults = base.prebuilt();
    const custom = base.prebuilt(['.output']);

    expect(defaults).not.toBe(base);
    expect(defaults.definition.prebuilt).toEqual({ paths: ['.output', 'package.json'] });
    expect(custom.definition.prebuilt).toEqual({ paths: ['.output'] });
    expect(base.definition.prebuilt).toBeUndefined();
    expect(Object.isFrozen(custom.definition.prebuilt?.paths)).toBe(true);
  });

  it('replaces watt and orange on a backend and freezes their settings', () => {
    const watt = backend('api').watt({ main: 'dist/server.js', maxHeapUsed: '512M' });
    const orange = watt.orange({ build: 'npm run build' });
    const back = orange.watt({ main: 'dist/index.js' });

    expect(watt.definition.runtime).toBe('watt');
    expect(watt.definition.watt).toEqual({ main: 'dist/server.js', maxHeapUsed: '512M' });
    expect(watt.definition.orange).toBeUndefined();
    expect(orange.definition.runtime).toBe('orange');
    expect(orange.definition.orange).toEqual({ build: 'npm run build' });
    expect(orange.definition.watt).toBeUndefined();
    expect(back.definition.runtime).toBe('watt');
    expect(back.definition.orange).toBeUndefined();
    expect(Object.isFrozen(orange.definition.orange)).toBe(true);
    expect(Object.isFrozen(watt.definition.watt)).toBe(true);
  });

  it('attaches backup settings to postgres only', () => {
    const base = postgres('database');
    const custom = base.backup({ s3Bucket: 'backups', schedule: 'daily' });
    const redisResource = redis('cache');

    expect(custom).not.toBe(base);
    expect(custom.definition.backup).toEqual({ s3Bucket: 'backups', schedule: 'daily' });
    expect(base.definition.backup).toBeUndefined();
    expect(Object.isFrozen(custom.definition.backup)).toBe(true);
    expect('backup' in redisResource).toBe(false);
  });
});

describe('deployment setting builders', () => {
  it('adds env, shared paths, releases and fleet hooks immutably on every app kind', () => {
    const before = (): void => undefined;
    const after = (): void => undefined;
    const base = backend('api');
    const web = frontend('web');
    const jobs = worker('jobs');

    for (const original of [base, web, jobs]) {
      const steps = [
        original.envFile('.env.production'),
        original.sharedDirs(['storage']),
        original.sharedFiles(['.env']),
        original.keepReleases(10),
        original.beforeFleet(before),
        original.afterFleet(after),
        original.caddy({ append: 'encode gzip' }),
        original.plainHttp(),
      ];
      for (const step of steps) {
        expect(step).not.toBe(original);
      }
      expect(original.definition.envFile).toBeUndefined();
      expect(original.definition.sharedDirs).toBeUndefined();
      expect(original.definition.sharedFiles).toBeUndefined();
      expect(original.definition.keepReleases).toBeUndefined();
      expect(original.definition.beforeFleet).toBeUndefined();
      expect(original.definition.afterFleet).toBeUndefined();
      expect(original.definition.caddy).toBeUndefined();
    }

    const dirs = ['storage'];
    const files = ['.env'];
    const configured = base
      .envFile('.env.production')
      .sharedDirs(dirs)
      .sharedFiles(files)
      .keepReleases(10)
      .beforeFleet(before)
      .afterFleet(after);
    dirs.push('mutated');
    files.push('.env.local');
    expect(configured.definition.envFile).toBe('.env.production');
    expect(configured.definition.sharedDirs).toEqual(['storage']);
    expect(configured.definition.sharedFiles).toEqual(['.env']);
    expect(configured.definition.keepReleases).toBe(10);
    expect(configured.definition.beforeFleet).toBe(before);
    expect(configured.definition.afterFleet).toBe(after);
    expect(configured.definition.caddy).toBeUndefined();
  });

  it('merges caddy options and enables plain HTTP immutably', () => {
    const base = backend('api');
    const appended = base.caddy({ append: 'encode gzip' });
    const merged = appended.caddy({ http: true });
    const plain = appended.plainHttp();

    expect(appended).not.toBe(base);
    expect(merged).not.toBe(appended);
    expect(base.definition.caddy).toBeUndefined();
    expect(appended.definition.caddy).toEqual({ append: 'encode gzip' });
    expect(merged.definition.caddy).toEqual({ append: 'encode gzip', http: true });
    expect(plain.definition.caddy).toEqual({ append: 'encode gzip', http: true });
    expect(frontend('web').plainHttp().definition.caddy).toEqual({ http: true });
  });

  it('sets health checks with options or disabled immutably', () => {
    const base = backend('api');
    const simple = base.healthCheck('/health');
    const tuned = base.healthCheck('/up', { timeout: 60, retries: 5 });
    const disabled = base.healthCheck(false);

    expect(simple).not.toBe(base);
    expect(tuned).not.toBe(base);
    expect(disabled).not.toBe(base);
    expect(base.definition.healthCheck).toBeUndefined();
    expect(simple.definition.healthCheck).toBe('/health');
    expect(tuned.definition.healthCheck).toEqual({ path: '/up', timeout: 60, retries: 5 });
    expect(disabled.definition.healthCheck).toBe(false);
  });

  it('sets backend blue-green retention, max memory and extra processes immutably', () => {
    const base = backend('api');
    const retained = base.blueGreenRetention('none');
    const memory = base.maxMemory('512M');
    const env = { QUEUE: 'mail' };
    const withQueue = base.process({
      name: 'queue',
      command: 'node queue.js',
      instances: 2,
      maxMemory: '256M',
      env,
      placement: 'primary',
    });
    const withCron = withQueue.process({ name: 'cron', command: 'node cron.js' });
    const replaced = withCron.process({ name: 'queue', command: 'node queue-v2.js' });

    expect(retained).not.toBe(base);
    expect(memory).not.toBe(base);
    expect(withQueue).not.toBe(base);
    expect(base.definition.blueGreenRetention).toBeUndefined();
    expect(base.definition.maxMemory).toBeUndefined();
    expect(base.definition.processes).toBeUndefined();
    expect(retained.definition.blueGreenRetention).toBe('none');
    expect(memory.definition.maxMemory).toBe('512M');
    expect(withQueue.definition.processes).toEqual([
      {
        name: 'queue',
        command: 'node queue.js',
        instances: 2,
        maxMemory: '256M',
        env: { QUEUE: 'mail' },
        placement: 'primary',
      },
    ]);
    env.QUEUE = 'mutated';
    expect(withQueue.definition.processes?.[0]?.env).toEqual({ QUEUE: 'mail' });
    expect(withCron.definition.processes).toHaveLength(2);
    expect(replaced.definition.processes).toEqual([
      { name: 'queue', command: 'node queue-v2.js' },
      { name: 'cron', command: 'node cron.js' },
    ]);
    expect(withQueue.definition.processes).toHaveLength(1);
  });

  it('sets worker max memory and placement immutably', () => {
    const base = worker('jobs');
    const memory = base.maxMemory('256M');
    const primary = memory.placement('primary');

    expect(memory).not.toBe(base);
    expect(primary).not.toBe(memory);
    expect(base.definition.maxMemory).toBeUndefined();
    expect(base.definition.placement).toBeUndefined();
    expect(primary.definition.maxMemory).toBe('256M');
    expect(primary.definition.placement).toBe('primary');
  });
});

describe('isResource', () => {
  it('recognises every resource kind', () => {
    expect(isResource(server('production'))).toBe(true);
    expect(isResource(fleet('production'))).toBe(true);
    expect(isResource(backend('api'))).toBe(true);
    expect(isResource(frontend('web'))).toBe(true);
    expect(isResource(worker('jobs'))).toBe(true);
    expect(isResource(postgres('database'))).toBe(true);
    expect(isResource(redis('cache'))).toBe(true);
    expect(isResource(accessory('mysql'))).toBe(true);
  });

  it('rejects non-resource values', () => {
    expect(isResource(null)).toBe(false);
    expect(isResource(undefined)).toBe(false);
    expect(isResource('server:production')).toBe(false);
    expect(isResource({ kind: 'server', name: 'production', id: 'server:production' })).toBe(false);
    expect(isResource([])).toBe(false);
  });
});

describe('autoscale', () => {
  it('stores a copy of the limits immutably on every app kind', () => {
    const limits = { min: 2, max: 6, load: 70 };
    const base = backend('api');
    const scaled = base.autoscale(limits);
    expect(scaled).not.toBe(base);
    expect(scaled.definition.autoscale).toEqual(limits);
    expect(scaled.definition.autoscale).not.toBe(limits);
    expect(base.definition.autoscale).toBeUndefined();
    expect(frontend('web').autoscale(limits).definition.autoscale).toEqual(limits);
    expect(frontend('web').definition.autoscale).toBeUndefined();
    expect(worker('jobs').autoscale(limits).definition.autoscale).toEqual(limits);
  });
});
