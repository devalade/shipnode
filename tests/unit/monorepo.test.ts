import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assembleConfig, type AssembleInput } from '../../src/config/assembly.js';
import { BackendStrategy } from '../../src/domain/deploy/backend-strategy.js';
import { FrontendStrategy } from '../../src/domain/deploy/frontend-strategy.js';
import type { StrategyContext } from '../../src/domain/deploy/strategy.js';
import { detectPkgManager } from '../../src/domain/framework/detector.js';
import {
  detectWorkspaceTool,
  filteredBuildCommand,
  resolveFilteredBuildCommand,
} from '../../src/domain/framework/monorepo.js';
import { buildDeployPlan, resolveBuildCommands } from '../../src/domain/plan.js';
import { releaseCopyArgs } from '../../src/infrastructure/ssh/rsync.js';
import type { ShipnodeConfig } from '../../src/shared/types.js';
import { FakeRemoteExecutor } from '../testing/fake-executor.js';
import { FakeFileTransport } from '../testing/fake-transport.js';

vi.mock('execa', () => ({
  execa: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
}));

const { execa } = await import('execa');
const mockedExeca = vi.mocked(execa);

const tempDirs: string[] = [];

async function tempRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'shipnode-monorepo-'));
  tempDirs.push(dir);
  return dir;
}

async function writeRepoFile(root: string, relativePath: string, content: string): Promise<void> {
  const target = join(root, relativePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}

function backendConfig(overrides: Partial<AssembleInput> = {}): ShipnodeConfig {
  return assembleConfig({
    app: 'backend',
    ssh: { host: '1.2.3.4', user: 'deploy', port: 22 },
    remotePath: '/var/www/app',
    pm2: { name: 'api' },
    backend: { port: 3000 },
    keepReleases: 5,
    healthCheck: { enabled: false, path: '/health', timeout: 30, retries: 3, startupDelay: 0 },
    envFile: '.env',
    nodeVersion: '22',
    ...overrides,
  });
}

function frontendConfig(overrides: Partial<AssembleInput> = {}): ShipnodeConfig {
  return assembleConfig({
    app: 'frontend',
    ssh: { host: '1.2.3.4', user: 'deploy', port: 22 },
    remotePath: '/var/www/app',
    keepReleases: 5,
    healthCheck: { enabled: false, path: '/health', timeout: 30, retries: 3, startupDelay: 0 },
    envFile: '.env',
    nodeVersion: '22',
    ...overrides,
  });
}

function firstApp(config: ShipnodeConfig) {
  const app = config.apps[0];
  if (app === undefined) throw new Error('test config has no apps');
  return app;
}

function strategyContext(
  config: ShipnodeConfig,
  overrides: Partial<StrategyContext> = {},
): StrategyContext {
  return {
    config,
    app: firstApp(config),
    executor: new FakeRemoteExecutor(),
    transport: new FakeFileTransport(),
    workDir: '/var/www/app/releases/abc',
    cwd: '/local/project',
    skipBuild: false,
    ...overrides,
  };
}

function execaCall(index: number): { cmd: string; args: string[] } {
  const call = mockedExeca.mock.calls[index];
  if (call === undefined) throw new Error(`missing execa call ${index}`);
  return { cmd: call[0], args: Array.from(call[1]) };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedExeca.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
});

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('detectPkgManager monorepo walk-up', () => {
  it('finds a root pnpm lock file when called from an app directory', async () => {
    const repo = await tempRepo();
    await writeRepoFile(repo, 'pnpm-lock.yaml', 'lockfileVersion: 9\n');
    await mkdir(join(repo, 'apps', 'web'), { recursive: true });

    await expect(detectPkgManager(join(repo, 'apps', 'web'))).resolves.toBe('pnpm');
  });

  it('stops walking at .git or pnpm-workspace.yaml', async () => {
    const outer = await tempRepo();
    await writeRepoFile(outer, 'pnpm-lock.yaml', 'lockfileVersion: 9\n');
    const repoWithGit = join(outer, 'git-repo');
    await writeRepoFile(repoWithGit, '.git', 'gitdir: elsewhere\n');
    await mkdir(join(repoWithGit, 'apps', 'web'), { recursive: true });
    await expect(detectPkgManager(join(repoWithGit, 'apps', 'web'))).resolves.toBeNull();

    const repoWithWorkspace = join(outer, 'pnpm-repo');
    await writeRepoFile(repoWithWorkspace, 'pnpm-workspace.yaml', 'packages:\n  - apps/*\n');
    await mkdir(join(repoWithWorkspace, 'apps', 'web'), { recursive: true });
    await expect(detectPkgManager(join(repoWithWorkspace, 'apps', 'web'))).resolves.toBeNull();
  });
});

describe('detectWorkspaceTool', () => {
  it('detects turbo.json and nx.json', async () => {
    const turboRepo = await tempRepo();
    await writeRepoFile(turboRepo, 'turbo.json', '{}');
    await expect(detectWorkspaceTool(turboRepo)).resolves.toBe('turbo');

    const nxRepo = await tempRepo();
    await writeRepoFile(nxRepo, 'nx.json', '{}');
    await expect(detectWorkspaceTool(nxRepo)).resolves.toBe('nx');
  });

  it('detects pnpm-workspace.yaml', async () => {
    const repo = await tempRepo();
    await writeRepoFile(repo, 'pnpm-workspace.yaml', 'packages:\n  - apps/*\n');
    await expect(detectWorkspaceTool(repo)).resolves.toBe('pnpm');
  });

  it('detects package.json workspaces with the lock file manager', async () => {
    const repo = await tempRepo();
    await writeRepoFile(repo, 'package.json', JSON.stringify({ workspaces: ['apps/*'] }));
    await writeRepoFile(repo, 'yarn.lock', '');
    await expect(detectWorkspaceTool(repo)).resolves.toBe('yarn');
  });

  it('returns null for a non-workspace repo', async () => {
    const repo = await tempRepo();
    await writeRepoFile(repo, 'package.json', JSON.stringify({ name: 'single' }));
    await expect(detectWorkspaceTool(repo)).resolves.toBeNull();
  });
});

describe('filteredBuildCommand', () => {
  it('renders a filtered command for every workspace tool and package manager', () => {
    expect(filteredBuildCommand('turbo', 'pnpm', '@acme/web', 'apps/web'))
      .toBe('pnpm exec turbo run build --filter=@acme/web');
    expect(filteredBuildCommand('turbo', 'npm', '@acme/web', 'apps/web'))
      .toBe('npx turbo run build --filter=@acme/web');
    expect(filteredBuildCommand('turbo', 'yarn', '@acme/web', 'apps/web'))
      .toBe('yarn turbo run build --filter=@acme/web');
    expect(filteredBuildCommand('turbo', 'bun', '@acme/web', 'apps/web'))
      .toBe('bunx turbo run build --filter=@acme/web');
    expect(filteredBuildCommand('nx', 'pnpm', '@acme/web', 'apps/web'))
      .toBe('pnpm exec nx run @acme/web:build');
    expect(filteredBuildCommand('pnpm', 'pnpm', '@acme/web', 'apps/web'))
      .toBe('pnpm --filter "@acme/web..." run build');
    expect(filteredBuildCommand('npm', 'npm', '@acme/web', 'apps/web'))
      .toBe('npm run build --workspace apps/web --if-present');
    expect(filteredBuildCommand('yarn', 'yarn', '@acme/web', 'apps/web'))
      .toBe('yarn workspace @acme/web run build');
    expect(filteredBuildCommand('bun', 'bun', '@acme/web', 'apps/web'))
      .toBe('bun run --filter @acme/web build');
  });

  it('reads the package name from appRoot and falls back when it is absent', async () => {
    const repo = await tempRepo();
    await writeRepoFile(repo, 'turbo.json', '{}');
    await writeRepoFile(repo, 'apps/api/package.json', JSON.stringify({ name: '@acme/api' }));

    await expect(resolveFilteredBuildCommand(repo, 'apps/api', 'pnpm'))
      .resolves.toBe('pnpm exec turbo run build --filter=@acme/api');

    const unnamed = await tempRepo();
    await writeRepoFile(unnamed, 'turbo.json', '{}');
    await writeRepoFile(unnamed, 'apps/api/package.json', JSON.stringify({ scripts: { build: 'tsc' } }));
    await expect(resolveFilteredBuildCommand(unnamed, 'apps/api', 'pnpm')).resolves.toBeNull();
  });
});

describe('releaseCopyArgs siblings', () => {
  it('adds sibling copy-dest dirs alongside the previous release copy-dest', () => {
    expect(releaseCopyArgs(true, ['admin'])).toEqual([
      '--checksum',
      '--copy-dest=../../current',
      '--copy-dest=../../../admin/current',
    ]);
    expect(releaseCopyArgs(false, ['admin'])).toEqual([
      '--checksum',
      '--copy-dest=../../../admin/current',
    ]);
  });

  it('caps sibling copy-dest dirs at 19', () => {
    const siblings = Array.from({ length: 25 }, (_, index) => `app-${index}`);
    const args = releaseCopyArgs(false, siblings);
    expect(args).toHaveLength(20);
    expect(args[19]).toBe('--copy-dest=../../../app-18/current');
  });
});

describe('monorepo build strategies', () => {
  it('runs the filtered remote build for a backend appRoot', async () => {
    const repo = await tempRepo();
    await writeRepoFile(repo, 'turbo.json', '{}');
    await writeRepoFile(repo, 'apps/api/package.json', JSON.stringify({
      name: '@acme/api',
      scripts: { build: 'tsc' },
    }));

    const config = backendConfig({ appRoot: 'apps/api', pkgManager: 'pnpm' });
    const executor = new FakeRemoteExecutor();
    const strategy = new BackendStrategy(config, firstApp(config), repo);

    await strategy.setupEnvironment!(strategyContext(config, { executor, cwd: repo }));

    const command = executor.getLastCommand()?.command ?? '';
    expect(command).toContain('pnpm install');
    expect(command).toContain('pnpm exec turbo run build --filter=@acme/api');
    expect(command).toContain("'apps/api/package.json'");
  });

  it('passes sibling app copy-dest dirs on a backend transfer', async () => {
    const base = backendConfig();
    const first = firstApp(base);
    const config: ShipnodeConfig = {
      ...base,
      ssh: { host: '1.2.3.4', user: 'deploy', port: 22 },
      servers: {
        web: { host: '1.2.3.4', user: 'deploy', port: 22 },
        data: { host: '2.2.2.2', user: 'deploy', port: 22 },
      },
      apps: [
        { ...first, name: 'api', on: 'web' },
        { ...first, name: 'admin', on: 'web', pm2: { apps: [{ name: 'admin', port: 3001 }] } },
        { ...first, name: 'worker', on: 'data' },
      ],
    };
    const strategy = new BackendStrategy(config, firstApp(config), '/local/project');
    const transport = new FakeFileTransport();

    await strategy.stage(strategyContext(config, { transport }));

    const copyDests = transport.lastRequest()?.copyDests ?? [];
    expect(copyDests).toContain('../../../admin/current');
    expect(copyDests).not.toContain('../../../api/current');
    expect(copyDests).not.toContain('../../../worker/current');
  });

  it('builds a frontend appRoot from the repo root with the walked-up tool', async () => {
    const repo = await tempRepo();
    await writeRepoFile(repo, 'pnpm-lock.yaml', 'lockfileVersion: 9\n');
    await writeRepoFile(repo, 'pnpm-workspace.yaml', 'packages:\n  - apps/*\n');
    await writeRepoFile(repo, 'apps/web/package.json', JSON.stringify({
      name: '@acme/web',
      scripts: { build: 'vite build' },
    }));
    await mkdir(join(repo, 'apps', 'web', 'dist'), { recursive: true });
    await mkdir(join(repo, 'dist'), { recursive: true });

    const config = frontendConfig({ appRoot: 'apps/web' });
    const strategy = new FrontendStrategy(config, firstApp(config), repo);
    const transport = new FakeFileTransport();

    await strategy.stage(strategyContext(config, { cwd: repo, skipBuild: false, transport }));

    const build = execaCall(0);
    expect(build.cmd).toBe('sh');
    expect(build.args).toEqual(['-c', 'pnpm --filter "@acme/web..." run build']);

    expect(transport.lastRequest()?.sources[0]).toBe(`${repo}/apps/web/dist/`);
  });

  it('treats frontend buildDir as relative to appRoot', async () => {
    const repo = await tempRepo();
    await writeRepoFile(repo, 'turbo.json', '{}');
    await writeRepoFile(repo, 'apps/web/package.json', JSON.stringify({ name: '@acme/web' }));

    const config = frontendConfig({ appRoot: 'apps/web', buildDir: 'out', pkgManager: 'npm' });
    const strategy = new FrontendStrategy(config, firstApp(config), repo);
    const transport = new FakeFileTransport();

    await strategy.stage(strategyContext(config, { cwd: repo, skipBuild: true, transport }));

    expect(transport.lastRequest()?.sources[0]).toBe(`${repo}/apps/web/out/`);
  });

  it('passes sibling app copy-dest dirs on a frontend transfer', async () => {
    const base = frontendConfig();
    const first = firstApp(base);
    const config: ShipnodeConfig = {
      ...base,
      ssh: { host: '1.2.3.4', user: 'deploy', port: 22 },
      servers: { web: { host: '1.2.3.4', user: 'deploy', port: 22 } },
      apps: [
        { ...first, name: 'site', on: 'web' },
        { ...first, name: 'docs', on: 'web' },
      ],
    };
    const strategy = new FrontendStrategy(config, firstApp(config), '/local/project');
    const transport = new FakeFileTransport();

    await strategy.stage(strategyContext(config, { skipBuild: true, transport }));

    expect(transport.lastRequest()?.copyDests).toContain('../../../docs/current');
  });
});

describe('monorepo plan build commands', () => {
  it('shows the filtered command on the plan build row', async () => {
    const repo = await tempRepo();
    await writeRepoFile(repo, 'turbo.json', '{}');
    await writeRepoFile(repo, 'apps/api/package.json', JSON.stringify({ name: '@acme/api' }));

    const config = backendConfig({ appRoot: 'apps/api', pkgManager: 'pnpm' });
    const buildCommands = await resolveBuildCommands(config, repo);
    const result = buildDeployPlan(config, { skipBuild: false, buildCommands });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    const app = result.value.apps[0];
    expect(app?.build.command).toBe('pnpm exec turbo run build --filter=@acme/api');
  });

  it('shows the root build command when no workspace tool is detected', async () => {
    const repo = await tempRepo();
    const config = backendConfig({ pkgManager: 'pnpm' });
    const buildCommands = await resolveBuildCommands(config, repo);
    const result = buildDeployPlan(config, { skipBuild: false, buildCommands });

    expect(result.isOk()).toBe(true);
    if (result.isErr()) return;
    expect(result.value.apps[0]?.build.command).toBe('pnpm build');
  });
});
