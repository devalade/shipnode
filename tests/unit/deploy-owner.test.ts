import { describe, expect, it } from 'vitest';
import { assertDeployUserOwnsPath } from '../../src/domain/release/manager.js';
import type { RemoteExecutor } from '../../src/domain/remote/executor.js';

const answering = (stdout: string) => {
  const commands: string[] = [];
  const executor = {
    exec: (command: string) => {
      commands.push(command);
      return Promise.resolve({ stdout, stderr: '', exitCode: 0 });
    },
  } as unknown as RemoteExecutor;
  return { executor, commands };
};

describe('assertDeployUserOwnsPath', () => {
  it('refuses a root deploy into a folder that belongs to the deploy user', async () => {
    const { executor, commands } = answering('deploy\n');
    await expect(assertDeployUserOwnsPath(executor, '/var/www/shop')).rejects.toThrow(
      "/var/www/shop belongs to 'deploy', but this deploy is connecting as root. Set the server's SSH user to 'deploy' and deploy again.",
    );
    expect(commands[0]).toContain('"$(id -u)" = 0');
  });

  it('lets root deploy into its own folder', async () => {
    await expect(assertDeployUserOwnsPath(answering('root\n').executor, '/var/www/shop')).resolves.toBeUndefined();
  });

  it('passes when the connection is not root or the folder does not exist yet', async () => {
    await expect(assertDeployUserOwnsPath(answering('').executor, '/var/www/shop')).resolves.toBeUndefined();
  });
});
