import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdPlan } from '../../src/cli/commands/plan.js';
import { cmdDeploy, renderDeployPlan } from '../../src/cli/commands/deploy.js';
import { composition, runCompose } from '../../src/compose/compile.js';
import { backend, postgres, server } from '../../src/compose/resources.js';
import { buildDeployPlan } from '../../src/domain/plan.js';
import type { ShipnodeConfig } from '../../src/shared/types.js';

function baseConfig(overrides: Partial<ShipnodeConfig> = {}): ShipnodeConfig {
  return {
    ssh: { host: '1.1.1.1', user: 'deploy', port: 22 },
    servers: {
      web: { host: '1.1.1.1', user: 'deploy', port: 22 },
      data: { host: '2.2.2.2', user: 'deploy', port: 2200 },
    },
    remotePath: '/var/www/app',
    nodeVersion: '22',
    apps: [
      {
        name: 'api',
        appType: 'backend',
        on: 'web',
        appRoot: 'apps/api',
        domain: 'api.example.com',
        pm2: {
          apps: [
            { name: 'api', port: 3000 },
            { name: 'worker', placement: 'primary' },
          ],
        },
        healthCheck: { enabled: true, path: '/health', timeout: 30, retries: 3, startupDelay: 3, strict: true },
        envFile: '.env',
        keepReleases: 5,
        zeroDowntime: true,
        blueGreenRetention: 'warm',
        dependsOn: ['postgres'],
      },
    ],
    accessories: {
      postgres: {
        image: 'postgres:17',
        on: 'data',
        port: '5432:5432',
        directories: ['pgdata:/var/lib/postgresql/data'],
        networks: ['shipnode-private'],
        command: 'postgres -c shared_buffers=256MB',
        labels: { 'com.shipnode.role': 'database' },
        restart: 'always',
        resources: { memory: '512m', cpus: '0.5' },
        stopTimeout: 20,
        healthCheck: { command: 'pg_isready -U postgres' },
      },
    },
    registry: {
      server: 'ghcr.io',
      username: 'acme',
      passwordEnv: 'REGISTRY_TOKEN',
    },
    ...overrides,
  };
}

async function captureStdout(run: () => Promise<void>): Promise<{ text: string; exitCode: number | string | undefined }> {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  });
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await run();
    return { text: chunks.join(''), exitCode: process.exitCode };
  } finally {
    spy.mockRestore();
    process.exitCode = previousExitCode;
  }
}

const tempDirs: string[] = [];

async function writeConfig(source: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'shipnode-plan-'));
  tempDirs.push(dir);
  await writeFile(join(dir, 'shipnode.config.ts'), source);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('buildDeployPlan', () => {
  it('builds a JSON-safe plan from the workspace, app and accessory config', () => {
    const result = buildDeployPlan(baseConfig(), { skipBuild: false });
    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }

    const plan = result.value;
    expect(plan.workspace).toEqual({
      // Deploy order, not declaration order: the accessory on `data` comes
      // before the app on `web` that depends on it.
      servers: [
        { name: 'data', user: 'deploy', host: '2.2.2.2', port: 2200 },
        { name: 'web', user: 'deploy', host: '1.1.1.1', port: 22 },
      ],
      remotePath: '/var/www/app',
      nodeVersion: '22',
    });

    expect(plan.apps).toHaveLength(1);
    const app = plan.apps[0];
    expect(app).toBeDefined();
    if (app === undefined) {
      return;
    }

    expect(app).toMatchObject({
      name: 'api',
      appType: 'backend',
      runtime: 'pm2',
      servers: ['web'],
      rolling: false,
      appRoot: 'apps/api',
      keepReleases: 5,
      domain: 'api.example.com',
      port: 3000,
      dependsOn: ['postgres'],
      pm2: [
        { name: 'api', port: 3000, primaryOnly: false },
        { name: 'api-worker', primaryOnly: true },
      ],
      build: { skipped: false, where: 'remote' },
    });
    expect(app.steps).toContain('Reload PM2');
    expect(app.steps).toContain('Health check /health');
    expect(app.steps).not.toContain('Roll replica 1 of 2');
    expect(app.hints).toHaveLength(2);
    expect(app.hints[0]).toContain('SHIPNODE_POSTGRES_HOST=2.2.2.2');
    expect(app.hints[1]).toBe(
      'postgres on data listens on 0.0.0.0:5432; deploy limits it to web with DOCKER-USER rules. ' +
      'Give data a .privateAddress() to keep it off the public interface.',
    );
    expect(app.caddy).toContain('api.example.com {');
    expect(app.caddy).toContain('reverse_proxy localhost:3000');

    expect(plan.accessories).toHaveLength(1);
    const accessory = plan.accessories[0];
    expect(accessory).toBeDefined();
    if (accessory === undefined) {
      return;
    }

    expect(accessory).toMatchObject({
      name: 'postgres',
      server: 'data',
      image: 'postgres:17',
      ports: ['5432:5432'],
      volumes: ['pgdata:/var/lib/postgresql/data'],
      networks: ['shipnode-private'],
      healthCheck: 'pg_isready -U postgres',
      command: 'postgres -c shared_buffers=256MB',
      labels: { 'com.shipnode.role': 'database' },
      restart: 'always',
      resources: { memory: '512m', cpus: '0.5' },
      stopTimeout: 20,
      registry: { server: 'ghcr.io', passwordEnv: 'REGISTRY_TOKEN' },
    });
    expect(accessory.steps).toEqual([
      'Login to ghcr.io using $REGISTRY_TOKEN',
      'Inspect/create named Docker volumes',
      'Inspect/create Docker networks',
      'Pull postgres:17',
      'Recreate container shipnode-postgres',
      'Run health check',
    ]);
  });

  it('says deploy restricts a compiled cross-server accessory bound to 0.0.0.0', () => {
    const dbServer = server('db').ssh('203.0.113.5');
    const webOne = server('web-1').ssh('203.0.113.11');
    const db = postgres('postgres').on(dbServer).password('secret');
    const api = backend('api').on(webOne).port(3000).connect(db);
    const config = runCompose(composition([api]));

    const result = buildDeployPlan(config, { skipBuild: true });
    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }
    expect(result.value.apps[0]?.hints).toContain(
      'postgres on db listens on 0.0.0.0:5432; deploy limits it to web-1 with DOCKER-USER rules. ' +
      'Give db a .privateAddress() to keep it off the public interface.',
    );
  });

  it('does not warn about a 0.0.0.0 bind when the accessory server has a private address', () => {
    const config = baseConfig({
      servers: {
        web: { host: '1.1.1.1', user: 'deploy', port: 22 },
        data: { host: '2.2.2.2', privateAddress: '10.0.0.5', user: 'deploy', port: 2200 },
      },
    });

    const result = buildDeployPlan(config, { skipBuild: true });
    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }
    expect(result.value.apps[0]?.hints).toHaveLength(1);
  });

  it('marks fleet rolls, pinned processes and fleet hints', () => {
    const config = baseConfig({
      servers: {
        'web-a': { host: '1.1.1.1', user: 'deploy', port: 22 },
        'web-b': { host: '1.1.1.2', user: 'deploy', port: 22 },
      },
      accessories: {},
      apps: [
        {
          name: 'api',
          appType: 'backend',
          on: ['web-a', 'web-b'],
          domain: 'api.example.com',
          pm2: {
            apps: [
              { name: 'api', port: 3000 },
              { name: 'scheduler', placement: 'primary' },
            ],
          },
          healthCheck: { enabled: false, path: '/health', timeout: 30, retries: 3, startupDelay: 3, strict: false },
          envFile: '.env',
          keepReleases: 3,
          zeroDowntime: true,
          blueGreenRetention: 'warm',
          hooks: { preDeploy: async () => {}, beforeFleet: async () => {}, afterFleet: async () => {} },
        },
      ],
    });

    const result = buildDeployPlan(config, { skipBuild: true });
    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }
    const app = result.value.apps[0];
    expect(app).toBeDefined();
    if (app === undefined) {
      return;
    }

    expect(app.servers).toEqual(['web-a', 'web-b']);
    expect(app.rolling).toBe(true);
    expect(app.appRoot).toBe('(repo root)');
    expect(app.pm2).toEqual([
      { name: 'api', port: 3000, primaryOnly: false, env: [] },
      { name: 'api-scheduler', primaryOnly: true, env: [] },
    ]);
    expect(app.build).toEqual({ skipped: true, where: 'remote' });
    expect(app.steps).toContain('Roll replica 1 of 2');
    expect(app.steps).toContain('Run beforeFleet hook (first replica only)');
    expect(app.steps).toContain('Run afterFleet hook (last replica only)');
    expect(app.steps.indexOf('Run afterFleet hook (last replica only)')).toBeLessThan(
      app.steps.indexOf('Clean old releases'),
    );
    expect(app.hints).toHaveLength(1);
    expect(app.hints[0]).toContain('preDeploy runs once per replica — 2 times for this roll');
    expect(app.caddy).toContain('http://:80, http://api.example.com:80 {');
  });

  it('plans the managed balancer site for a balanced fleet app', () => {
    const config = baseConfig({
      servers: {
        'web-a': { host: '1.1.1.1', privateAddress: '10.0.0.1', user: 'deploy', port: 22 },
        'web-b': { host: '1.1.1.2', privateAddress: '10.0.0.2', user: 'deploy', port: 22 },
      },
      accessories: {},
      apps: [{
        name: 'api',
        appType: 'backend',
        on: ['web-a', 'web-b'],
        domain: 'api.example.com',
        balancer: { on: 'web-a' },
        pm2: { apps: [{ name: 'api', port: 3000 }] },
        healthCheck: { enabled: true, path: '/health', timeout: 30, retries: 3, startupDelay: 3, strict: true },
        envFile: '.env',
        keepReleases: 5,
        zeroDowntime: true,
        blueGreenRetention: 'warm',
      }],
    });

    const result = buildDeployPlan(config, { skipBuild: true });
    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }
    const app = result.value.apps[0];
    expect(app).toBeDefined();
    if (app === undefined) {
      return;
    }
    expect(app.balancerOn).toBe('web-a');
    expect(app.balancerCaddy).toContain('reverse_proxy');
    expect(app.balancerCaddy).toContain(':8480');
    expect(app.steps[app.steps.length - 1]).toBe('Configure the load balancer on web-a');
  });

  it('leaves an unbalanced fleet app without a balancer plan', () => {
    const config = baseConfig({
      servers: {
        'web-a': { host: '1.1.1.1', privateAddress: '10.0.0.1', user: 'deploy', port: 22 },
        'web-b': { host: '1.1.1.2', privateAddress: '10.0.0.2', user: 'deploy', port: 22 },
      },
      accessories: {},
      apps: [{
        name: 'api',
        appType: 'backend',
        on: ['web-a', 'web-b'],
        domain: 'api.example.com',
        pm2: { apps: [{ name: 'api', port: 3000 }] },
        healthCheck: { enabled: true, path: '/health', timeout: 30, retries: 3, startupDelay: 3, strict: true },
        envFile: '.env',
        keepReleases: 5,
        zeroDowntime: true,
        blueGreenRetention: 'warm',
      }],
    });

    const result = buildDeployPlan(config, { skipBuild: true });
    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }
    const app = result.value.apps[0];
    expect(app).toBeDefined();
    if (app === undefined) {
      return;
    }
    expect(app.balancerOn).toBeUndefined();
    expect(app.balancerCaddy).toBeUndefined();
    expect(app.steps.some((step) => step.startsWith('Configure the load balancer'))).toBe(false);
  });

  it('plans several web instances with their port range and upstreams', () => {
    const production = server('production').ssh('203.0.113.10');
    const config = runCompose(composition([
      backend('api').on(production).port(3000).instances(3).domain('api.example.com'),
    ]));

    const result = buildDeployPlan(config, { skipBuild: true });
    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }
    const app = result.value.apps[0];
    expect(app?.instances).toEqual({ count: 3, firstPort: 3000, lastPort: 3002 });
    expect(app?.caddy).toContain('reverse_proxy localhost:3000 localhost:3001 localhost:3002 {');
    expect(renderDeployPlan(result.value)).toContain('3 (ports 3000-3002)');
  });

  it('plans the minReplicas guard and renders its row and step', () => {
    const config = baseConfig({
      servers: {
        'web-a': { host: '1.1.1.1', user: 'deploy', port: 22 },
        'web-b': { host: '1.1.1.2', user: 'deploy', port: 22 },
      },
      accessories: {},
      apps: [{
        name: 'api',
        appType: 'backend',
        on: ['web-a', 'web-b'],
        minReplicas: 1,
        domain: 'api.example.com',
        pm2: { apps: [{ name: 'api', port: 3000 }] },
        healthCheck: { enabled: true, path: '/health', timeout: 30, retries: 3, startupDelay: 3, strict: true },
        envFile: '.env',
        keepReleases: 5,
        zeroDowntime: true,
        blueGreenRetention: 'warm',
      }],
    });

    const result = buildDeployPlan(config, { skipBuild: true });
    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }
    const app = result.value.apps[0];
    expect(app).toBeDefined();
    if (app === undefined) {
      return;
    }
    expect(app.minReplicas).toBe(1);
    expect(app.steps).toContain('Check that 1 other replicas are healthy');
    expect(app.steps.indexOf('Check that 1 other replicas are healthy')).toBeLessThan(
      app.steps.indexOf('Acquire deploy lock'),
    );
    expect(renderDeployPlan(result.value)).toMatch(/Min replicas\s+1/);
  });

  it('leaves minReplicas out of the plan when unset', () => {
    const result = buildDeployPlan(baseConfig(), { skipBuild: true });
    expect(result.isOk()).toBe(true);
    if (result.isErr()) {
      return;
    }
    expect(result.value.apps[0]?.minReplicas).toBeUndefined();
  });

  it('returns a target error instead of throwing for an unknown server', () => {
    const config = baseConfig({
      apps: [
        {
          name: 'api',
          appType: 'frontend',
          on: 'nowhere',
          healthCheck: { enabled: true, path: '/health', timeout: 30, retries: 3, startupDelay: 3 },
          envFile: '.env',
          keepReleases: 5,
          zeroDowntime: false,
          blueGreenRetention: 'warm',
        },
      ],
    });

    const result = buildDeployPlan(config, { skipBuild: false });
    expect(result.isErr()).toBe(true);
    if (result.isOk()) {
      return;
    }
    expect(result.error.message).toContain("Unknown server target 'nowhere'");
  });
});

describe('shipnode plan command', () => {
  const validConfig = `
export default {
  servers: {
    web: { host: '1.1.1.1', user: 'deploy', port: 22 },
    data: { host: '2.2.2.2', user: 'deploy', port: 22 },
  },
  remotePath: '/var/www/app',
  nodeVersion: '22',
  apps: [{
    name: 'api',
    appType: 'backend',
    on: 'web',
    pm2: { apps: [{ name: 'api', port: 3000 }] },
    healthCheck: { enabled: true, path: '/health' },
    envFile: '.env',
    keepReleases: 5,
    dependsOn: ['postgres'],
  }],
  accessories: {
    postgres: {
      image: 'postgres:17',
      on: 'data',
      port: '5432:5432',
      directories: ['pgdata:/var/lib/postgresql/data'],
      healthCheck: { command: 'pg_isready -U postgres' },
    },
  },
};
`;

  it('prints ok true with the plan for --json', async () => {
    const cwd = await writeConfig(validConfig);
    const { text, exitCode } = await captureStdout(() => cmdPlan(cwd, { json: true }));
    expect(exitCode).toBeUndefined();

    const parsed: unknown = JSON.parse(text);
    expect(parsed).toMatchObject({
      ok: true,
      plan: {
        workspace: { remotePath: '/var/www/app', nodeVersion: '22' },
        apps: [{
          name: 'api',
          servers: ['web'],
          rolling: false,
          pm2: [{ name: 'api', port: 3000, primaryOnly: false }],
        }],
        accessories: [{ name: 'postgres', server: 'data', image: 'postgres:17' }],
      },
    });
  });

  it('prints ok false with issues and sets exitCode 1 for an unknown app', async () => {
    const cwd = await writeConfig(validConfig);
    const { text, exitCode } = await captureStdout(() => cmdPlan(cwd, { json: true, app: 'missing' }));
    expect(exitCode).toBe(1);

    const parsed: unknown = JSON.parse(text);
    expect(parsed).toEqual({
      ok: false,
      issues: [{
        resource: 'app:missing',
        message: 'No app named "missing" in this workspace',
        hint: '',
      }],
    });
  });

  it('reports composition issues in the same structured shape as graph', async () => {
    const compilePath = join(process.cwd(), 'src/compose/compile.ts').replace(/\\/g, '/');
    const resourcesPath = join(process.cwd(), 'src/compose/resources.ts').replace(/\\/g, '/');
    const cwd = await writeConfig(`
import { composition } from '${compilePath}';
import { backend, postgres, server } from '${resourcesPath}';

const production = server('production').ssh('203.0.113.10');
const db = postgres('database').on(production).password(undefined);
const api = backend('api').on(production).port(3000).connect(db);

export default composition([api, db, production]);
`);

    const { text, exitCode } = await captureStdout(() => cmdPlan(cwd, { json: true }));
    expect(exitCode).toBe(1);
    const parsed: unknown = JSON.parse(text);
    expect(parsed).toEqual({
      ok: false,
      issues: [{
        resource: 'accessory:database',
        message: 'needs a password',
        hint: 'call .password(process.env.DB_PASSWORD)',
      }],
    });
  });

  it('accepts deploy --dry-run --json as an alias', async () => {
    const cwd = await writeConfig(validConfig);
    const { text, exitCode } = await captureStdout(() => cmdDeploy(cwd, { dryRun: true, json: true }));
    expect(exitCode).toBeUndefined();

    const parsed: unknown = JSON.parse(text);
    expect(parsed).toMatchObject({ ok: true, plan: { workspace: { remotePath: '/var/www/app' } } });
  });
});
