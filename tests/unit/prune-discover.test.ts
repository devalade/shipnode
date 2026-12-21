import { describe, expect, it } from 'vitest';
import {
  discoverServer,
  parseAccessoriesOutput,
  parseAppsOutput,
  parseBalancersOutput,
  parsePm2Processes,
} from '../../src/domain/prune/discover.js';
import { runPrune } from '../../src/domain/prune/run.js';
import type { ShipnodeConfig } from '../../src/shared/types.js';
import { FakeRemoteExecutor } from '../testing/fake-executor.js';

function config(nodeVersion = 'lts'): ShipnodeConfig {
  return {
    ssh: { host: '10.0.0.1', user: 'deploy', port: 22 },
    servers: { web: { host: '10.0.0.1', user: 'deploy', port: 22 } },
    remotePath: '/var/www/shop',
    nodeVersion,
    project: 'shop',
    apps: [],
    accessories: {},
  };
}

describe('prune discovery parsing', () => {
  it('parses app markers and systemd references, ignoring unknown lines', () => {
    const apps = parseAppsOutput([
      'APP\tapi\tshop',
      'APP\told\t',
      'noise',
      'SYSTEMD\tapi',
      'APP\tbroken',
      '',
    ].join('\n'));
    expect(apps).toEqual([
      { name: 'api', project: 'shop', systemdReferenced: true },
      { name: 'old', systemdReferenced: false },
      { name: 'broken', systemdReferenced: false },
    ]);
  });

  it('parses balancer filenames and their project header', () => {
    const balancers = parseBalancersOutput([
      'BAL\tapi-balancer.caddy\t# shipnode project: shop',
      'BAL\told-balancer.caddy\t# api.example.com {',
      'BAL\tnot-a-site.caddy\t# shipnode project: shop',
      'junk',
    ].join('\n'));
    expect(balancers).toEqual([
      { appName: 'api', fileName: 'api-balancer.caddy', project: 'shop' },
      { appName: 'old', fileName: 'old-balancer.caddy' },
    ]);
  });

  it('parses docker tab and literal-backslash-t output, keeping shipnode containers', () => {
    const output = [
      'shipnode-redis\tshop',
      'shipnode-old\\t',
      'nginx\t',
      'shipnode-rivet\tshop',
      'other\tshop',
    ].join('\n');
    expect(parseAccessoriesOutput(output)).toEqual([
      { name: 'redis', project: 'shop' },
      { name: 'old' },
      { name: 'rivet', project: 'shop' },
    ]);
  });

  it('parses pm2 jlist defensively and returns none for invalid JSON', () => {
    expect(parsePm2Processes(JSON.stringify([
      { name: 'api', pm2_env: { pm_cwd: '/var/www/shop/api/current' } },
      { name: 'worker', pm2_env: {} },
      { name: 'no-env' },
      { pm2_env: { pm_cwd: '/x' } },
      null,
    ]))).toEqual([
      { name: 'api', pmCwd: '/var/www/shop/api/current' },
      { name: 'worker' },
      { name: 'no-env' },
    ]);
    expect(parsePm2Processes('not json')).toEqual([]);
    expect(parsePm2Processes('{"not":"an array"}')).toEqual([]);
    expect(parsePm2Processes('')).toEqual([]);
  });
});

describe('discoverServer', () => {
  it('runs read-only commands and combines the findings', async () => {
    const executor = new FakeRemoteExecutor();
    executor
      .when((command) => command.includes('/var/www/shop') && command.includes('releases'), {
        stdout: 'APP\tapi\tshop\nSYSTEMD\tapi\n',
        stderr: '',
        exitCode: 0,
      })
      .when((command) => command.includes('*-balancer.caddy'), {
        stdout: 'BAL\tapi-balancer.caddy\t# shipnode project: shop\n',
        stderr: '',
        exitCode: 0,
      })
      .when((command) => command.includes('docker ps -a'), {
        stdout: 'shipnode-redis\tshop\n',
        stderr: '',
        exitCode: 0,
      })
      .when((command) => command.includes('pm2 jlist'), {
        stdout: JSON.stringify([{ name: 'api', pm2_env: { pm_cwd: '/var/www/shop/api/current' } }]),
        stderr: '',
        exitCode: 0,
      });

    const found = await runPrune(discoverServer(config()), { executor, host: '10.0.0.1' });

    expect(found.apps).toEqual([{ name: 'api', project: 'shop', systemdReferenced: true }]);
    expect(found.balancers).toEqual([{ appName: 'api', fileName: 'api-balancer.caddy', project: 'shop' }]);
    expect(found.accessories).toEqual([{ name: 'redis', project: 'shop' }]);
    expect(found.pm2).toEqual([{ name: 'api', pmCwd: '/var/www/shop/api/current' }]);

    const commands = executor.getHistory().map((entry) => entry.command);
    expect(commands).toHaveLength(4);
    expect(commands[0]).toContain("base='/var/www/shop'");
    expect(commands[1]).toContain('/etc/caddy/conf.d/*-balancer.caddy');
    expect(commands[2]).toContain("sudo docker ps -a --format '{{.Names}}\\t{{.Label \"shipnode.project\"}}'");
    expect(commands[3]).toContain('export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"');
    expect(commands[3]).toContain('mise exec "node@24" -- pm2 jlist');
  });

  it('treats missing tools, folders and bad JSON as nothing found', async () => {
    const executor = new FakeRemoteExecutor();
    executor
      .when((command) => command.includes('pm2 jlist'), {
        stdout: 'not json',
        stderr: '',
        exitCode: 0,
      })
      .when(() => true, {
        stdout: '',
        stderr: 'command not found',
        exitCode: 1,
      });

    const found = await runPrune(discoverServer(config('22')), { executor, host: '10.0.0.1' });
    expect(found).toEqual({ apps: [], balancers: [], accessories: [], pm2: [] });
    expect(executor.getHistory().at(-1)?.command).toContain('mise exec "node@22" -- pm2 jlist');
  });
});
