import { describe, expect, it } from 'vitest';
import { composition } from '../../src/compose/compile.js';
import { inspectComposition, inspectConfig } from '../../src/compose/inspect.js';
import { backend, fleet, frontend, postgres, server, worker } from '../../src/compose/resources.js';
import type { ShipnodeConfig } from '../../src/shared/types.js';

describe('inspectComposition', () => {
  it('reports resources, placement, connect edges and dependency order for a monorepo', () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('database').on(production).password('secret');
    const api = backend('api')
      .source('apps/api')
      .on(production)
      .port(3000)
      .connect(db);
    const dashboard = frontend('dashboard')
      .source('apps/dashboard')
      .on(production)
      .connect(api);
    const jobs = worker('jobs')
      .source('apps/jobs')
      .on(production)
      .connect(db);

    const view = inspectComposition(
      composition([dashboard, api, jobs, db, production]),
    );

    expect(view.ok).toBe(true);
    if (!view.ok) {
      return;
    }

    expect(view.resources.map((resource) => resource.id).sort()).toEqual([
      'accessory:database',
      'app:api',
      'app:dashboard',
      'app:jobs',
      'server:production',
    ]);
    expect(view.resources.find((resource) => resource.id === 'server:production')?.placement).toEqual([
      'production',
    ]);
    expect(view.resources.find((resource) => resource.id === 'accessory:database')?.placement).toEqual([
      'production',
    ]);
    expect(view.resources.find((resource) => resource.id === 'app:api')).toMatchObject({
      appKind: 'backend',
      placement: ['production'],
    });
    expect(view.resources.find((resource) => resource.id === 'app:jobs')).toMatchObject({
      appKind: 'worker',
      placement: ['production'],
    });
    expect(view.edges).toContainEqual({
      from: 'app:api',
      to: 'accessory:database',
      kind: 'connect',
    });
    expect(view.edges).toContainEqual({
      from: 'app:dashboard',
      to: 'app:api',
      kind: 'connect',
    });
    expect(view.edges).toContainEqual({
      from: 'app:jobs',
      to: 'accessory:database',
      kind: 'connect',
    });
    expect(view.order.indexOf('server:production')).toBeLessThan(view.order.indexOf('app:api'));
    expect(view.order.indexOf('accessory:database')).toBeLessThan(view.order.indexOf('app:api'));
    expect(view.order.indexOf('app:api')).toBeLessThan(view.order.indexOf('app:dashboard'));
    expect(view.order.indexOf('accessory:database')).toBeLessThan(view.order.indexOf('app:jobs'));
  });

  it('returns issues when the composition is invalid', () => {
    const production = server('production').ssh('203.0.113.10');
    const db = postgres('database').on(production).password(undefined);
    const api = backend('api').on(production).port(3000).connect(db);

    const view = inspectComposition(composition([api, db, production]));

    expect(view.ok).toBe(false);
    if (view.ok) {
      return;
    }
    expect(view.issues).toContainEqual({
      resource: 'accessory:database',
      message: 'needs a password',
      hint: 'call .password(process.env.DB_PASSWORD)',
    });
  });

  it('returns the full list of graph and compile issues', () => {
    const a = server('a').ssh('10.0.0.1');
    const b = server('b');
    const db = postgres('database').on(a).password(undefined);
    const x = backend('x').on(a).connect(db);
    const y = backend('y').connect(x);
    const x2 = backend('x').on(a).port(4000);
    const web = frontend('web').on(fleet('edge')).domain('https://bad.com');

    const view = inspectComposition(composition([[x, y, x2], web, b]));

    expect(view.ok).toBe(false);
    if (view.ok) {
      return;
    }
    expect(view.issues.map((issue) => issue.resource)).toEqual([
      'app:x',
      'server:b',
      'fleet:edge',
      'app:y',
      'accessory:database',
    ]);
  });
});

describe('inspectConfig', () => {
  it('reports servers, accessories, apps, edges and order for a 3.x config', () => {
    const config: ShipnodeConfig = {
      ssh: { host: '1.1.1.1', user: 'deploy', port: 22 },
      servers: {
        production: { host: '1.1.1.1', user: 'deploy', port: 22 },
        staging: { host: '1.2.3.4', user: 'deploy', port: 22 },
      },
      remotePath: '/var/www/app',
      nodeVersion: 'lts',
      accessories: {
        database: { image: 'postgres:17', on: 'production' },
      },
      apps: [
        {
          name: 'api',
          appType: 'backend',
          on: ['production', 'staging'],
          dependsOn: ['database'],
          healthCheck: { enabled: true, path: '/health', timeout: 30, retries: 3, startupDelay: 3 },
          envFile: '.env',
          keepReleases: 5,
          zeroDowntime: false,
          blueGreenRetention: 'warm',
        },
        {
          name: 'web',
          appType: 'frontend',
          on: 'production',
          healthCheck: { enabled: true, path: '/health', timeout: 30, retries: 3, startupDelay: 3 },
          envFile: '.env',
          keepReleases: 5,
          zeroDowntime: false,
          blueGreenRetention: 'warm',
        },
      ],
    };

    const view = inspectConfig(config);

    expect(view.ok).toBe(true);
    if (!view.ok) {
      return;
    }

    expect(view.resources).toEqual([
      { id: 'server:production', kind: 'server', name: 'production', placement: ['production'] },
      { id: 'server:staging', kind: 'server', name: 'staging', placement: ['staging'] },
      {
        id: 'accessory:database',
        kind: 'accessory',
        name: 'database',
        service: 'postgres',
        placement: ['production'],
      },
      {
        id: 'app:api',
        kind: 'app',
        name: 'api',
        appKind: 'backend',
        placement: ['production', 'staging'],
      },
      {
        id: 'app:web',
        kind: 'app',
        name: 'web',
        appKind: 'frontend',
        placement: ['production'],
      },
    ]);
    expect(view.order).toEqual([
      'server:production',
      'server:staging',
      'accessory:database',
      'app:api',
      'app:web',
    ]);
    expect(view.edges).toEqual([
      { from: 'accessory:database', to: 'server:production', kind: 'on' },
      { from: 'app:api', to: 'accessory:database', kind: 'connect' },
      { from: 'app:api', to: 'server:production', kind: 'on' },
      { from: 'app:api', to: 'server:staging', kind: 'on' },
      { from: 'app:web', to: 'server:production', kind: 'on' },
    ]);
  });
});
