import { describe, expect, it } from 'vitest';
import {
  CADDY_DIRTY_MARKER,
  CaddyService,
  backendUpstreams,
  balancerUpstreams,
  generateBackendCaddyfile,
  generateBalancerCaddyfile,
  generateFleetCaddyfile,
  generateFrontendCaddyfile,
  RELOADING_MARKER,
  reloadCaddyCommand,
} from '../../src/services/caddy.service.js';
import { FakeRemoteExecutor } from '../testing/fake-executor.js';
import type { ShipnodeApp, ShipnodeConfig } from '../../src/shared/types.js';

const baseApp: ShipnodeApp = {
  name: 'api',
  appType: 'backend',
  domain: 'api.example.com',
  pm2: { apps: [{ name: 'api', port: 3000 }] },
  healthCheck: { enabled: true, path: '/health', timeout: 30, retries: 3, startupDelay: 3 },
  envFile: '.env',
  keepReleases: 5,
};

const config: ShipnodeConfig = {
  ssh: { host: '1.2.3.4', user: 'deploy', port: 22 },
  servers: { default: { host: '1.2.3.4', user: 'deploy', port: 22 } },
  remotePath: '/var/www/app',
  nodeVersion: 'lts',
  apps: [baseApp],
};

describe('CaddyService snippets', () => {
  it('keeps backend output unchanged without snippets', async () => {
    const executor = new FakeRemoteExecutor();
    const caddy = new CaddyService(executor, config);

    await caddy.configureBackend(baseApp);

    expect(executor.getLastCommand()?.command).toContain('$SUDO tee /etc/caddy/conf.d/api.caddy');
    expect(executor.getLastCommand()?.command).toContain(`api.example.com {
    @reloading {
        file {
            root /etc/caddy/shipnode-live
            try_files /reloading
        }
        protocol http/1.1
    }
    header @reloading Connection close
    reverse_proxy localhost:3000

    encode gzip

    log {
        output file /var/log/caddy/api.log
    }
}`);
  });

  it('reloads Caddy through sudo and propagates failures', async () => {
    const executor = new FakeRemoteExecutor().when(
      (command) => command.includes('systemctl reload caddy'),
      { stdout: '', stderr: 'reload failed', exitCode: 1 },
    );
    const caddy = new CaddyService(executor, config);

    await expect(caddy.reload()).rejects.toThrow('reload failed');

    expect(executor.getLastCommand()?.command).toContain('$SUDO systemctl reload caddy');
  });

  it('appends non-empty snippets inside the site block', async () => {
    const executor = new FakeRemoteExecutor();
    const caddy = new CaddyService(executor, config);

    await caddy.configureBackend({
      ...baseApp,
      caddy: { append: 'header X-Content-Type-Options "nosniff"' },
    });

    expect(executor.getLastCommand()?.command).toContain('header X-Content-Type-Options "nosniff"');
    expect(executor.getLastCommand()?.command).toContain(`    header X-Content-Type-Options "nosniff"
}`);
  });
});

describe('configureAll reloads what it writes', () => {
  // A fleet replica: more than one host in `on`, no domain of its own — the
  // load balancer health-checks the replica directly.
  const fleetApp: ShipnodeApp = {
    ...baseApp,
    domain: undefined,
    zeroDowntime: false,
    on: ['1.2.3.4', '1.2.3.5'],
  };

  it('reloads Caddy after writing a fleet replica site', async () => {
    // The site file changes nothing until Caddy re-reads it. Only the blue-green
    // path reloaded, and a fleet replica has no domain so is never blue-green —
    // the first fleet deploy wrote a site file that never took effect.
    const executor = new FakeRemoteExecutor();
    const fleetConfig: ShipnodeConfig = {
      ...config,
      servers: {
        '1.2.3.4': { host: '1.2.3.4', user: 'deploy', port: 22 },
        '1.2.3.5': { host: '1.2.3.5', user: 'deploy', port: 22 },
      },
      ssh: { host: '1.2.3.4', user: 'deploy', port: 22 },
      apps: [fleetApp],
    };

    await new CaddyService(executor, fleetConfig).configureAll();

    const commands = executor.getHistory().map((entry) => entry.command);
    const wrote = commands.findIndex((c) => c.includes('/etc/caddy/conf.d/api.caddy'));
    const reloaded = commands.findIndex((c) => c.includes('systemctl reload caddy'));

    expect(wrote).toBeGreaterThanOrEqual(0);
    expect(reloaded).toBeGreaterThan(wrote);
  });

  it('serves every interface on the fleet port and never claims the domain', async () => {
    // The LB's health check dials the replica directly and sends its own
    // address as the Host, which a host-bound site would not match on a NAT'd
    // cloud box; the domain is listed for the client traffic the LB forwards.
    const executor = new FakeRemoteExecutor();
    const domainApp: ShipnodeApp = { ...fleetApp, domain: 'api.example.com' };
    const fleetConfig: ShipnodeConfig = {
      ...config,
      servers: {
        '1.2.3.4': { host: '1.2.3.4', user: 'deploy', port: 22 },
        '1.2.3.5': { host: '1.2.3.5', user: 'deploy', port: 22 },
      },
      ssh: { host: '1.2.3.4', user: 'deploy', port: 22 },
      apps: [domainApp],
    };

    await new CaddyService(executor, fleetConfig).configureBackend(domainApp);

    const site = executor.getHistory()
      .find((entry) => entry.command.includes('/etc/caddy/conf.d/api.caddy'))?.command ?? '';
    expect(site).toContain('http://:80');
    expect(site).toContain('http://api.example.com:80');
    expect(site).toContain('reverse_proxy localhost:3000');
    expect(site).not.toContain('https://');
  });

  it('reloads once, not once per app', async () => {
    const executor = new FakeRemoteExecutor();
    const twoApps: ShipnodeConfig = {
      ...config,
      apps: [
        { ...baseApp, name: 'api', zeroDowntime: false },
        { ...baseApp, name: 'web', appType: 'frontend', pm2: undefined, domain: 'example.com' },
      ],
    };

    await new CaddyService(executor, twoApps).configureAll();

    const reloads = executor.getHistory()
      .filter((entry) => entry.command.includes('systemctl reload caddy'));
    expect(reloads).toHaveLength(1);
  });

  it('does not reload when there is nothing to write', async () => {
    const executor = new FakeRemoteExecutor();
    const noSites: ShipnodeConfig = {
      ...config,
      apps: [{ ...baseApp, domain: undefined, on: ['1.2.3.4'] }],
    };

    await new CaddyService(executor, noSites).configureAll();

    expect(executor.getHistory().some((e) => e.command.includes('reload caddy'))).toBe(false);
  });
});

describe('managed balancer Caddy output', () => {
  const twoServers: ShipnodeConfig = {
    ...config,
    servers: {
      a: { host: '203.0.113.10', privateAddress: '10.0.0.1', user: 'deploy', port: 22 },
      b: { host: '203.0.113.11', privateAddress: '10.0.0.2', user: 'deploy', port: 22 },
      c: { host: '203.0.113.12', user: 'deploy', port: 22 },
      v6: { host: '2001:db8::1', user: 'deploy', port: 22 },
    },
    ssh: { host: '203.0.113.10', user: 'deploy', port: 22 },
  };

  it('gives a balanced replica only its domain address on port 8480', async () => {
    const app: ShipnodeApp = {
      ...baseApp,
      zeroDowntime: false,
      on: ['a', 'b'],
      balancer: { on: 'a' },
    };
    const executor = new FakeRemoteExecutor();
    const fleetConfig: ShipnodeConfig = { ...twoServers, apps: [app] };

    await new CaddyService(executor, fleetConfig).configureBackend(app);

    const site = executor.getLastCommand()?.command ?? '';
    expect(site).toContain('http://api.example.com:8480 {');
    expect(site).not.toContain('http://:8480');
    expect(site).not.toContain('http://api.example.com:80');
    expect(site).toContain('reverse_proxy localhost:3000');
  });

  it('leaves an unbalanced fleet site unchanged', () => {
    const app: ShipnodeApp = { ...baseApp, zeroDowntime: false, on: [ 'a', 'b' ] };

    const site = generateFleetCaddyfile(app, { listen: 80, upstream: 3000 });

    expect(site).toContain('http://:80, http://api.example.com:80 {');
  });

  it('lists balancer upstreams with loopback, private address, host fallback and IPv6 brackets', () => {
    const app: ShipnodeApp = {
      ...baseApp,
      on: ['a', 'b', 'c', 'v6'],
      balancer: { on: 'a' },
    };

    expect(balancerUpstreams(twoServers, app)).toEqual([
      '127.0.0.1:8480',
      '10.0.0.2:8480',
      '203.0.113.12:8480',
      '[2001:db8::1]:8480',
    ]);
  });

  it('emits active health checks and Host header for a strict health check', () => {
    const app: ShipnodeApp = {
      ...baseApp,
      on: ['a', 'b'],
      balancer: { on: 'a' },
      healthCheck: { ...baseApp.healthCheck, enabled: true, path: '/health' },
    };

    const site = generateBalancerCaddyfile(app, ['127.0.0.1:8480', '10.0.0.2:8480']);

    expect(site).toContain('reverse_proxy 127.0.0.1:8480 10.0.0.2:8480 {');
    expect(site).toContain('lb_try_duration 5s');
    expect(site).toContain('fail_duration 10s');
    expect(site).toContain('health_uri /health');
    expect(site).toContain('health_interval 2s');
    expect(site).toContain('health_timeout 2s');
    expect(site).toContain('Host api.example.com');
    expect(site).toContain('output file /var/log/caddy/api-balancer.log');
  });

  it('emits no active health check lines when the health check is not strict', () => {
    const app: ShipnodeApp = {
      ...baseApp,
      on: ['a', 'b'],
      balancer: { on: 'a' },
      healthCheck: { ...baseApp.healthCheck, enabled: true, path: '/health', strict: false },
    };

    const site = generateBalancerCaddyfile(app, ['127.0.0.1:8480', '10.0.0.2:8480']);

    expect(site).toContain('lb_try_duration 5s');
    expect(site).toContain('fail_duration 10s');
    expect(site).not.toContain('health_uri');
    expect(site).not.toContain('health_headers');
    expect(site).not.toContain('Host api.example.com');
  });

  it('writes the balancer site without reloading', async () => {
    const app: ShipnodeApp = {
      ...baseApp,
      zeroDowntime: false,
      on: ['a', 'b'],
      balancer: { on: 'a' },
    };
    const executor = new FakeRemoteExecutor();
    const fleetConfig: ShipnodeConfig = { ...twoServers, apps: [app] };

    await new CaddyService(executor, fleetConfig).configureBalancer(app);

    const command = executor.getLastCommand()?.command ?? '';
    expect(command).toContain('$SUDO tee /etc/caddy/conf.d/api-balancer.caddy');
    expect(command).toContain('reverse_proxy shipnode-api-1:8480 shipnode-api-2:8480 {');
    expect(command).not.toContain('reload caddy');
    expect(command).not.toContain('# shipnode project:');
  });

  it('starts the balancer file with the project header', async () => {
    const app: ShipnodeApp = {
      ...baseApp,
      zeroDowntime: false,
      on: ['a', 'b'],
      balancer: { on: 'a' },
    };
    const executor = new FakeRemoteExecutor();
    const fleetConfig: ShipnodeConfig = { ...twoServers, project: 'shop', apps: [app] };

    await new CaddyService(executor, fleetConfig).configureBalancer(app);

    const command = executor.getLastCommand()?.command ?? '';
    expect(command).toContain("echo '# shipnode project: shop\napi.example.com {");
  });
});

describe('several web instances behind Caddy', () => {
  const three: ShipnodeApp = { ...baseApp, pm2: { apps: [{ name: 'api', port: 3000, instances: 3 }] } };

  it('one instance keeps the single upstream line', () => {
    expect(backendUpstreams(baseApp, 3000)).toBe('    reverse_proxy localhost:3000');
    expect(generateBackendCaddyfile(baseApp, 3000)).toContain('    reverse_proxy localhost:3000\n\n    encode gzip');
  });

  it('proxies to every instance port and retries another when one fails', () => {
    const site = generateBackendCaddyfile(three, 3000);
    expect(site).toContain(
      '    reverse_proxy localhost:3000 localhost:3001 localhost:3002 {\n' +
      '        lb_policy least_conn\n' +
      '        lb_try_duration 5s\n' +
      '        fail_duration 10s\n' +
      '    }\n',
    );
  });

  it('follows the live colour: the range starts at the blue-green port', () => {
    expect(generateBackendCaddyfile(three, 13000)).toContain('reverse_proxy localhost:13000 localhost:13001 localhost:13002 {');
  });

  it('a fleet replica site lists every instance too', () => {
    const site = generateFleetCaddyfile(three, { listen: 80, upstream: 3000 });
    expect(site).toContain('        reverse_proxy localhost:3000 localhost:3001 localhost:3002 {\n            lb_policy least_conn');
  });

  it('watt keeps one upstream: its instances are threads on one port', () => {
    const watt: ShipnodeApp = { ...three, runtime: 'watt', watt: { main: 'dist/server.js' } };
    expect(backendUpstreams(watt, 3000)).toBe('    reverse_proxy localhost:3000');
  });
});

describe('Caddy is reloaded only when a site changed', () => {
  it('writes a site file through a comparison and marks it for reload', async () => {
    const executor = new FakeRemoteExecutor();
    const config = {
      ssh: { host: '1.2.3.4', user: 'deploy', port: 22 },
      servers: { default: { host: '1.2.3.4', user: 'deploy', port: 22 } },
      remotePath: '/var/www/app',
      nodeVersion: 'lts',
      apps: [],
    } as unknown as ShipnodeConfig;
    const caddy = new CaddyService(executor, config);
    await caddy.configureFrontend({ name: 'site', appType: 'frontend', domain: 'example.com' } as unknown as ShipnodeApp);
    const write = executor.getLastCommand()?.command ?? '';
    expect(write).toContain('cmp -s - /etc/caddy/conf.d/site.caddy');
    expect(write).toContain(`touch ${CADDY_DIRTY_MARKER}`);
    // The file is written in the branch taken when the comparison fails.
    expect(write.indexOf('cmp -s')).toBeLessThan(write.indexOf('tee /etc/caddy/conf.d/site.caddy'));

    await caddy.reload();
    const reload = executor.getLastCommand()?.command ?? '';
    expect(reload).toContain(`[ -e ${CADDY_DIRTY_MARKER} ]`);
    expect(reload).toContain(`[ "$reloaded" -eq 0 ]; } && $SUDO rm -f ${CADDY_DIRTY_MARKER}`);
  });

  it('drains, holds new connections back, reloads, then lifts the hold', async () => {
    const command = reloadCaddyCommand();
    const order = [
      `touch ${RELOADING_MARKER}`,
      'sleep 2',
      '$SUDO iptables -I INPUT 1 -p tcp --syn',
      'systemctl reload caddy; reloaded=$?;',
      'while $SUDO iptables -D INPUT -p tcp --syn',
      `rm -f ${RELOADING_MARKER}`,
    ].map((step) => command.indexOf(step));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // Only Caddy's public ports are held, never its admin port on localhost.
    expect(command).toContain(`grep -v -e '^127[.]' -e '^\\[::1\\]'`);
    // Without iptables the reload is plain: draining alone does not help.
    expect(command).toContain('command -v iptables >/dev/null && [ -n "$ports" ]; then');
  });

  it('lifts the hold from a detached timer too, started before the hold', async () => {
    const command = reloadCaddyCommand();
    const timer = command.indexOf('$SUDO setsid sh -c "sleep 8; while iptables -D INPUT');
    expect(timer).toBeGreaterThanOrEqual(0);
    expect(timer).toBeLessThan(command.indexOf('$SUDO iptables -I INPUT 1'));
  });

  it('gives every kind of site the lines that drain it', () => {
    const backend = { ...baseApp };
    const frontend = { name: 'site', appType: 'frontend', domain: 'example.com' } as unknown as ShipnodeApp;
    const sites = [
      generateBackendCaddyfile(backend, 3000),
      generateFleetCaddyfile(backend, { listen: 8480, upstream: 3000 }),
      generateBalancerCaddyfile(backend, ['10.0.0.1:8480']),
      generateFrontendCaddyfile(frontend, '/var/www/app/site/current'),
    ];
    for (const site of sites) {
      expect(site).toContain('header @reloading Connection close');
    }
  });
});
