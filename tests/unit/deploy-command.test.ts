import { describe, expect, it, vi } from 'vitest';
import { cmdDeploy, printDryRun } from '../../src/cli/commands/deploy.js';
import type { ShipnodeConfig } from '../../src/shared/types.js';

const sshMockState = vi.hoisted(() => ({
  probeStdout: new Map<string, string>(),
}));
const deployExecute = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('../../src/config/loader.js', () => ({
  loadConfig: vi.fn(),
}));

vi.mock('../../src/services/generated-secrets.js', () => ({
  loadResolvedConfig: vi.fn(),
}));

vi.mock('../../src/domain/deploy/fleet.js', () => ({
  rollFleet: vi.fn(),
}));

vi.mock('../../src/infrastructure/ssh/connection.js', () => ({
  SshConnection: class {
    private host = '';

    async connect(ssh: { host: string }): Promise<void> {
      this.host = ssh.host;
    }

    async exec(_command: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
      return {
        stdout: sshMockState.probeStdout.get(this.host) ?? '200',
        stderr: '',
        exitCode: 0,
      };
    }

    disconnect(): void {}
  },
}));

vi.mock('../../src/services/deploy.service.js', () => ({
  DeployService: class {
    async execute(...args: unknown[]): Promise<void> {
      await deployExecute(...args);
    }
  },
}));

vi.mock('../../src/services/balancer.service.js', () => ({
  applyBalancer: vi.fn(),
}));

vi.mock('../../src/cli/ui.js', () => ({
  ui: {
    banner: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    note: vi.fn(),
    step: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    outro: vi.fn(),
  },
}));

const { ui } = await import('../../src/cli/ui.js');
const { loadConfig } = await import('../../src/config/loader.js');
const { loadResolvedConfig } = await import('../../src/services/generated-secrets.js');
const { rollFleet } = await import('../../src/domain/deploy/fleet.js');
const { applyBalancer } = await import('../../src/services/balancer.service.js');

function mockRollAcrossReplicas(): void {
  vi.mocked(rollFleet).mockImplementation(async (options) => {
    const applied: string[] = [];
    for (const serverName of options.replicas) {
      const session = await options.connect(serverName);
      options.onEvent?.({ type: 'applying', server: serverName });
      try {
        await options.applyToReplica({
          serverName,
          executor: session.executor,
          releaseId: options.releaseId,
          role: {
            first: serverName === options.replicas[0],
            last: serverName === options.replicas[options.replicas.length - 1],
            primary: serverName === (options.primary ?? options.replicas[0]),
          },
        });
        options.onEvent?.({ type: 'applied', server: serverName });
        applied.push(serverName);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        options.onEvent?.({ type: 'failed', server: serverName, message });
        return {
          releaseId: options.releaseId,
          applied,
          failed: { server: serverName, message },
          skipped: options.replicas.filter(
            (candidate) => candidate !== serverName && !applied.includes(candidate),
          ),
        };
      } finally {
        session.close();
      }
    }
    return { releaseId: options.releaseId, applied, skipped: [] };
  });
}

function guardFleetConfig(): ShipnodeConfig {
  return {
    ssh: { host: '10.0.0.11', user: 'deploy', port: 22 },
    servers: {
      'web-a': { host: '10.0.0.11', user: 'deploy', port: 22 },
      'web-b': { host: '10.0.0.12', user: 'deploy', port: 22 },
    },
    remotePath: '/var/www/app',
    nodeVersion: '22',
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
  };
}

describe('deploy command dry run', () => {
  const config: ShipnodeConfig = {
    ssh: { host: '1.1.1.1', user: 'deploy', port: 22 },
    servers: {
      app: { host: '1.1.1.1', user: 'deploy', port: 22 },
    },
    remotePath: '/var/www/app',
    nodeVersion: 'lts',
    apps: [{
      name: 'api',
      appType: 'backend',
      pm2: { apps: [{ name: 'api', port: 3000 }] },
      healthCheck: { enabled: true, path: '/health', timeout: 30, retries: 3, startupDelay: 3 },
      envFile: '.env',
      keepReleases: 5,
      dependsOn: ['redis'],
    }],
    registry: {
      server: 'ghcr.io',
      username: 'acme',
      passwordEnv: 'REGISTRY_TOKEN',
    },
    accessories: {
      redis: {
        image: 'redis:7',
        on: 'app',
        port: '127.0.0.1:6379:6379',
        directories: ['redis-data:/data'],
        networks: ['shipnode-private'],
        command: 'redis-server --appendonly yes',
        labels: { 'com.shipnode.role': 'cache' },
        restart: 'always',
        resources: { memory: '512m', memoryReservation: '256m', cpus: '0.5' },
        stopTimeout: 20,
        healthCheck: { command: 'redis-cli ping' },
      },
    },
  };

  it('shows the resolved single server target instead of default', () => {
    printDryRun(config, false);

    expect(vi.mocked(ui.note).mock.calls[0]?.[0]).toContain('Server         app');
  });

  it('renders accessory plan details without secret values', () => {
    printDryRun(config, false);

    const output = vi.mocked(ui.note).mock.calls.at(-1)?.[0] ?? '';
    expect(output).toContain('Accessory: redis');
    expect(output).toContain('Server         app');
    expect(output).toContain('Image          redis:7');
    expect(output).toContain('Ports          127.0.0.1:6379:6379');
    expect(output).toContain('Volumes        redis-data:/data');
    expect(output).toContain('Networks       shipnode-private');
    expect(output).toContain('Command        redis-server --appendonly yes');
    expect(output).toContain('Labels         com.shipnode.role=cache');
    expect(output).toContain('Restart        always');
    expect(output).toContain('Resources      memory=512m, memoryReservation=256m, cpus=0.5');
    expect(output).toContain('Stop timeout   20s');
    expect(output).toContain('Registry       ghcr.io (REGISTRY_TOKEN)');
    expect(output).toContain('Login to ghcr.io using $REGISTRY_TOKEN');
    expect(output).toContain('Inspect/create named Docker volumes');
    expect(output).toContain('Inspect/create Docker networks');
    expect(output).toContain('Run health check');
    expect(output).not.toContain('acme-secret');
  });

  it('names the injected address when a dependency lives on a different server', () => {
    const redis = config.accessories?.redis;
    expect(redis).toBeDefined();
    if (!redis) return;

    printDryRun({
      ...config,
      servers: {
        app: { host: '1.2.3.4', user: 'deploy', port: 22 },
        data: { host: '2.3.4.5', user: 'deploy', port: 22 },
      },
      apps: config.apps.map((app) => ({ ...app, on: 'app' })),
      accessories: { redis: { ...redis, on: 'data' } },
    }, false);

    const output = vi.mocked(ui.note).mock.calls.at(-1)?.[0] ?? '';
    expect(output).toContain('Depends on     redis');
    expect(output).toContain('SHIPNODE_REDIS_HOST=2.3.4.5');
  });

  it('still warns when the config has been scoped to one app', () => {
    // --app narrows the config to that app and its servers, which drops the
    // server the accessory lives on. Resolving against the scoped config would
    // make the preview silent exactly when the dependency is cross-server.
    const redis = config.accessories?.redis;
    if (!redis) return;

    const workspace: ShipnodeConfig = {
      ...config,
      servers: {
        app: { host: '1.2.3.4', user: 'deploy', port: 22 },
        data: { host: '2.3.4.5', user: 'deploy', port: 22 },
      },
      apps: config.apps.map((a) => ({ ...a, on: 'app' })),
      accessories: { redis: { ...redis, on: 'data' } },
    };
    const scoped: ShipnodeConfig = {
      ...workspace,
      servers: { app: workspace.servers.app! },
      accessories: {},
    };

    printDryRun(scoped, false, workspace);

    expect(vi.mocked(ui.note).mock.calls.at(-1)?.[0] ?? '').toContain('SHIPNODE_REDIS_HOST=2.3.4.5');
  });

  it('tells the reader the variable the app is handed for a cross-server dependency', () => {
    // The preview is where a mis-scoped dependency shows up before it becomes a
    // runtime connection failure.
    const redis = config.accessories?.redis;
    if (!redis) return;

    printDryRun({
      ...config,
      servers: {
        app: { host: '1.2.3.4', user: 'deploy', port: 22 },
        data: { host: '2.3.4.5', user: 'deploy', port: 22 },
      },
      apps: config.apps.map((app) => ({ ...app, on: 'app' })),
      accessories: { redis: { ...redis, on: 'data' } },
    }, false);

    const output = vi.mocked(ui.note).mock.calls.at(-1)?.[0] ?? '';
    expect(output).toContain('reaches it through SHIPNODE_REDIS_HOST=2.3.4.5');
  });

  it('describes a fleet app once, with the roll and the replica site', () => {
    const fleetConfig: ShipnodeConfig = {
      ...config,
      servers: {
        'web-a': { host: '1.1.1.1', user: 'deploy', port: 22 },
        'web-b': { host: '1.1.1.2', user: 'deploy', port: 22 },
      },
      accessories: {},
      apps: config.apps.map((app) => ({
        ...app,
        on: ['web-a', 'web-b'],
        domain: 'api.example.com',
        dependsOn: undefined,
      })),
    };

    printDryRun(fleetConfig, false);
    const output = vi.mocked(ui.note).mock.calls.at(-1)?.[0] ?? '';

    // Once, not once per replica — the app appears under every server it runs on.
    expect(output.match(/App: api/g)).toHaveLength(1);
    expect(output).toContain('Servers        web-a, web-b');
    expect(output).toContain('Rolling        one replica at a time, blue-green per replica');
    expect(output).toContain('Roll replica 1 of 2');
    expect(output).toContain('Repeat for the next replica');

    // A replica answers to the domain so forwarded traffic reaches it, but over
    // plain HTTP — claiming it for TLS would make every replica race the others
    // for the same certificate.
    expect(output).toContain('http://:80, http://api.example.com:80 {');
    expect(output).not.toMatch(/(?<!http:\/\/)api\.example\.com \{/);
  });

  it('says where a pinned worker lands and where the run-once hooks fire', async () => {
    const fleetConfig: ShipnodeConfig = {
      ...config,
      servers: {
        'web-a': { host: '1.1.1.1', user: 'deploy', port: 22 },
        'web-b': { host: '1.1.1.2', user: 'deploy', port: 22 },
      },
      accessories: {},
      apps: config.apps.map((app) => ({
        ...app,
        on: ['web-a', 'web-b'],
        dependsOn: undefined,
        pm2: {
          apps: [
            { name: 'api', port: 3000 },
            { name: 'scheduler', command: 'node cron.js', placement: 'primary' as const },
          ],
        },
        hooks: {
          preDeploy: async () => {},
          beforeFleet: async () => {},
          afterFleet: async () => {},
        },
      })),
    };

    printDryRun(fleetConfig, false);
    const output = vi.mocked(ui.note).mock.calls.at(-1)?.[0] ?? '';

    expect(output).toContain('api-scheduler(web-a only)');
    expect(output).toContain('Run beforeFleet hook (first replica only)');
    expect(output).toContain('Run afterFleet hook (last replica only)');
    // afterFleet runs before cleanup, matching the orchestrator.
    expect(output.indexOf('afterFleet')).toBeLessThan(output.indexOf('Clean old releases'));
    // The footgun the hooks exist to solve, stated where someone will read it.
    expect(output).toContain('preDeploy runs once per replica — 2 times for this roll');
  });

  it('configures the balancer after a fleet roll', async () => {
    vi.clearAllMocks();
    const workspace: ShipnodeConfig = {
      ssh: { host: '1.1.1.1', user: 'deploy', port: 22 },
      servers: {
        'web-a': { host: '1.1.1.1', privateAddress: '10.0.0.1', user: 'deploy', port: 22 },
        'web-b': { host: '1.1.1.2', privateAddress: '10.0.0.2', user: 'deploy', port: 22 },
      },
      remotePath: '/var/www/app',
      nodeVersion: '22',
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
    };
    vi.mocked(loadResolvedConfig).mockResolvedValue(workspace);
    vi.mocked(rollFleet).mockResolvedValue({
      releaseId: 'rel-1',
      applied: ['web-a', 'web-b'],
      skipped: [],
    });
    vi.mocked(applyBalancer).mockResolvedValue(undefined);

    await cmdDeploy('/project', { app: 'api' });

    expect(rollFleet).toHaveBeenCalledTimes(1);
    expect(applyBalancer).toHaveBeenCalledTimes(1);
    expect(vi.mocked(applyBalancer)).toHaveBeenCalledWith(
      workspace,
      expect.objectContaining({ name: 'api', balancer: { on: 'web-a' } }),
      expect.any(Function),
    );
    expect(vi.mocked(rollFleet).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(applyBalancer).mock.invocationCallOrder[0] ?? 0,
    );
    expect(ui.step).toHaveBeenCalledWith('Balancer for api on web-a');
    expect(ui.success).toHaveBeenCalledWith('api.example.com is balanced across web-a, web-b');
  });

  it('prints a clean error for an unknown dry-run app', async () => {
    vi.mocked(loadConfig).mockResolvedValue(config);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    await cmdDeploy('/tmp/project', { dryRun: true, app: 'missing' });

    expect(ui.error).toHaveBeenCalledWith('No app named "missing" in this workspace');
    expect(exitSpy).toHaveBeenCalledWith(1);

    exitSpy.mockRestore();
  });

  it('refuses to deploy a healthy replica when another replica is down below minReplicas', async () => {
    vi.clearAllMocks();
    sshMockState.probeStdout.clear();
    sshMockState.probeStdout.set('10.0.0.11', '200');
    sshMockState.probeStdout.set('10.0.0.12', '502');
    deployExecute.mockResolvedValue(undefined);
    vi.mocked(loadResolvedConfig).mockResolvedValue(guardFleetConfig());
    mockRollAcrossReplicas();
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    await cmdDeploy('/project', { app: 'api' });

    expect(exitSpy).toHaveBeenCalledWith(1);
    exitSpy.mockRestore();
    expect(deployExecute).not.toHaveBeenCalled();
    expect(ui.error).toHaveBeenCalledWith(
      expect.stringContaining(
        'refusing to deploy web-a: 0 other healthy replica(s), minReplicas is 1. ' +
        'Unhealthy: web-b. Fix them first, or pass --ignore-min-replicas.',
      ),
    );
  });

  it('deploys despite a failing minReplicas guard when ignoreMinReplicas is set', async () => {
    vi.clearAllMocks();
    sshMockState.probeStdout.clear();
    sshMockState.probeStdout.set('10.0.0.11', '200');
    sshMockState.probeStdout.set('10.0.0.12', '502');
    deployExecute.mockResolvedValue(undefined);
    vi.mocked(loadResolvedConfig).mockResolvedValue(guardFleetConfig());
    mockRollAcrossReplicas();
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    await cmdDeploy('/project', { app: 'api', ignoreMinReplicas: true });

    expect(exitSpy).not.toHaveBeenCalled();
    exitSpy.mockRestore();
    expect(ui.warn).toHaveBeenCalledWith('api: minReplicas check skipped (--ignore-min-replicas)');
    expect(deployExecute).toHaveBeenCalledTimes(2);
  });
});
