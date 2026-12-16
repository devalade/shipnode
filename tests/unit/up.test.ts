import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cmdInit } from '../../src/cli/commands/init.js';

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  setup: vi.fn(),
  deploy: vi.fn(),
  identity: vi.fn(),
}));
vi.mock('@clack/prompts', () => ({ confirm: mocks.confirm }));
vi.mock('../../src/cli/ui.js', () => ({ ui: { warn: vi.fn(), success: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/infrastructure/ssh/connection.js', () => ({ defaultIdentityFile: mocks.identity }));
vi.mock('../../src/cli/commands/setup.js', () => ({ cmdSetup: mocks.setup }));
vi.mock('../../src/cli/commands/deploy.js', () => ({ cmdDeploy: mocks.deploy }));

let cwd: string;
const opts = { firstDeploy: true, nonInteractive: true, host: 'example.org' };
const originalExitCode = process.exitCode;

beforeEach(async () => {
  vi.clearAllMocks();
  cwd = await mkdtemp(join(tmpdir(), 'shipnode-up-'));
  await writeFile(join(cwd, 'package.json'), '{"name":"sample","dependencies":{"express":"5"}}');
  mocks.identity.mockReturnValue(join(cwd, 'key'));
  await writeFile(join(cwd, 'key.pub'), 'test');
  mocks.confirm.mockResolvedValue(true);
});

afterEach(async () => {
  process.exitCode = originalExitCode;
  await rm(cwd, { recursive: true, force: true });
});

it('creates a config and finishes setup before deploying', async () => {
  await cmdInit(cwd, opts);
  expect(await readFile(join(cwd, 'shipnode.config.ts'), 'utf8')).toContain(opts.host);
  expect(mocks.setup).toHaveBeenCalledWith(cwd, { firstDeployKey: join(cwd, 'key') });
  expect(mocks.deploy).toHaveBeenCalledWith(cwd, {});
  expect(mocks.setup.mock.invocationCallOrder[0]).toBeLessThan(mocks.deploy.mock.invocationCallOrder[0]);
});

it('leaves the project untouched when declined', async () => {
  mocks.confirm.mockResolvedValue(false);
  await cmdInit(cwd, opts);
  await expect(readFile(join(cwd, 'shipnode.config.ts'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(mocks.setup).not.toHaveBeenCalled();
  expect(mocks.deploy).not.toHaveBeenCalled();
});

it('never deploys an existing config to an unintended target', async () => {
  await writeFile(join(cwd, 'shipnode.config.ts'), 'existing');
  await cmdInit(cwd, opts);
  expect(process.exitCode).toBe(1);
  expect(mocks.setup).not.toHaveBeenCalled();
  expect(mocks.deploy).not.toHaveBeenCalled();
});

it('stops if setup fails', async () => {
  mocks.setup.mockRejectedValueOnce(new Error('failed'));
  await expect(cmdInit(cwd, opts)).rejects.toThrow('failed');
  expect(mocks.deploy).not.toHaveBeenCalled();
});
