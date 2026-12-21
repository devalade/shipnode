import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShipnodeApp, ShipnodeConfig } from '../../src/shared/types.js';
import { FakeRemoteExecutor } from '../testing/fake-executor.js';

const mocks = vi.hoisted(() => ({
  runRemoteCommandForTargets: vi.fn(),
  confirm: vi.fn(),
  ui: {
    heading: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../../src/cli/runner.js', () => ({
  runRemoteCommandForTargets: mocks.runRemoteCommandForTargets,
}));
vi.mock('../../src/cli/prompt.js', () => ({
  confirm: mocks.confirm,
}));
vi.mock('../../src/cli/ui.js', () => ({ ui: mocks.ui }));

const { cmdPrune } = await import('../../src/cli/commands/prune.js');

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

function workspace(): ShipnodeConfig {
  const ssh = { host: '10.0.0.1', user: 'deploy', port: 22 };
  return {
    ssh,
    servers: { web: ssh },
    remotePath: '/var/www/shop',
    nodeVersion: '22',
    project: 'shop',
    apps: [makeApp({ name: 'kept', on: 'web' })],
    accessories: {},
  };
}

function fakeExecutor(appMarker: string): FakeRemoteExecutor {
  return new FakeRemoteExecutor()
    .when((command) => command.includes('/var/www/shop') && command.includes('releases'), {
      stdout: `APP\tapi\t${appMarker}\n`,
      stderr: '',
      exitCode: 0,
    })
    .when((command) => command.includes('pm2 jlist'), {
      stdout: JSON.stringify([{ name: 'api', pm2_env: { pm_cwd: '/var/www/shop/api/current' } }]),
      stderr: '',
      exitCode: 0,
    });
}

let logSpy: ReturnType<typeof vi.spyOn>;
let stdoutSpy: ReturnType<typeof vi.spyOn>;
let output: string;
const originalExitCode = process.exitCode;

let currentExecutor: FakeRemoteExecutor;

beforeEach(() => {
  vi.clearAllMocks();
  output = '';
  const config = workspace();
  mocks.runRemoteCommandForTargets.mockImplementation(async (
    _cwd: string,
    command: (ctx: {
      config: ShipnodeConfig;
      workspace: ShipnodeConfig;
      executor: FakeRemoteExecutor;
      serverName: string;
      ssh: ShipnodeConfig['ssh'];
    }) => Promise<void>,
  ) => {
    await command({
      config,
      workspace: config,
      executor: currentExecutor,
      serverName: 'web',
      ssh: config.ssh,
    });
  });
  logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    output += `${args.map(String).join(' ')}\n`;
  });
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    output += String(chunk);
    return true;
  });
});

afterEach(() => {
  logSpy.mockRestore();
  stdoutSpy.mockRestore();
  process.exitCode = originalExitCode;
});

describe('cmdPrune', () => {
  it('prints the plan and removes nothing without a TTY unless --yes is passed', async () => {
    currentExecutor = fakeExecutor('shop');
    await cmdPrune(process.cwd(), { config: 'shipnode.config.ts' });

    expect(mocks.ui.heading).toHaveBeenCalledWith('web');
    expect(mocks.ui.heading).toHaveBeenCalledWith('Remove');
    expect(output).toContain('app api');
    expect(output).toContain('Nothing removed. Run again with --yes to remove.');
    expect(currentExecutor.getHistory().some((entry) => entry.command.includes('rm -rf'))).toBe(false);
    expect(mocks.runRemoteCommandForTargets).toHaveBeenCalledWith(
      process.cwd(),
      expect.any(Function),
      {
        includeEmpty: true,
        serverName: undefined,
        secrets: 'optional',
        configPath: 'shipnode.config.ts',
      },
    );
  });

  it('applies with --yes and reports removed items', async () => {
    currentExecutor = fakeExecutor('shop');
    await cmdPrune(process.cwd(), { yes: true });

    expect(currentExecutor.getHistory().map((entry) => entry.command)).toContain("sudo rm -rf '/var/www/shop/api'");
    expect(mocks.ui.success).toHaveBeenCalledWith("Removed app 'api'");
    expect(process.exitCode).not.toBe(1);
  });

  it('prints one JSON document and removes nothing with --json', async () => {
    currentExecutor = fakeExecutor('shop');
    await cmdPrune(process.cwd(), { json: true, yes: true });

    const parsed: unknown = JSON.parse(output);
    expect(parsed).toEqual({
      servers: [{
        server: 'web',
        remove: [{
          kind: 'app',
          name: 'api',
          ownership: 'mine',
          path: '/var/www/shop/api',
          processes: ['api'],
        }],
        unmarked: [],
        skipped: [],
      }],
    });
    expect(currentExecutor.getHistory().some((entry) => entry.command.includes('rm -rf'))).toBe(false);
  });

  it('asks in a TTY and applies only when confirmed', async () => {
    currentExecutor = fakeExecutor('shop');
    const descriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    mocks.confirm.mockResolvedValueOnce(false);
    try {
      await cmdPrune(process.cwd(), {});
      expect(currentExecutor.getHistory().some((entry) => entry.command.includes('rm -rf'))).toBe(false);

      mocks.confirm.mockResolvedValueOnce(true);
      await cmdPrune(process.cwd(), {});
      expect(currentExecutor.getHistory().some((entry) => entry.command.includes('rm -rf'))).toBe(true);
    } finally {
      if (descriptor === undefined) {
        Reflect.deleteProperty(process.stdin, 'isTTY');
      } else {
        Object.defineProperty(process.stdin, 'isTTY', descriptor);
      }
    }
  });

  it('exits 1 when an applied item fails', async () => {
    currentExecutor = fakeExecutor('shop').when(
      (command) => command.includes('rm -rf'),
      { stdout: '', stderr: 'permission denied', exitCode: 1 },
    );
    await cmdPrune(process.cwd(), { yes: true });

    expect(process.exitCode).toBe(1);
    expect(mocks.ui.error).toHaveBeenCalled();
  });

  it('says nothing to prune when nothing is found', async () => {
    currentExecutor = new FakeRemoteExecutor();
    await cmdPrune(process.cwd(), {});

    expect(output).toContain('Nothing to prune on web');
  });
});
