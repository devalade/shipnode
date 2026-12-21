import { describe, expect, it, vi } from 'vitest';
import { DeployOrchestrator } from '../../src/domain/deploy/orchestrator.js';
import {
  StrategyRegistry,
  defaultStrategyRegistry,
  type StrategyRegistration,
} from '../../src/domain/deploy/registry.js';
import type { DeploymentStrategy } from '../../src/domain/deploy/strategy.js';
import type { DeployEvent } from '../../src/domain/deploy/events.js';
import { DeployService } from '../../src/services/deploy.service.js';
import { DeployLock } from '../../src/domain/release/manager.js';
import { HealthCheckService } from '../../src/services/health.service.js';
import { CaddyService } from '../../src/services/caddy.service.js';
import { AccessoryService } from '../../src/services/accessory.service.js';
import { FakeRemoteExecutor } from '../testing/fake-executor.js';
import { assembleConfig } from '../../src/config/assembly.js';
import { ShipnodeBuilder } from '../../src/config/builder.js';
import { composition, runCompose } from '../../src/compose/compile.js';
import { backend as backendResource, server } from '../../src/compose/resources.js';
import { DeployError } from '../../src/shared/errors.js';
import type { ShipnodeApp, ShipnodeConfig } from '../../src/shared/types.js';
import type { FileTransport } from '../../src/domain/remote/transport.js';
import { RsyncTransport } from '../../src/infrastructure/ssh/rsync.js';
import { FakeFileTransport } from '../testing/fake-transport.js';

vi.mock('execa', () => ({
  execa: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
}));

vi.mock('fs-extra', () => ({
  pathExists: vi.fn().mockResolvedValue(false),
}));

function makeApp(overrides: Partial<ShipnodeApp> = {}): ShipnodeApp {
  return {
    name: 'app',
    appType: 'backend',
    healthCheck: { enabled: false, path: '/health', timeout: 30, retries: 3, startupDelay: 0 },
    envFile: '.env',
    keepReleases: 5,
    zeroDowntime: false,
    blueGreenRetention: 'warm',
    ...overrides,
  };
}

function makeConfig(
  overrides: Partial<Parameters<typeof assembleConfig>[0]> = {},
): ShipnodeConfig {
  return assembleConfig({
    app: 'backend',
    ssh: { host: '1.2.3.4', user: 'deploy', port: 22 },
    remotePath: '/var/www/app',
    keepReleases: 5,
    healthCheck: { enabled: false, path: '/health', timeout: 30, retries: 3, startupDelay: 0 },
    envFile: '.env',
    ...overrides,
  });
}

function stubLock(executor: FakeRemoteExecutor): void {
  executor.when((cmd) => cmd.includes('deploy.lock'), { stdout: 'OK', stderr: '', exitCode: 0 });
}

describe('StrategyRegistry', () => {
  it('defaults to orange, backend, frontend in todays resolution order', () => {
    const registry = defaultStrategyRegistry();

    expect(registry.resolve(makeApp({ appType: 'backend', runtime: 'orange' })).name).toBe('orange');
    expect(registry.resolve(makeApp({ appType: 'backend' })).name).toBe('backend');
    expect(registry.resolve(makeApp({ appType: 'frontend' })).name).toBe('frontend');
  });

  it('prepends registrations so custom strategies win over defaults', () => {
    const registry = defaultStrategyRegistry().register({
      name: 'custom',
      matches: (app) => app.name === 'special',
      create: () => ({ name: 'custom', stage: async () => {} }),
    });

    expect(registry.resolve(makeApp({ name: 'special' })).name).toBe('custom');
    expect(registry.resolve(makeApp({ name: 'other' })).name).toBe('backend');
  });

  it('resolves the most recently registered match first', () => {
    const registry = new StrategyRegistry()
      .register({ name: 'first', matches: () => true, create: () => ({ name: 'first', stage: async () => {} }) })
      .register({ name: 'second', matches: () => true, create: () => ({ name: 'second', stage: async () => {} }) });

    expect(registry.resolve(makeApp()).name).toBe('second');
  });

  it('throws DeployError with the app identity when nothing matches', () => {
    const registry = new StrategyRegistry();
    let caught: unknown;

    try {
      registry.resolve(makeApp({ name: 'orphan', runtime: 'watt' }));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(DeployError);
    expect(caught instanceof Error ? caught.message : '').toContain(
      "No deployment strategy matches app 'orphan' (appType: backend, runtime: watt)",
    );
  });

  it('is used by the orchestrator in place of the built-in switch', async () => {
    const executor = new FakeRemoteExecutor();
    stubLock(executor);
    const calls: string[] = [];
    let seenTransport: FileTransport | undefined;
    const strategies = new StrategyRegistry().register({
      name: 'custom',
      matches: (app) => app.name === 'app',
      create: () => ({
        name: 'custom',
        stage: async (ctx) => {
          calls.push('stage');
          seenTransport = ctx.transport;
        },
      }),
    });
    const config = makeConfig();
    const orchestrator = new DeployOrchestrator(
      config,
      executor,
      new DeployLock(executor, config.remotePath),
      new HealthCheckService(executor, config),
      new CaddyService(executor, config),
      undefined,
      strategies,
    );

    await orchestrator.deploy({ cwd: '/test', skipBuild: false });

    expect(calls).toEqual(['stage']);
    expect(seenTransport).toBeInstanceOf(RsyncTransport);
  });
});

describe('deploy ownership marker', () => {
  function markerOrchestrator(
    executor: FakeRemoteExecutor,
    config: ShipnodeConfig,
  ): DeployOrchestrator {
    const strategies = new StrategyRegistry().register({
      name: 'stub',
      matches: () => true,
      create: () => ({ name: 'stub', stage: async () => {} }),
    });
    return new DeployOrchestrator(
      config,
      executor,
      new DeployLock(executor, config.remotePath),
      new HealthCheckService(executor, config),
      new CaddyService(executor, config),
      undefined,
      strategies,
    );
  }

  it('writes the project name to <remotePath>/<app>/.shipnode/project', async () => {
    const executor = new FakeRemoteExecutor();
    stubLock(executor);
    const config = { ...makeConfig(), project: 'shop' };

    await markerOrchestrator(executor, config).deploy({ cwd: '/test', skipBuild: false });

    const commands = executor.getHistory().map((entry) => entry.command);
    const marker = commands.find((cmd) => cmd.includes('.shipnode/project'));
    expect(marker).toBeDefined();
    expect(marker).toContain("printf '%s\\n' 'shop' > '/var/www/app/app/.shipnode/project'");
  });

  it('writes no marker when project is undefined', async () => {
    const executor = new FakeRemoteExecutor();
    stubLock(executor);
    const config = makeConfig();

    await markerOrchestrator(executor, config).deploy({ cwd: '/test', skipBuild: false });

    const commands = executor.getHistory().map((entry) => entry.command);
    expect(commands.some((cmd) => cmd.includes('.shipnode/project'))).toBe(false);
  });

  it('writes no marker when project is unsafe', async () => {
    const executor = new FakeRemoteExecutor();
    stubLock(executor);
    const config = { ...makeConfig(), project: 'bad;name' };

    await markerOrchestrator(executor, config).deploy({ cwd: '/test', skipBuild: false });

    const commands = executor.getHistory().map((entry) => entry.command);
    expect(commands.some((cmd) => cmd.includes('.shipnode/project'))).toBe(false);
  });
});

describe('Deploy events', () => {
  function stubSuccessfulBackendDeploy(executor: FakeRemoteExecutor): void {
    stubLock(executor);
    executor
      .when((cmd) => cmd.includes('cat') && cmd.includes('releases.json'), {
        stdout: '[]',
        stderr: '',
        exitCode: 0,
      })
      .when((cmd) => cmd.includes('date') && cmd.includes('curl'), {
        stdout: '200 42',
        stderr: '',
        exitCode: 0,
      })
      .when((cmd) => cmd.includes('pm2 jlist'), {
        stdout: JSON.stringify([
          { name: 'app-green', pm2_env: { status: 'online', restart_time: 0 } },
        ]),
        stderr: '',
        exitCode: 0,
      });
  }

  it('emits the full lifecycle sequence for a successful blue-green backend deploy', async () => {
    const executor = new FakeRemoteExecutor();
    stubSuccessfulBackendDeploy(executor);
    const config = makeConfig({
      domain: 'example.com',
      zeroDowntime: true,
      pm2: { apps: [{ name: 'app', port: 3000 }] },
      pkgManager: 'npm',
      healthCheck: { enabled: true, path: '/health', timeout: 30, retries: 1, startupDelay: 0 },
      hooks: { preDeploy: async () => {} },
    });
    const events: DeployEvent[] = [];
    const orchestrator = new DeployOrchestrator(
      config,
      executor,
      new DeployLock(executor, config.remotePath),
      new HealthCheckService(executor, config),
      new CaddyService(executor, config),
      undefined,
      undefined,
      (event) => events.push(event),
    );

    await orchestrator.deploy({ cwd: '/test', skipBuild: false, releaseId: 'rel-events' });

    expect(events.map((event) => event.type)).toEqual([
      'deploy:start',
      'app:start',
      'stage',
      'setup',
      'hook',
      'switch',
      'start',
      'health',
      'traffic',
      'record',
      'app:finish',
      'deploy:finish',
    ]);
    expect(events.find((event) => event.type === 'hook')).toMatchObject({
      app: 'app',
      release: 'rel-events',
      hook: 'preDeploy',
    });
    expect(events.find((event) => event.type === 'traffic')).toMatchObject({
      app: 'app',
      release: 'rel-events',
      color: 'green',
    });
    expect(events.every((event) => typeof event.at === 'number')).toBe(true);
  });

  it('swallows listener errors so an observer cannot break the deploy', async () => {
    const executor = new FakeRemoteExecutor();
    stubLock(executor);
    const config = makeConfig();
    const seen: string[] = [];
    const orchestrator = new DeployOrchestrator(
      config,
      executor,
      new DeployLock(executor, config.remotePath),
      new HealthCheckService(executor, config),
      new CaddyService(executor, config),
      undefined,
      undefined,
      (event) => {
        seen.push(event.type);
        throw new Error('observer failed');
      },
    );

    await expect(orchestrator.deploy({ cwd: '/test', skipBuild: false })).resolves.toBeUndefined();
    expect(seen).toContain('deploy:start');
    expect(seen).toContain('deploy:finish');
  });

  it('emits app:fail and deploy:fail with the failure message', async () => {
    const executor = new FakeRemoteExecutor();
    stubLock(executor);
    const config = makeConfig({
      hooks: {
        preDeploy: async () => {
          throw new Error('migration failed');
        },
      },
    });
    const events: DeployEvent[] = [];
    const orchestrator = new DeployOrchestrator(
      config,
      executor,
      new DeployLock(executor, config.remotePath),
      new HealthCheckService(executor, config),
      new CaddyService(executor, config),
      undefined,
      undefined,
      (event) => events.push(event),
    );

    await expect(orchestrator.deploy({ cwd: '/test', skipBuild: false })).rejects.toThrow(
      'preDeploy hook failed: migration failed',
    );
    expect(events.slice(-2).map((event) => event.type)).toEqual(['app:fail', 'deploy:fail']);
    expect(events.at(-1)).toMatchObject({ type: 'deploy:fail' });
    expect(events.at(-1)?.message).toContain('migration failed');
  });
});

describe('DeployService dependency injection', () => {
  it('uses injected lock, health check, caddy, accessories, strategies, listener and transport', async () => {
    const executor = new FakeRemoteExecutor();
    const config = makeConfig({
      healthCheck: { enabled: true, path: '/health', timeout: 30, retries: 1, startupDelay: 0 },
    });
    const lock = new DeployLock(executor, config.remotePath);
    const healthCheck = new HealthCheckService(executor, config);
    const caddy = new CaddyService(executor, config);
    const accessories = new AccessoryService(executor, config);
    const transport = new FakeFileTransport();
    const acquire = vi.spyOn(lock, 'acquire').mockResolvedValue(undefined);
    const release = vi.spyOn(lock, 'release').mockResolvedValue(undefined);
    const perform = vi.spyOn(healthCheck, 'perform').mockResolvedValue({ attempts: 1, responseMs: 2 });
    const configureAll = vi.spyOn(caddy, 'configureAll').mockResolvedValue(undefined);
    const ensureAll = vi.spyOn(accessories, 'ensureAll').mockResolvedValue(undefined);
    const calls: string[] = [];
    let seenTransport: FileTransport | undefined;
    const strategies = new StrategyRegistry().register({
      name: 'stub',
      matches: () => true,
      create: (): DeploymentStrategy => ({
        name: 'stub',
        stage: async (ctx) => {
          calls.push('stage');
          seenTransport = ctx.transport;
        },
      }),
    });
    const seen: DeployEvent[] = [];
    const service = new DeployService(executor, config, {
      lock,
      healthCheck,
      caddy,
      accessories,
      strategies,
      onEvent: (event) => seen.push(event),
      transport,
    });

    await service.execute('/test', true, 'rel-service');

    expect(calls).toEqual(['stage']);
    expect(seenTransport).toBe(transport);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(perform).toHaveBeenCalledTimes(1);
    expect(configureAll).toHaveBeenCalledTimes(1);
    expect(ensureAll).toHaveBeenCalledTimes(1);
    expect(seen[0]?.type).toBe('deploy:start');
    expect(seen.at(-1)?.type).toBe('deploy:finish');
    expect(seen.some((event) => event.release === 'rel-service')).toBe(true);
  });
});

describe('environment setting', () => {
  it('survives the builder round-trip', () => {
    const config = new ShipnodeBuilder()
      .backend()
      .ssh({ host: '10.0.0.1', user: 'deploy' })
      .deployTo('/var/www/app')
      .pm2('app')
      .environment('staging')
      .build();

    expect(config.environment).toBe('staging');
  });

  it('rejects an empty environment string', () => {
    expect(() => new ShipnodeBuilder()
      .backend()
      .ssh({ host: '10.0.0.1', user: 'deploy' })
      .deployTo('/var/www/app')
      .pm2('app')
      .environment('')
      .build()).toThrow(/environment must be a non-empty string/);
  });

  it('passes the composition option through to the compiled config', () => {
    const production = server('production').ssh('203.0.113.10');
    const api = backendResource('api').on(production).port(3000);

    expect(runCompose(composition([api], { environment: 'staging' })).environment).toBe('staging');
    expect(runCompose(composition([api])).environment).toBeUndefined();
  });
});

describe('strategy registration typing example', () => {
  it('a registration can create a strategy from config, app and cwd', () => {
    let createdWith: string | undefined;
    const registration: StrategyRegistration = {
      name: 'example',
      matches: (app) => app.name === 'target',
      create: (config, app, cwd) => {
        createdWith = `${config.remotePath}:${app.name}:${cwd}`;
        return { name: 'example', stage: async () => {} };
      },
    };
    const registry = new StrategyRegistry().register(registration);
    const app = makeApp({ name: 'target' });

    registry.resolve(app).create(makeConfig(), app, '/repo');

    expect(createdWith).toBe('/var/www/app:target:/repo');
  });
});
