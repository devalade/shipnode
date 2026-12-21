import { describe, expect, it, vi } from 'vitest';
import { RemoteExecutor } from '../../src/domain/remote/executor.js';
import { applyFirewall } from '../../src/services/firewall.service.js';
import type { ExecResult, ShipnodeConfig } from '../../src/shared/types.js';

vi.mock('../../src/domain/networking.js', () => ({ fleetFirewallRules: () => [] }));

class FakeExecutor extends RemoteExecutor {
  readonly commands: string[] = [];

  constructor(private answer: (command: string) => Partial<ExecResult> = () => ({})) {
    super();
  }

  exec(command: string): Promise<ExecResult> {
    this.commands.push(command);
    return Promise.resolve({ stdout: '', stderr: '', exitCode: 0, ...this.answer(command) });
  }
}

const workspace = {} as ShipnodeConfig;
const ran = (executor: FakeExecutor, part: string): boolean => executor.commands.some((command) => command.includes(part));

describe('applyFirewall', () => {
  it('does not enable ufw when allowing ssh fails', async () => {
    const executor = new FakeExecutor((command) =>
      command.includes('ufw allow ssh') ? { exitCode: 1, stderr: 'refused' } : {});

    const outcome = await applyFirewall(executor, workspace, 'web-1');

    expect(ran(executor, 'ufw --force enable')).toBe(false);
    expect(outcome.failures).toHaveLength(1);
    expect(outcome.summary).toContain('not enabled');
  });

  it('installs ufw when it is missing, then enables it', async () => {
    const executor = new FakeExecutor((command) =>
      command.includes('NOT_INSTALLED') ? { stdout: 'NOT_INSTALLED\n' } : {});

    await applyFirewall(executor, workspace, 'web-1');

    expect(ran(executor, 'apt-get install -y ufw')).toBe(true);
    expect(ran(executor, 'ufw --force enable')).toBe(true);
  });

  it('stops when the install fails', async () => {
    const executor = new FakeExecutor((command) => {
      if (command.includes('NOT_INSTALLED')) {
        return { stdout: 'NOT_INSTALLED\n' };
      }
      return command.includes('apt-get') ? { exitCode: 100, stderr: 'no package' } : {};
    });

    await expect(applyFirewall(executor, workspace, 'web-1')).rejects.toThrow('could not install ufw: no package');
    expect(ran(executor, 'ufw default')).toBe(false);
  });
});
