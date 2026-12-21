import { describe, expect, it } from 'vitest';
import { emptyDiscovery, type Discovery } from '../../src/domain/prune/discover.js';
import { planPrune } from '../../src/domain/prune/plan.js';
import type { ShipnodeApp, ShipnodeConfig } from '../../src/shared/types.js';

function makeApp(overrides: Partial<ShipnodeApp> & { name: string }): ShipnodeApp {
  return {
    appType: 'backend',
    healthCheck: { enabled: true, path: '/health', timeout: 30, retries: 3, startupDelay: 3, strict: true },
    envFile: '.env',
    keepReleases: 5,
    zeroDowntime: true,
    blueGreenRetention: 'warm',
    ...overrides,
  };
}

function makeConfig(overrides: Partial<ShipnodeConfig> = {}): ShipnodeConfig {
  return {
    ssh: { host: '10.0.0.1', user: 'deploy', port: 22 },
    servers: {
      web: { host: '10.0.0.1', user: 'deploy', port: 22 },
      web2: { host: '10.0.0.2', user: 'deploy', port: 22 },
    },
    remotePath: '/var/www/shop',
    nodeVersion: '22',
    project: 'shop',
    apps: [],
    accessories: {},
    ...overrides,
  };
}

function found(overrides: Partial<Discovery> = {}): Discovery {
  return { ...emptyDiscovery(), ...overrides };
}

describe('planPrune apps', () => {
  it('keeps an app the config still places on this server', () => {
    const config = makeConfig({ apps: [makeApp({ name: 'api', on: 'web' })] });
    const plan = planPrune({
      config,
      serverName: 'web',
      project: 'shop',
      found: found({ apps: [{ name: 'api', project: 'shop', systemdReferenced: false }] }),
      includeUnmarked: false,
    });
    expect(plan).toEqual({ remove: [], unmarked: [], skipped: [] });
  });

  it('treats an app the config places on another server as a candidate here', () => {
    const config = makeConfig({ apps: [makeApp({ name: 'api', on: 'web2' })] });
    const plan = planPrune({
      config,
      serverName: 'web',
      project: 'shop',
      found: found({ apps: [{ name: 'api', project: 'shop', systemdReferenced: false }] }),
      includeUnmarked: false,
    });
    expect(plan.remove).toEqual([{
      kind: 'app',
      name: 'api',
      ownership: 'mine',
      path: '/var/www/shop/api',
      processes: [],
    }]);
  });

  it('removes mine, hides other everywhere, and lists unmarked separately', () => {
    const config = makeConfig();
    const discovery = found({
      apps: [
        { name: 'mine', project: 'shop', systemdReferenced: false },
        { name: 'theirs', project: 'other-project', systemdReferenced: false },
        { name: 'old', systemdReferenced: false },
      ],
    });
    const named = planPrune({
      config,
      serverName: 'web',
      project: 'shop',
      found: discovery,
      includeUnmarked: false,
    });
    expect(named.remove.map((item) => item.name)).toEqual(['mine']);
    expect(named.unmarked.map((item) => item.name)).toEqual(['old']);
    expect(named.skipped).toEqual([]);
    expect(JSON.stringify(named)).not.toContain('theirs');

    const include = planPrune({
      config,
      serverName: 'web',
      project: 'shop',
      found: discovery,
      includeUnmarked: true,
    });
    expect(include.remove.map((item) => item.name)).toEqual(['mine', 'old']);
    expect(include.unmarked).toEqual([]);
    expect(JSON.stringify(include)).not.toContain('theirs');
  });

  it('hides every marked item when the workspace has no project', () => {
    const config = makeConfig({ project: undefined });
    const plan = planPrune({
      config,
      serverName: 'web',
      project: undefined,
      found: found({
        apps: [{ name: 'api', project: 'shop', systemdReferenced: false }],
        accessories: [{ name: 'redis', project: 'shop' }],
      }),
      includeUnmarked: true,
    });
    expect(plan).toEqual({ remove: [], unmarked: [], skipped: [] });
  });

  it('skips an app a systemd unit still points at', () => {
    const config = makeConfig();
    const plan = planPrune({
      config,
      serverName: 'web',
      project: 'shop',
      found: found({ apps: [{ name: 'api', project: 'shop', systemdReferenced: true }] }),
      includeUnmarked: false,
    });
    expect(plan.remove).toEqual([]);
    expect(plan.skipped).toEqual([
      { kind: 'app', name: 'api', reason: 'a systemd unit still points at it' },
    ]);
  });

  it('matches PM2 processes by cwd without matching api-admin to api', () => {
    const config = makeConfig({ apps: [makeApp({ name: 'api-admin', on: 'web' })] });
    const plan = planPrune({
      config,
      serverName: 'web',
      project: 'shop',
      found: found({
        apps: [{ name: 'api', project: 'shop', systemdReferenced: false }],
        pm2: [
          { name: 'api-web', pmCwd: '/var/www/shop/api' },
          { name: 'api-worker', pmCwd: '/var/www/shop/api/current' },
          { name: 'admin', pmCwd: '/var/www/shop/api-admin/current' },
        ],
      }),
      includeUnmarked: false,
    });
    expect(plan.remove).toEqual([{
      kind: 'app',
      name: 'api',
      ownership: 'mine',
      path: '/var/www/shop/api',
      processes: ['api-web', 'api-worker'],
    }]);
  });

  it('skips unsafe app names and every app when remotePath is /', () => {
    const unsafeName = planPrune({
      config: makeConfig(),
      serverName: 'web',
      project: 'shop',
      found: found({ apps: [{ name: '../evil', project: 'shop', systemdReferenced: false }] }),
      includeUnmarked: false,
    });
    expect(unsafeName.remove).toEqual([]);
    expect(unsafeName.skipped).toEqual([{ kind: 'app', name: '../evil', reason: 'unsafe name' }]);

    const rootPath = planPrune({
      config: makeConfig({ remotePath: '/' }),
      serverName: 'web',
      project: 'shop',
      found: found({ apps: [{ name: 'api', project: 'shop', systemdReferenced: false }] }),
      includeUnmarked: false,
    });
    expect(rootPath.remove).toEqual([]);
    expect(rootPath.skipped).toEqual([{ kind: 'app', name: 'api', reason: 'unsafe remotePath' }]);
  });
});

describe('planPrune balancers and accessories', () => {
  it('keeps a balancer still configured here and removes one from elsewhere', () => {
    const here = planPrune({
      config: makeConfig({
        apps: [makeApp({ name: 'api', on: 'web', balancer: { on: 'web' } })],
      }),
      serverName: 'web',
      project: 'shop',
      found: found({ balancers: [{ appName: 'api', fileName: 'api-balancer.caddy', project: 'shop' }] }),
      includeUnmarked: false,
    });
    expect(here.remove).toEqual([]);

    const elsewhere = planPrune({
      config: makeConfig({
        apps: [makeApp({ name: 'api', on: 'web2', balancer: { on: 'web2' } })],
      }),
      serverName: 'web',
      project: 'shop',
      found: found({ balancers: [{ appName: 'api', fileName: 'api-balancer.caddy', project: 'shop' }] }),
      includeUnmarked: false,
    });
    expect(elsewhere.remove).toEqual([{
      kind: 'balancer',
      name: 'api-balancer.caddy',
      ownership: 'mine',
      appName: 'api',
      fileName: 'api-balancer.caddy',
    }]);
  });

  it('keeps configured accessories and never lists the engine container', () => {
    const config = makeConfig({
      accessories: {
        redis: { image: 'redis:7', on: 'web' },
        postgres: { image: 'postgres:16', on: 'web2' },
      },
    });
    const plan = planPrune({
      config,
      serverName: 'web',
      project: 'shop',
      found: found({
        accessories: [
          { name: 'redis', project: 'shop' },
          { name: 'postgres', project: 'shop' },
          { name: 'rivet', project: 'shop' },
        ],
      }),
      includeUnmarked: true,
    });
    expect(plan.remove.map((item) => item.name)).toEqual(['postgres']);
    expect(plan.remove[0]).toEqual({
      kind: 'accessory',
      name: 'postgres',
      ownership: 'mine',
      containerName: 'shipnode-postgres',
    });
    expect(JSON.stringify(plan)).not.toContain('rivet');
  });

  it('skips unsafe accessory names', () => {
    const plan = planPrune({
      config: makeConfig(),
      serverName: 'web',
      project: 'shop',
      found: found({ accessories: [{ name: 'bad name', project: 'shop' }] }),
      includeUnmarked: false,
    });
    expect(plan.remove).toEqual([]);
    expect(plan.skipped).toEqual([{ kind: 'accessory', name: 'bad name', reason: 'unsafe name' }]);
  });
});
