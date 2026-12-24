import { describe, expect, it, vi } from 'vitest';
import { applyBalancer } from '../../src/services/balancer.service.js';
import type { RemoteExecutor } from '../../src/domain/remote/executor.js';
import type { ShipnodeApp, ShipnodeConfig, SshConfig } from '../../src/shared/types.js';
import { FakeRemoteExecutor } from '../testing/fake-executor.js';

function balancedApp(): ShipnodeApp {
  return {
    name: 'api',
    appType: 'backend',
    on: ['web-a', 'web-b'],
    domain: 'api.example.com',
    balancer: { on: 'web-a' },
    pm2: { apps: [{ name: 'api', port: 3000 }] },
    healthCheck: { enabled: true, path: '/health', timeout: 30, retries: 3, startupDelay: 3, strict: true },
    envFile: '.env',
    keepReleases: 5,
    zeroDowntime: false,
    blueGreenRetention: 'rollback',
  };
}

function balancedConfig(): ShipnodeConfig {
  return {
    ssh: { host: '203.0.113.10', user: 'deploy', port: 22 },
    servers: {
      'web-a': { host: '203.0.113.10', privateAddress: '10.0.0.1', user: 'deploy', port: 22 },
      'web-b': { host: '203.0.113.11', privateAddress: '10.0.0.2', user: 'deploy', port: 22 },
    },
    remotePath: '/var/www/app',
    nodeVersion: '22',
    apps: [balancedApp()],
  };
}

describe('applyBalancer', () => {
  it('writes the balancer site, validates it, then reloads Caddy on the balancer server', async () => {
    const config = balancedConfig();
    const app = balancedApp();
    const executor = new FakeRemoteExecutor();
    const close = vi.fn();
    const connect = vi.fn(async (_ssh: SshConfig): Promise<{ executor: RemoteExecutor; close: () => void }> => ({
      executor,
      close,
    }));

    await applyBalancer(config, app, connect);

    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledWith(config.servers['web-a']);

    const commands = executor.getHistory().map((entry) => entry.command);
    expect(commands).toHaveLength(5);
    expect(commands[0]).toContain('/etc/caddy/conf.d/api-balancer.caddy');
    expect(commands[0]).toContain('reverse_proxy shipnode-api-1:8480 shipnode-api-2:8480 {');
    // The slots are mapped to the replicas in /etc/hosts before Caddy loads the site.
    expect(commands[1]).toContain("sed -n '/^# shipnode-balancer api begin$/");
    expect(commands[2]).toContain("'127.0.0.1 shipnode-api-1' '10.0.0.2 shipnode-api-2'");
    expect(commands[3]).toContain('sudo -u caddy caddy validate');
    expect(commands[4]).toContain('systemctl reload caddy');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes the connection when a command fails', async () => {
    const config = balancedConfig();
    const app = balancedApp();
    const executor = new FakeRemoteExecutor().when(
      (command) => command.includes('caddy validate'),
      { stdout: '', stderr: 'invalid config', exitCode: 1 },
    );
    const close = vi.fn();
    const connect = vi.fn(async (_ssh: SshConfig): Promise<{ executor: RemoteExecutor; close: () => void }> => ({
      executor,
      close,
    }));

    await expect(applyBalancer(config, app, connect)).rejects.toThrow('invalid config');
    expect(close).toHaveBeenCalledTimes(1);
    expect(executor.getHistory().some((entry) => entry.command.includes('systemctl reload caddy'))).toBe(false);
  });

  it('writes the project header at the top of the balancer file', async () => {
    const config = { ...balancedConfig(), project: 'shop' };
    const app = balancedApp();
    const executor = new FakeRemoteExecutor();
    const connect = vi.fn(async (_ssh: SshConfig): Promise<{ executor: RemoteExecutor; close: () => void }> => ({
      executor,
      close: vi.fn(),
    }));

    await applyBalancer(config, app, connect);

    const commands = executor.getHistory().map((entry) => entry.command);
    expect(commands[0]).toContain("echo '# shipnode project: shop\napi.example.com {");
  });

  it('ignores an unsafe project name in the balancer header', async () => {
    const config = { ...balancedConfig(), project: 'bad;name' };
    const app = balancedApp();
    const executor = new FakeRemoteExecutor();
    const connect = vi.fn(async (_ssh: SshConfig): Promise<{ executor: RemoteExecutor; close: () => void }> => ({
      executor,
      close: vi.fn(),
    }));

    await applyBalancer(config, app, connect);

    const commands = executor.getHistory().map((entry) => entry.command);
    expect(commands[0]).not.toContain('# shipnode project:');
  });

  it('opens no connection when the app has no balancer', async () => {
    const config = balancedConfig();
    const app: ShipnodeApp = { ...balancedApp(), balancer: undefined };
    const connect = vi.fn();

    await applyBalancer(config, app, connect);

    expect(connect).not.toHaveBeenCalled();
  });

  it('throws naming the app and server when the balancer server is missing', async () => {
    const config = balancedConfig();
    const app: ShipnodeApp = { ...balancedApp(), balancer: { on: 'missing' } };
    const connect = vi.fn();

    await expect(applyBalancer(config, app, connect)).rejects.toThrow('api');
    await expect(applyBalancer(config, app, connect)).rejects.toThrow('missing');
    expect(connect).not.toHaveBeenCalled();
  });
});
