import { describe, expect, it } from 'vitest';
import { applyPrune, removeSiteCommand } from '../../src/domain/prune/apply.js';
import type { PrunePlan } from '../../src/domain/prune/plan.js';
import { runPrune } from '../../src/domain/prune/run.js';
import type { ShipnodeConfig } from '../../src/shared/types.js';
import { FakeRemoteExecutor } from '../testing/fake-executor.js';
import { reloadCaddyCommand } from '../../src/services/caddy.service.js';

const MISE = 'export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"';

function config(overrides: Partial<ShipnodeConfig> = {}): ShipnodeConfig {
  return {
    ssh: { host: '10.0.0.1', user: 'deploy', port: 22 },
    servers: { web: { host: '10.0.0.1', user: 'deploy', port: 22 } },
    remotePath: '/var/www/shop',
    nodeVersion: '22',
    project: 'shop',
    apps: [],
    accessories: {},
    ...overrides,
  };
}

describe('applyPrune', () => {
  it('removes only plan.remove in app, balancer, accessory, caddy order', async () => {
    const executor = new FakeRemoteExecutor().when(
      (command) => command.includes('test -e') && command.includes('api-balancer.caddy'),
      { stdout: 'REMOVED\n', stderr: '', exitCode: 0 },
    );
    const plan: PrunePlan = {
      remove: [
        {
          kind: 'accessory',
          name: 'redis',
          ownership: 'mine',
          containerName: 'shipnode-redis',
        },
        {
          kind: 'balancer',
          name: 'api-balancer.caddy',
          ownership: 'mine',
          appName: 'api',
          fileName: 'api-balancer.caddy',
        },
        {
          kind: 'app',
          name: 'api',
          ownership: 'mine',
          path: '/var/www/shop/api',
          processes: ['api', 'api-worker'],
        },
      ],
      unmarked: [{ kind: 'app', name: 'old', ownership: 'unmarked', path: '/var/www/shop/old', processes: [] }],
      skipped: [{ kind: 'app', name: 'unit', reason: 'a systemd unit still points at it' }],
    };

    const results = await runPrune(applyPrune({ config: config(), plan }), {
      executor,
      host: '10.0.0.1',
    });

    expect(executor.getHistory().map((entry) => entry.command)).toEqual([
      `${MISE}; mise exec "node@22" -- pm2 delete 'api'`,
      `${MISE}; mise exec "node@22" -- pm2 delete 'api-worker'`,
      `${MISE}; mise exec "node@22" -- pm2 save`,
      removeSiteCommand('/etc/caddy/conf.d/api.caddy'),
      "sudo rm -rf '/var/www/shop/api'",
      removeSiteCommand('/etc/caddy/conf.d/api-balancer.caddy'),
      "sudo docker rm -f 'shipnode-redis'",
      'SUDO=""; [ "$EUID" -ne 0 ] && SUDO="sudo"; $SUDO caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile',
      `SUDO=""; [ "$EUID" -ne 0 ] && SUDO="sudo"; ${reloadCaddyCommand()}`,
    ]);
    expect(executor.getHistory().some((entry) => entry.command.includes('old') || entry.command.includes('unit'))).toBe(false);
    expect(results).toEqual([
      { kind: 'app', name: 'api', status: 'removed' },
      { kind: 'balancer', name: 'api-balancer.caddy', status: 'removed' },
      { kind: 'accessory', name: 'redis', status: 'removed' },
    ]);
  });

  it('runs no command and returns no results for an empty plan', async () => {
    const executor = new FakeRemoteExecutor();
    const results = await runPrune(applyPrune({
      config: config(),
      plan: { remove: [], unmarked: [], skipped: [] },
    }), { executor, host: '10.0.0.1' });

    expect(executor.getHistory()).toEqual([]);
    expect(results).toEqual([]);
  });

  it('collects a failed pm2 delete without skipping the rest of the app removal', async () => {
    const executor = new FakeRemoteExecutor().when(
      (command) => command.includes("pm2 delete 'api'"),
      { stdout: '', stderr: 'process not found', exitCode: 1 },
    );
    const results = await runPrune(applyPrune({
      config: config(),
      plan: {
        remove: [{
          kind: 'app',
          name: 'api',
          ownership: 'mine',
          path: '/var/www/shop/api',
          processes: ['api'],
        }],
        unmarked: [],
        skipped: [],
      },
    }), { executor, host: '10.0.0.1' });

    expect(results).toEqual([{
      kind: 'app',
      name: 'api',
      status: 'failed',
      message: "pm2 delete api: process not found",
    }]);
    expect(executor.getHistory().map((entry) => entry.command)).toContain("sudo rm -rf '/var/www/shop/api'");
    expect(executor.getHistory().some((entry) => entry.command.includes('pm2 save'))).toBe(false);
  });

  it('refuses an unsafe app name and an unsafe remotePath before the destructive command', async () => {
    const unsafeNameExecutor = new FakeRemoteExecutor();
    await runPrune(applyPrune({
      config: config(),
      plan: {
        remove: [{
          kind: 'app',
          name: '../evil',
          ownership: 'mine',
          path: '/var/www/shop/../evil',
          processes: [],
        }],
        unmarked: [],
        skipped: [],
      },
    }), { executor: unsafeNameExecutor, host: '10.0.0.1' });
    expect(unsafeNameExecutor.getHistory()).toEqual([]);

    const rootPathExecutor = new FakeRemoteExecutor();
    const results = await runPrune(applyPrune({
      config: config({ remotePath: '/' }),
      plan: {
        remove: [{
          kind: 'app',
          name: 'api',
          ownership: 'mine',
          path: '//api',
          processes: [],
        }],
        unmarked: [],
        skipped: [],
      },
    }), { executor: rootPathExecutor, host: '10.0.0.1' });
    expect(rootPathExecutor.getHistory()).toEqual([]);
    expect(results[0]?.status).toBe('failed');
  });
});

describe('applyPrune without a Caddy site on the server', () => {
  it('does not validate or reload Caddy when no site file existed', async () => {
    const executor = new FakeRemoteExecutor();
    await runPrune(
      applyPrune({
        config: { remotePath: '/var/www/shop', nodeVersion: '22', apps: [], servers: {}, ssh: { host: 'h', user: 'u', port: 22 } },
        plan: { remove: [{ kind: 'app', name: 'old', ownership: 'mine', path: '/var/www/shop/old', processes: [] }], unmarked: [], skipped: [] },
      }),
      { executor, host: 'h' },
    );
    const commands = executor.getHistory().map((entry) => entry.command);
    expect(commands).toContain("sudo rm -rf '/var/www/shop/old'");
    expect(commands.some((command) => command.includes('caddy validate'))).toBe(false);
    expect(commands.some((command) => command.includes('reload caddy'))).toBe(false);
  });
});
