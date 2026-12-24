import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DeployLock } from '../../src/domain/release/manager.js';
import type { RemoteExecutor } from '../../src/domain/remote/executor.js';

/** Runs the lock's real shell on this machine instead of over SSH. */
const localShell = {
  exec: (command: string) =>
    new Promise((resolve) => {
      execFile('bash', ['-c', command], (error, stdout, stderr) => {
        resolve({ stdout: stdout.trim(), stderr: stderr.trim(), exitCode: error === null ? 0 : 1 });
      });
    }),
} as unknown as RemoteExecutor;

describe('DeployLock', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'shipnode-lock-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // The lock reads its age with GNU stat, as the servers have; macOS has another stat.
  it.skipIf(process.platform !== 'linux')('takes the lock, refuses a second deploy, and frees it on release', async () => {
    const lock = new DeployLock(localShell, dir);
    await lock.acquire();
    await expect(new DeployLock(localShell, dir).acquire()).rejects.toThrow(/already in progress/);
    await lock.release();
    await expect(new DeployLock(localShell, dir).acquire()).resolves.toBeUndefined();
  });

  it('says to run setup when the project folder cannot be created', async () => {
    // A file where the folder should go: mkdir fails, as it does for a
    // deploy user without rights on /var/www.
    await writeFile(join(dir, 'blocked'), '');
    const lock = new DeployLock(localShell, join(dir, 'blocked', 'project'));
    const failure = lock.acquire();
    await expect(failure).rejects.toThrow(/shipnode setup/);
    await expect(failure).rejects.not.toThrow(/already in progress/);
  });
});
