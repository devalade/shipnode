import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { assembleConfig } from '../../src/config/assembly.js';
import { connectFleet, planObserveHosts } from '../../src/cli/observe.js';

const ssh = vi.hoisted(() => ({
  connect: vi.fn(),
  disconnect: vi.fn(),
  isConnected: vi.fn(),
  exec: vi.fn(),
}));
vi.mock('../../src/infrastructure/ssh/connection.js', () => ({
  SshConnection: class {
    connect = ssh.connect;
    disconnect = ssh.disconnect;
    isConnected = ssh.isConnected;
    exec = ssh.exec;
  },
}));

const config = assembleConfig({
  ssh: { host: 'example.org', user: 'deploy', port: 22 },
  remotePath: '/var/www/site',
  app: 'frontend',
});
async function open(reconnect = true) {
  const plan = planObserveHosts(config);
  if (plan.isErr()) {
    throw plan.error;
  }
  const fleet = await connectFleet(config, plan.value, { reconnect });
  const [target] = fleet.targets;
  return { host: fleet.hosts[0], poll: () => target.observer.collect({ apps: target.apps }), close: fleet.close };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  ssh.isConnected.mockReturnValue(true);
  ssh.exec.mockResolvedValue({ stdout: '@@SHIPNODE:sys@@\ncores:2', stderr: '', exitCode: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

it('backs off on startup failure and restores the same host for actions and logs', async () => {
  ssh.connect.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('still offline'));
  const { host, poll, close } = await open();
  expect((await poll()).error).toContain('offline');
  expect(ssh.connect).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1000);
  await poll();
  vi.advanceTimersByTime(1999);
  await poll();
  expect(ssh.connect).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(1);
  await poll();
  expect((await poll()).error).toBeUndefined();
  expect(host.executor).not.toBeNull();
  expect(host.error).toBeUndefined();
  close();
  expect(host.executor).toBeNull();
});

it('does not block polling or duplicate handshakes when a live connection drops', async () => {
  const { host, poll, close } = await open();
  const pending = Promise.withResolvers<void>();
  ssh.connect.mockReturnValueOnce(pending.promise);
  ssh.isConnected.mockReturnValueOnce(false);
  expect((await poll()).error).toContain('lost');
  expect(host.executor).toBeNull();
  await poll();
  expect(ssh.connect).toHaveBeenCalledTimes(2);
  pending.resolve();
  await pending.promise;
  expect((await poll()).error).toBeUndefined();
  expect(host.generation).toBe(2);
  close();
});

it('cannot resurrect a closed fleet after a late connection', async () => {
  const { host, poll, close } = await open();
  const pending = Promise.withResolvers<void>();
  ssh.connect.mockReturnValueOnce(pending.promise);
  ssh.isConnected.mockReturnValueOnce(false);
  await poll();
  close();
  pending.resolve();
  await pending.promise;
  expect(host.executor).toBeNull();
  expect(ssh.disconnect).toHaveBeenCalled();
});

it('keeps snapshots single-attempt', async () => {
  ssh.connect.mockRejectedValueOnce(new Error('offline'));
  const { poll, close } = await open(false);
  vi.advanceTimersByTime(60000);
  expect((await poll()).error).toContain('offline');
  expect(ssh.connect).toHaveBeenCalledTimes(1);
  close();
});
