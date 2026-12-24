import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BackendStrategy } from '../../src/domain/deploy/backend-strategy.js';
import { FakeRemoteExecutor } from '../testing/fake-executor.js';
import { FakeFileTransport } from '../testing/fake-transport.js';
import type { ShipnodeConfig } from '../../src/shared/types.js';
import type { StrategyContext } from '../../src/domain/deploy/strategy.js';
import { assembleConfig } from '../../src/config/assembly.js';

vi.mock('fs-extra', () => ({
  pathExists: vi.fn().mockResolvedValue(false),
}));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  readFile: vi.fn().mockResolvedValue(Buffer.from('DATABASE_URL=postgres://local\n')),
}));

const { pathExists } = await import('fs-extra');
const mockedPathExists = vi.mocked(pathExists);

function makeConfig(overrides: Partial<ShipnodeConfig> = {}): ShipnodeConfig {
  // Route through assembleConfig so the legacy pm2/backend shape in overrides
  // gets normalised into the canonical pm2.apps form, matching real usage.
  return assembleConfig({
    app: 'backend',
    ssh: { host: '1.2.3.4', user: 'deploy', port: 22 },
    remotePath: '/var/www/app',
    pm2: { name: 'myapp' },
    backend: { port: 3000 },
    keepReleases: 5,
    healthCheck: { enabled: true, path: '/health', timeout: 30, retries: 3, startupDelay: 0 },
    envFile: '.env',
    nodeVersion: 'lts',
    pkgManager: 'npm',
    ...overrides,
  });
}

function makeCtx(executor: FakeRemoteExecutor, overrides: Partial<StrategyContext> = {}): StrategyContext {
  const baseConfig = makeConfig();
  const ctx: Partial<StrategyContext> = {
    config: baseConfig,
    executor,
    transport: new FakeFileTransport(),
    workDir: '/var/www/app/releases/20240101',
    cwd: '/local/project',
    skipBuild: false,
    ...overrides,
  };
  if (!ctx.app && ctx.config) {
    ctx.app = ctx.config.apps[0];
  }
  return ctx as StrategyContext;
}

function makeStrategy(config: ReturnType<typeof assembleConfig>, cwd: string): BackendStrategy {
  return new BackendStrategy(config, config.apps[0], cwd);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedPathExists.mockResolvedValue(false);
});

// ── stage ─────────────────────────────────────────────────────────

describe('BackendStrategy.stage', () => {
  it('stops before the upload when the folder has no package.json', async () => {
    mockedPathExists.mockImplementation(async (path) => path === '/local/project');
    const strategy = makeStrategy(makeConfig(), '/local/project');
    const transport = new FakeFileTransport();

    await expect(strategy.stage(makeCtx(new FakeRemoteExecutor(), { transport }))).rejects.toThrow(
      /No package\.json in \/local\/project[\s\S]*Run shipnode from the folder that holds your package\.json/,
    );
    expect(transport.lastRequest()).toBeUndefined();
  });

  it('explains .source() when only the app folder has a package.json', async () => {
    mockedPathExists.mockImplementation(
      async (path) => path === '/local/project' || path === '/local/project/app/package.json',
    );
    const config = makeConfig();
    config.apps[0]!.appRoot = 'app';
    const strategy = makeStrategy(config, '/local/project');

    await expect(strategy.stage(makeCtx(new FakeRemoteExecutor()))).rejects.toThrow(
      /\.source\('app'\) is for an app inside a monorepo[\s\S]*move the config into app\//,
    );
  });

  it('only copies verified files from current on subsequent releases', async () => {
    const strategy = makeStrategy(makeConfig(), '/local/project');
    const initialTransport = new FakeFileTransport();
    const followUpTransport = new FakeFileTransport();
    await strategy.stage(makeCtx(new FakeRemoteExecutor(), {
      hasPreviousRelease: false,
      transport: initialTransport,
    }));
    await strategy.stage(makeCtx(new FakeRemoteExecutor(), {
      hasPreviousRelease: true,
      transport: followUpTransport,
    }));

    expect(initialTransport.lastRequest()?.checksum).toBe(false);
    expect(initialTransport.lastRequest()?.copyDests).toEqual([]);
    expect(followUpTransport.lastRequest()?.checksum).toBe(true);
    expect(followUpTransport.lastRequest()?.copyDests).toEqual(['../../current']);
  });

  it('includes --exclude-from when .shipnodeignore exists', async () => {
    mockedPathExists.mockResolvedValue(true);
    const strategy = makeStrategy(makeConfig(), '/local/project');
    const transport = new FakeFileTransport();
    await strategy.stage(makeCtx(new FakeRemoteExecutor(), { transport }));

    expect(transport.lastRequest()?.excludeFrom).toBe('/local/project/.shipnodeignore');
  });

  it('omits --exclude-from when .shipnodeignore is absent', async () => {
    mockedPathExists.mockResolvedValue(false);
    const strategy = makeStrategy(makeConfig(), '/local/project');
    const transport = new FakeFileTransport();
    await strategy.stage(makeCtx(new FakeRemoteExecutor(), { transport }));

    expect(transport.lastRequest()?.excludeFrom).toBeUndefined();
  });

  it('syncs from local cwd to remote workDir', async () => {
    const strategy = makeStrategy(makeConfig(), '/local/project');
    const transport = new FakeFileTransport();
    const ctx = makeCtx(new FakeRemoteExecutor(), {
      workDir: '/var/www/app/releases/abc',
      transport,
    });
    await strategy.stage(ctx);

    const request = transport.lastRequest();
    expect(request?.sources).toEqual(['/local/project/']);
    expect(request?.destination).toBe('/var/www/app/releases/abc/');
    expect(request?.stream).toBe(true);
  });
});

// ── prebuilt staging ───────────────────────────────────────────────

describe('BackendStrategy.prebuilt', () => {
  it('uploads only the declared runtime paths under appRoot and skips the repo rsync', async () => {
    mockedPathExists.mockResolvedValue(true);
    const config = makeConfig({
      appRoot: 'apps/hub',
      prebuilt: { paths: ['.output', 'package.json'] },
    });
    const strategy = makeStrategy(config, '/local/repo');
    const executor = new FakeRemoteExecutor();
    const transport = new FakeFileTransport();
    const ctx = makeCtx(executor, { config, workDir: '/var/www/app/releases/r1', transport });

    await strategy.stage(ctx);

    const requests = transport.requests;
    expect(requests).toHaveLength(1);
    expect(requests[0]?.relative).toBe(true);
    expect(requests[0]?.sources).toEqual(['./.output', './package.json']);
    expect(requests[0]?.destination).toBe('/var/www/app/releases/r1/apps/hub/');
    expect(requests[0]?.cwd).toBe('/local/repo/apps/hub');
    expect(requests[0]?.stream).toBe(true);
    expect(executor.getHistory().map((entry) => entry.command)).toEqual([
      "mkdir -p '/var/www/app/releases/r1/apps/hub'",
    ]);
  });

  it('stops before uploading when a declared path has not been built', async () => {
    mockedPathExists.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const config = makeConfig({ prebuilt: { paths: ['.output', 'package.json'] } });
    const strategy = makeStrategy(config, '/local/repo');
    const executor = new FakeRemoteExecutor();
    const transport = new FakeFileTransport();

    await expect(strategy.stage(makeCtx(executor, { config, transport }))).rejects.toThrow(
      'Prebuilt path "package.json" is missing for myapp',
    );
    expect(transport.requests).toEqual([]);
  });

  it('skips remote install and build in setupEnvironment', async () => {
    const config = makeConfig({ pkgManager: 'pnpm', prebuilt: { paths: ['.output'] } });
    const strategy = makeStrategy(config, '/local/project');
    const executor = new FakeRemoteExecutor();

    await strategy.setupEnvironment!(makeCtx(executor, { config, skipBuild: false }));

    const cmd = executor.getLastCommand()!.command;
    expect(cmd).toContain('mise use');
    expect(cmd).not.toContain('pnpm install');
    expect(cmd).not.toContain('run build');
  });

  it('skips package relinking when starting the app', async () => {
    const config = makeConfig({ pkgManager: 'pnpm', prebuilt: { paths: ['.output'] } });
    const strategy = makeStrategy(config, '/local/project');
    const executor = new FakeRemoteExecutor();

    await strategy.startApp!(makeCtx(executor, { config }));

    const commands = executor.getHistory().map((entry) => entry.command);
    expect(commands.some((command) => command.includes('pnpm install'))).toBe(false);
    expect(commands.some((command) => command.includes('pm2 start'))).toBe(true);
  });

  it('validates prebuilt paths stay relative to the app root', () => {
    expect(() => makeConfig({ prebuilt: { paths: ['../secret'] } })).toThrow();
    expect(() => makeConfig({ prebuilt: { paths: ['/etc/passwd'] } })).toThrow();
    expect(() =>
      assembleConfig({
        app: 'frontend',
        ssh: { host: '1.2.3.4', user: 'deploy', port: 22 },
        remotePath: '/var/www/app',
        prebuilt: { paths: ['.output'] },
        pkgManager: 'npm',
      }),
    ).toThrow();
  });
});

// ── setupEnvironment ──────────────────────────────────────────────

describe('BackendStrategy.setupEnvironment', () => {
  it('runs mise and npm install', async () => {
    const strategy = makeStrategy(makeConfig({ pkgManager: 'npm' }), '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.setupEnvironment!(makeCtx(executor));

    const cmd = executor.getLastCommand()!.command;
    expect(cmd).toContain('mise use -y "node@24"');
    expect(cmd).toContain('npm ci');
  });

  it('uses the custom installCommand override when set', async () => {
    const config = makeConfig({ pkgManager: 'npm', installCommand: 'npm ci --legacy-peer-deps' });
    const strategy = makeStrategy(config, '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.setupEnvironment!(makeCtx(executor, { config }));

    const cmd = executor.getLastCommand()!.command;
    expect(cmd).toContain('npm ci --legacy-peer-deps');
    expect(cmd).not.toContain('npm ci\n'); // not the default
  });

  it('uses pnpm install when pkgManager is pnpm', async () => {
    const strategy = makeStrategy(makeConfig({ pkgManager: 'pnpm' }), '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.setupEnvironment!(makeCtx(executor));

    const cmd = executor.getLastCommand()!.command;
    expect(cmd).toContain('pnpm install');
  });

  it('includes build step when skipBuild is false', async () => {
    const strategy = makeStrategy(makeConfig(), '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.setupEnvironment!(makeCtx(executor, { skipBuild: false }));

    const cmd = executor.getLastCommand()!.command;
    expect(cmd).toContain('run build');
  });

  it('omits build step when skipBuild is true', async () => {
    const strategy = makeStrategy(makeConfig(), '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.setupEnvironment!(makeCtx(executor, { skipBuild: true }));

    const cmd = executor.getLastCommand()!.command;
    expect(cmd).not.toContain('run build');
  });

  it('links shared dirs when configured', async () => {
    const strategy = makeStrategy(
      makeConfig({ sharedDirs: ['uploads', 'logs'] }),
      '/local/project',
    );
    const executor = new FakeRemoteExecutor();
    await strategy.setupEnvironment!(makeCtx(executor));

    const cmd = executor.getLastCommand()!.command;
    expect(cmd).toContain('uploads');
    expect(cmd).toContain('logs');
    expect(cmd).toContain('ln -sfn');
  });

  it('links shared files when configured', async () => {
    const strategy = makeStrategy(
      makeConfig({ sharedFiles: ['config.json'] }),
      '/local/project',
    );
    const executor = new FakeRemoteExecutor();
    await strategy.setupEnvironment!(makeCtx(executor));

    const cmd = executor.getLastCommand()!.command;
    expect(cmd).toContain('config.json');
    expect(cmd).toContain('ln -sf');
  });

  it('links shared .env', async () => {
    const strategy = makeStrategy(makeConfig(), '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.setupEnvironment!(makeCtx(executor));

    const cmd = executor.getLastCommand()!.command;
    expect(cmd).toContain('shared/.env');
  });

  it('fails with an actionable preflight when the remote environment file is missing', async () => {
    const config = makeConfig({ envFile: '.env.production' });
    const strategy = makeStrategy(config, '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.setupEnvironment!(makeCtx(executor, { config }));

    const cmd = executor.getLastCommand()!.command;
    expect(cmd).toContain("[ -f '/var/www/app/myapp/shared/.env.production' ]");
    expect(cmd).toContain('Remote environment file is missing for app myapp. Run: shipnode env --app myapp');
    expect(cmd.indexOf('Remote environment file is missing')).toBeLessThan(cmd.indexOf('ln -sf'));
  });

  it('symlinks .env into appRoot/build when appRoot is configured (monorepo)', async () => {
    const config = makeConfig({ appRoot: 'apps/backend' });
    const strategy = makeStrategy(config, '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.setupEnvironment!(makeCtx(executor, { config }));

    const cmd = executor.getLastCommand()!.command;
    expect(cmd).toContain('"apps/backend/build"');
    expect(cmd).toContain('"apps/backend/dist"');
  });

  it('also scans apps/*/build and packages/*/build for monorepos (no appRoot)', async () => {
    const strategy = makeStrategy(makeConfig(), '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.setupEnvironment!(makeCtx(executor));

    const cmd = executor.getLastCommand()!.command;
    expect(cmd).toContain('apps/*/build');
    expect(cmd).toContain('packages/*/build');
    expect(cmd).toContain('"build"');
    expect(cmd).toContain('"dist"');
  });

  it('loads .env with Node before install so private-registry tokens (npmrc ${VAR}) resolve', async () => {
    const strategy = makeStrategy(makeConfig({ pkgManager: 'pnpm' }), '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.setupEnvironment!(makeCtx(executor));

    const cmd = executor.getLastCommand()!.command;
    const sourceIdx = cmd.indexOf('node -e');
    const installIdx = cmd.indexOf('pnpm install');
    expect(sourceIdx).toBeGreaterThan(-1);
    expect(installIdx).toBeGreaterThan(sourceIdx);
    expect(cmd).not.toContain('set -a');
  });

  it('links the shared env using the configured envFile name, not a hardcoded .env', async () => {
    const config = makeConfig({ envFile: '.env.production' });
    const strategy = makeStrategy(config, '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.setupEnvironment!(makeCtx(executor, { config }));

    const cmd = executor.getLastCommand()!.command;
    expect(cmd).toContain('shared/.env.production');
    expect(cmd).toContain('ln -sf "/var/www/app/myapp/shared/.env.production" .env');
  });
});

// ── startApp ──────────────────────────────────────────────────────

describe('BackendStrategy.startApp', () => {
  it('is a no-op when pm2 is not configured', async () => {
    const strategy = makeStrategy(makeConfig({ pm2: undefined }), '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.startApp!(makeCtx(executor));

    expect(executor.getHistory()).toHaveLength(0);
  });

  it('writes ecosystem file and reloads pm2', async () => {
    const strategy = makeStrategy(makeConfig({ pm2: { name: 'myapp' } }), '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.startApp!(makeCtx(executor));

    const history = executor.getHistory();
    expect(history).toHaveLength(3);
    expect(history[0].command).toContain('ecosystem.config.cjs');
    expect(history[1].command).toContain('--prefer-offline');
    expect(history[2].command).toContain('pm2 delete');
    expect(history[2].command).toContain('pm2 start');
    expect(history[2].command).toContain('pm2 save');
  });

  it('creates the ecosystem file with mode 600 for the deploy user', async () => {
    const strategy = makeStrategy(makeConfig(), '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.startApp!(makeCtx(executor));

    const writeCmd = executor.getHistory()[0].command;
    expect(writeCmd).toContain('umask 077');
    expect(writeCmd).toContain('chmod 600');
    expect(writeCmd).toContain('/var/www/app/releases/20240101/ecosystem.config.cjs');
  });

  it('ecosystem file contains app name and port', async () => {
    const strategy = makeStrategy(
      makeConfig({ pm2: { name: 'api-server' }, backend: { port: 8080 } }),
      '/local/project',
    );
    const executor = new FakeRemoteExecutor();
    await strategy.startApp!(makeCtx(executor));

    const writeCmd = executor.getHistory()[0].command;
    expect(writeCmd).toContain('api-server');
    expect(writeCmd).toContain('8080');
  });

  it('ecosystem file uses custom instances and maxMemory', async () => {
    const strategy = makeStrategy(
      makeConfig({ pm2: { name: 'app', instances: 4, maxMemory: '1G' } }),
      '/local/project',
    );
    const executor = new FakeRemoteExecutor();
    await strategy.startApp!(makeCtx(executor));

    const writeCmd = executor.getHistory()[0].command;
    expect(writeCmd).toContain('instances: 4');
    expect(writeCmd).toContain("'1G'");
    // Each web instance gets its own port, and the env-file wrapper keeps it.
    // (The file content is shell-quoted in the command, so match around the quotes.)
    expect(writeCmd).toMatch(/increment_var: .*PORT/);
    expect(writeCmd).toMatch(/SHIPNODE_KEEP_ENV: .*PORT/);
  });

  it('a single instance has no per-instance port settings', async () => {
    const strategy = makeStrategy(makeConfig({ pm2: { name: 'app' } }), '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.startApp!(makeCtx(executor));

    const writeCmd = executor.getHistory()[0].command;
    expect(writeCmd).not.toContain('increment_var');
    expect(writeCmd).not.toContain('SHIPNODE_KEEP_ENV');
  });

  it('ecosystem path is per-release (ADR-0001)', async () => {
    const strategy = makeStrategy(makeConfig(), '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.startApp!(makeCtx(executor));

    const writeCmd = executor.getHistory()[0].command;
    // Written into the release dir (workDir); referenced at runtime via /current symlink.
    expect(writeCmd).toContain('/var/www/app/releases/20240101/ecosystem.config.cjs');
    const startCmd = executor.getHistory()[2].command;
    expect(startCmd).toContain('/var/www/app/myapp/current/ecosystem.config.cjs');
  });

  it('generates multiple app blocks for workers', async () => {
    const config = assembleConfig({
      app: 'backend',
      ssh: { host: '1.2.3.4', user: 'deploy', port: 22 },
      remotePath: '/var/www/app',
      pm2: {
        apps: [
          { name: 'api', port: 3000 },
          { name: 'mailer', command: 'node dist/worker.js' },
          { name: 'cron', command: 'node dist/cron.js', env: { JOB: 'cleanup' } },
        ],
      },
      pkgManager: 'pnpm',
    });
    const strategy = makeStrategy(config, '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.startApp!(makeCtx(executor, { config }));

    // The recorded command is shell-escaped (single quotes become '"'"'),
    // so assert on substrings that don't span quotes.
    const writeCmd = executor.getHistory()[0].command;
    expect(writeCmd).toContain('api');
    expect(writeCmd).toContain('mailer');
    expect(writeCmd).toContain('cron');
    expect(writeCmd).toContain('node');
    expect(writeCmd).toContain('dist/worker.js');
    expect(writeCmd).toContain('dist/cron.js');
    expect(writeCmd).toContain('PORT: 3000');
    expect(writeCmd).toContain('JOB');
    expect(writeCmd).toContain('cleanup');
    expect(writeCmd).toContain('/var/www/app/api/shared/.env');
    expect(writeCmd).toContain('namespace');
  });

  describe("placement: 'primary'", () => {
    const fleetConfig = (): ReturnType<typeof assembleConfig> => assembleConfig({
      app: 'backend',
      ssh: { host: '1.2.3.4', user: 'deploy', port: 22 },
      remotePath: '/var/www/app',
      pm2: {
        apps: [
          { name: 'api', port: 3000 },
          { name: 'mailer', command: 'node dist/worker.js' },
          { name: 'cron', command: 'node dist/cron.js', placement: 'primary' },
        ],
      },
      pkgManager: 'pnpm',
    });

    it('starts a primary-placed process on the primary replica', async () => {
      const config = fleetConfig();
      const executor = new FakeRemoteExecutor();
      await makeStrategy(config, '/local/project')
        .startApp!(makeCtx(executor, { config, primaryReplica: true }));

      expect(executor.getHistory()[0].command).toContain('dist/cron.js');
    });

    it('leaves it out on every other replica', async () => {
      // Three replicas each running the scheduler means every cron fires three
      // times — the whole reason placement exists.
      const config = fleetConfig();
      const executor = new FakeRemoteExecutor();
      await makeStrategy(config, '/local/project')
        .startApp!(makeCtx(executor, { config, primaryReplica: false }));

      const writeCmd = executor.getHistory()[0].command;
      expect(writeCmd).not.toContain('dist/cron.js');
      // The web process and the competing-consumer worker still run everywhere.
      expect(writeCmd).toContain('PORT: 3000');
      expect(writeCmd).toContain('dist/worker.js');
    });

    it('runs everything when the replica role is unknown (single-server deploy)', async () => {
      const config = fleetConfig();
      const executor = new FakeRemoteExecutor();
      await makeStrategy(config, '/local/project').startApp!(makeCtx(executor, { config }));

      expect(executor.getHistory()[0].command).toContain('dist/cron.js');
    });

    it('starts nothing on a secondary when every process is primary-placed', async () => {
      const config = assembleConfig({
        app: 'backend',
        ssh: { host: '1.2.3.4', user: 'deploy', port: 22 },
        remotePath: '/var/www/app',
        pm2: { apps: [{ name: 'cron', command: 'node dist/cron.js', placement: 'primary' }] },
        pkgManager: 'pnpm',
      });
      const executor = new FakeRemoteExecutor();
      await makeStrategy(config, '/local/project')
        .startApp!(makeCtx(executor, { config, primaryReplica: false }));

      expect(executor.getHistory()).toHaveLength(0);
    });
  });

  it('skips the port-in-use guard when no app has a port (worker-only)', async () => {
    const config = assembleConfig({
      app: 'backend',
      ssh: { host: '1.2.3.4', user: 'deploy', port: 22 },
      remotePath: '/var/www/app',
      pm2: { apps: [{ name: 'worker', command: 'node dist/worker.js' }] },
      pkgManager: 'npm',
    });
    const strategy = makeStrategy(config, '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.startApp!(makeCtx(executor, { config }));

    const startCmd = executor.getHistory()[2].command;
    expect(startCmd).not.toContain('ss -tlnp');
  });

  it('prefixes worker names with the deployment namespace for global uniqueness', async () => {
    const config = assembleConfig({
      app: 'backend',
      ssh: { host: '1.2.3.4', user: 'deploy', port: 22 },
      remotePath: '/var/www/app',
      pm2: { apps: [{ name: 'api', port: 3000 }, { name: 'worker' }] },
      pkgManager: 'npm',
    });
    const strategy = makeStrategy(config, '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.startApp!(makeCtx(executor, { config }));

    const writeCmd = executor.getHistory()[0].command;
    // Web app's PM2 name equals the namespace (no prefix).
    expect(writeCmd).toContain('api');
    // Worker is namespace-prefixed: two shipnode deployments with a `worker`
    // entry on the same host won't collide because each gets prefixed.
    expect(writeCmd).toContain('api-worker');
  });

  it('uses the custom installCommand on the post-symlink relink (no --prefer-offline appended)', async () => {
    const config = makeConfig({ pkgManager: 'npm', installCommand: 'npm ci --legacy-peer-deps' });
    const strategy = makeStrategy(config, '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.startApp!(makeCtx(executor, { config }));

    const relinkCmd = executor.getHistory()[1].command;
    expect(relinkCmd).toContain('npm ci --legacy-peer-deps');
    expect(relinkCmd).not.toContain('--prefer-offline');
  });

  it('emits the silent legacy-name pm2 delete fallback', async () => {
    const strategy = makeStrategy(makeConfig({ pm2: { name: 'myapp' } }), '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.startApp!(makeCtx(executor));

    const startCmd = executor.getHistory()[2].command;
    expect(startCmd).toContain('pm2 delete "myapp"');
  });

  it('throws DeployError when pnpm reports ERR_PNPM_IGNORED_BUILDS during startApp install', async () => {
    const strategy = makeStrategy(makeConfig({ pkgManager: 'pnpm' }), '/local/project');
    const executor = new FakeRemoteExecutor();

    executor.when(
      (cmd) => cmd.includes('--prefer-offline'),
      {
        stdout: '[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: @prisma/client@6.19.3, bcrypt@5.1.1\nRun "pnpm approve-builds" to pick which dependencies should be allowed to run scripts.',
        stderr: '',
        exitCode: 0,
      },
    );

    await expect(strategy.startApp!(makeCtx(executor))).rejects.toThrow('pnpm approve-builds');
  });

  it('drops the env_file ecosystem entry in favor of a Node dotenv wrapper (ADR-0003)', async () => {
    const strategy = makeStrategy(makeConfig({ envFile: '.env.production' }), '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.startApp!(makeCtx(executor));

    const writeCmd = executor.getHistory()[0].command;
    expect(writeCmd).not.toContain('env_file:');
    expect(writeCmd).toContain(`script: '"'"'bash'"'"',`);
    expect(writeCmd).toContain('shared/.env.production');
    expect(writeCmd).toContain('base64 --decode');
    expect(writeCmd).not.toContain('set -a');
    expect(writeCmd).toContain('base64 --decode');
    expect(writeCmd).toContain('NODE_ENV');
    expect(writeCmd).toContain('3000');
    expect(writeCmd).toContain('exec');
  });

  it('sets PM2 cwd to <remotePath>/current/<appRoot> when appRoot is configured', async () => {
    const config = makeConfig({ appRoot: 'apps/backend' });
    const strategy = makeStrategy(config, '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.startApp!(makeCtx(executor, { config }));

    const writeCmd = executor.getHistory()[0].command;
    // PM2 launches the script from inside the app dir so `pnpm start` reads
    // apps/backend/package.json, not the workspace root.
    expect(writeCmd).toContain('/var/www/app/myapp/current/apps/backend');
    expect(writeCmd).toMatch(/cwd:/);
  });

  it('omits PM2 cwd when no appRoot — single-app layout stays default', async () => {
    const strategy = makeStrategy(makeConfig(), '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.startApp!(makeCtx(executor));

    const writeCmd = executor.getHistory()[0].command;
    expect(writeCmd).not.toMatch(/cwd:/);
  });

  it('wraps worker commands too so workers see the same env as the web app', async () => {
    const config = assembleConfig({
      app: 'backend',
      ssh: { host: '1.2.3.4', user: 'deploy', port: 22 },
      remotePath: '/var/www/app',
      pm2: { apps: [
        { name: 'api', port: 3000 },
        { name: 'worker', command: 'node dist/worker.js --queue=mail' },
      ] },
      envFile: '.env.production',
      pkgManager: 'npm',
    });
    const strategy = makeStrategy(config, '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.startApp!(makeCtx(executor, { config }));

    const writeCmd = executor.getHistory()[0].command;
    expect(writeCmd).toContain('exec node dist/worker.js --queue=mail');
  });

  it('throws DeployError when pnpm reports ERR_PNPM_IGNORED_BUILDS during setupEnvironment', async () => {
    const strategy = makeStrategy(makeConfig({ pkgManager: 'pnpm' }), '/local/project');
    const executor = new FakeRemoteExecutor();

    executor.when(
      (cmd) => cmd.includes('pnpm install'),
      {
        stdout: '[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: @prisma/client@6.19.3\nRun "pnpm approve-builds"',
        stderr: '',
        exitCode: 0,
      },
    );

    await expect(strategy.setupEnvironment!(makeCtx(executor))).rejects.toThrow('pnpm approve-builds');
  });
});

// ── startApp (blue-green / zeroDowntime) ──────────────────────────

describe('BackendStrategy.startApp — blue-green', () => {
  function bgTarget(overrides: Partial<{ color: 'blue' | 'green'; port: number; previousColor: 'blue' | 'green' | null }> = {}) {
    const color = overrides.color ?? 'green';
    return {
      color,
      port: overrides.port ?? 3001,
      previousColor: 'previousColor' in overrides ? overrides.previousColor : 'blue',
      previousPort: 3000,
      bluePort: 3000,
      greenPort: 3001,
    } as const;
  }

  it('writes a coloured web ecosystem on the target port and starts it', async () => {
    const strategy = makeStrategy(makeConfig({ zeroDowntime: true, domain: 'api.example.com' }), '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.startApp!(makeCtx(executor, { deployTarget: bgTarget() }));

    const cmds = executor.getHistory().map((h) => h.command);
    const webEco = cmds.find((c) => c.includes('ecosystem.web.config.cjs') && c.includes('echo'));
    expect(webEco).toContain('myapp-green');
    expect(webEco).toContain('PORT: 3001');

    const start = cmds.find((c) => c.includes('pm2 start') && c.includes('ecosystem.web.config.cjs'));
    expect(start).toBeDefined();
    // reaps any stale same-colour instance before starting
    expect(start).toContain('pm2 delete "myapp-green"');
  });

  it('does not delete the legacy uncoloured process on a non-first deploy', async () => {
    const strategy = makeStrategy(makeConfig({ zeroDowntime: true, domain: 'api.example.com' }), '/local/project');
    const executor = new FakeRemoteExecutor();
    await strategy.startApp!(makeCtx(executor, { deployTarget: bgTarget({ previousColor: 'blue' }) }));

    const start = executor.getHistory().map((h) => h.command).find((c) => c.includes('pm2 start') && c.includes('ecosystem.web.config.cjs'))!;
    expect(start).not.toContain('pm2 delete "myapp"');
  });

  it('keeps the legacy process until traffic has switched, then removes it by exact name', async () => {
    const strategy = makeStrategy(makeConfig({ zeroDowntime: true, domain: 'api.example.com' }), '/local/project');
    const executor = new FakeRemoteExecutor();
    const ctx = makeCtx(executor, { deployTarget: bgTarget({ color: 'green', port: 3001, previousColor: null }) });
    await strategy.startApp!(ctx);

    const start = executor.getHistory().map((h) => h.command).find((c) => c.includes('pm2 start') && c.includes('ecosystem.web.config.cjs'))!;
    expect(start).not.toContain('pm2 delete "myapp"');

    await strategy.afterTrafficSwitch!(ctx);
    const cleanup = executor.getLastCommand()?.command;
    // Must not use `pm2 delete "myapp"` — that matches namespace and kills myapp-green.
    expect(cleanup).not.toMatch(/pm2 delete "myapp"/);
    expect(cleanup).toContain('--arg n "myapp"');
    expect(cleanup).toContain('select(.name == $n)');
    expect(cleanup).toContain('pm2 delete "$id"');
    expect(cleanup).toContain('pm2 save');
  });

  it('reclaims the inactive colour after traffic switches when retention is none', async () => {
    const strategy = makeStrategy(makeConfig({
      zeroDowntime: true,
      domain: 'api.example.com',
      blueGreenRetention: 'none',
    }), '/local/project');
    const executor = new FakeRemoteExecutor();
    const ctx = makeCtx(executor, { deployTarget: bgTarget({ color: 'green', previousColor: 'blue' }) });

    await strategy.afterTrafficSwitch!(ctx);

    const cleanup = executor.getLastCommand()?.command;
    expect(cleanup).toContain('--arg n "myapp-blue"');
    expect(cleanup).toContain('select(.name == $n)');
    expect(cleanup).toContain('pm2 delete "$id"');
    expect(cleanup).toContain('pm2 save');
  });

  it('drains, then reclaims the inactive colour by default (warm)', async () => {
    const strategy = makeStrategy(makeConfig({ zeroDowntime: true, domain: 'api.example.com' }), '/local/project');
    const executor = new FakeRemoteExecutor();
    const ctx = makeCtx(executor, { deployTarget: bgTarget({ color: 'green', previousColor: 'blue' }) });

    await strategy.afterTrafficSwitch!(ctx);

    const cleanup = executor.getLastCommand()?.command;
    // Caddy has stopped sending requests to the old colour; give in-flight ones time to finish.
    expect(cleanup).toMatch(/^sleep 10 && /);
    expect(cleanup).toContain('--arg n "myapp-blue"');
    expect(cleanup).toContain('pm2 delete "$id"');
  });

  it('leaves the previous colour running when retention is rollback', async () => {
    const strategy = makeStrategy(makeConfig({
      zeroDowntime: true,
      domain: 'api.example.com',
      blueGreenRetention: 'rollback',
    }), '/local/project');
    const executor = new FakeRemoteExecutor();
    const ctx = makeCtx(executor, { deployTarget: bgTarget({ color: 'green', previousColor: 'blue' }) });

    await strategy.afterTrafficSwitch!(ctx);

    expect(executor.getHistory()).toHaveLength(0);
  });

  it('keeps workers in a single set written at start, reloaded only in afterHealthy', async () => {
    const config = assembleConfig({
      app: 'backend',
      ssh: { host: '1.2.3.4', user: 'deploy', port: 22 },
      remotePath: '/var/www/app',
      zeroDowntime: true,
      domain: 'api.example.com',
      pm2: { apps: [{ name: 'api', port: 3000 }, { name: 'worker', command: 'node dist/worker.js' }] },
      pkgManager: 'npm',
    });
    const strategy = makeStrategy(config, '/local/project');
    const executor = new FakeRemoteExecutor();
    const ctx = makeCtx(executor, { config, deployTarget: bgTarget({ color: 'green', port: 3001 }) });
    await strategy.startApp!(ctx);

    const cmds = executor.getHistory().map((h) => h.command);
    // web ecosystem holds only the coloured web app
    const webEco = cmds.find((c) => c.includes('ecosystem.web.config.cjs') && c.includes('echo'))!;
    expect(webEco).toContain('api-green');
    expect(webEco).not.toContain('worker');
    // workers ecosystem written during start, but not reloaded yet
    const workersEco = cmds.find((c) => c.includes('ecosystem.workers.config.cjs') && c.includes('echo'))!;
    expect(workersEco).toContain('api-worker');
    const start = cmds.find((c) => c.includes('pm2 start') && c.includes('ecosystem.web.config.cjs'))!;
    expect(start).not.toContain('ecosystem.workers.config.cjs');

    await strategy.afterHealthy!(ctx);
    const afterCmds = executor.getHistory().map((h) => h.command);
    expect(afterCmds.some((c) => c.includes('pm2 reload') && c.includes('ecosystem.workers.config.cjs'))).toBe(true);
  });
});

describe('BackendStrategy — first deploy env', () => {
  const missingRemoteEnv = (executor: FakeRemoteExecutor) =>
    executor.when((c) => c.startsWith('[ -f '), { stdout: '', stderr: '', exitCode: 1 });
  const uploads = (executor: FakeRemoteExecutor) =>
    executor.getHistory().filter((e) => e.command.includes('mv -f "$tmp"')).map((e) => e.command);

  beforeEach(() => vi.stubEnv('CI', ''));
  afterEach(() => vi.unstubAllEnvs());

  it('uploads the local .env when the server has none yet', async () => {
    mockedPathExists.mockResolvedValue(true as never);
    const executor = new FakeRemoteExecutor();
    missingRemoteEnv(executor);
    await makeStrategy(makeConfig(), '/local/project').setupEnvironment!(makeCtx(executor));

    const [upload] = uploads(executor);
    expect(upload).toContain("'/var/www/app/myapp/shared/.env'");
    expect(upload).toContain(Buffer.from('DATABASE_URL=postgres://local\n').toString('base64'));
  });

  it('starts from an empty .env when there is none locally either', async () => {
    const executor = new FakeRemoteExecutor();
    missingRemoteEnv(executor);
    await makeStrategy(makeConfig(), '/local/project').setupEnvironment!(makeCtx(executor));

    const [upload] = uploads(executor);
    expect(upload).toContain("printf '%s' '' | base64 -d");
    expect(upload).toContain("'/var/www/app/myapp/shared/.env'");
  });

  it('leaves a missing custom env file to the preflight — a named file is meant to exist', async () => {
    const config = makeConfig({ envFile: '.env.production' });
    const executor = new FakeRemoteExecutor();
    missingRemoteEnv(executor);
    await makeStrategy(config, '/local/project').setupEnvironment!(makeCtx(executor, { config }));

    expect(uploads(executor)).toEqual([]);
  });

  it('never touches the server env when it already exists', async () => {
    mockedPathExists.mockResolvedValue(true as never);
    const executor = new FakeRemoteExecutor();
    await makeStrategy(makeConfig(), '/local/project').setupEnvironment!(makeCtx(executor));

    expect(uploads(executor)).toEqual([]);
  });

  it('does nothing in CI, where the env belongs to ci env-sync', async () => {
    vi.stubEnv('CI', 'true');
    mockedPathExists.mockResolvedValue(true as never);
    const executor = new FakeRemoteExecutor();
    missingRemoteEnv(executor);
    await makeStrategy(makeConfig(), '/local/project').setupEnvironment!(makeCtx(executor));

    expect(executor.getHistory().some((e) => e.command.startsWith('[ -f '))).toBe(false);
    expect(uploads(executor)).toEqual([]);
  });
});
