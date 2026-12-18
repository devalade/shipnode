import { describe, expect, it } from 'vitest';
import {
  backend,
  fleet,
  frontend,
  isResource,
  postgres,
  redis,
  server,
  worker,
} from '../../src/compose/resources.js';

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
});

describe('accessory builders', () => {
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
    const db = postgres('database')
      .on(production)
      .version('16')
      .password('secret');
    const cleared = db.password(undefined);

    expect(db.definition.on).toBe(production);
    expect(db.definition.version).toBe('16');
    expect(db.definition.password).toBe('secret');
    expect(cleared.definition.password).toBeUndefined();
    expect(cleared.definition.on).toBe(production);
    expect(db.definition.password).toBe('secret');
  });

  it('places redis on a server immutably', () => {
    const production = server('production');
    const cache = redis('cache').on(production);

    expect(cache.definition.on).toBe(production);
    expect(redis('cache').definition.on).toBeUndefined();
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

describe('isResource', () => {
  it('recognises every resource kind', () => {
    expect(isResource(server('production'))).toBe(true);
    expect(isResource(fleet('production'))).toBe(true);
    expect(isResource(backend('api'))).toBe(true);
    expect(isResource(frontend('web'))).toBe(true);
    expect(isResource(worker('jobs'))).toBe(true);
    expect(isResource(postgres('database'))).toBe(true);
    expect(isResource(redis('cache'))).toBe(true);
  });

  it('rejects non-resource values', () => {
    expect(isResource(null)).toBe(false);
    expect(isResource(undefined)).toBe(false);
    expect(isResource('server:production')).toBe(false);
    expect(isResource({ kind: 'server', name: 'production', id: 'server:production' })).toBe(false);
    expect(isResource([])).toBe(false);
  });
});
