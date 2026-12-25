import { describe, expect, it } from 'vitest';
import { CaddyService, generateBackendCaddyfile, generateFleetCaddyfile, liveMarker } from '../../src/services/caddy.service.js';
import { FakeRemoteExecutor } from '../testing/fake-executor.js';
import type { ShipnodeApp, ShipnodeConfig } from '../../src/shared/types.js';

const app: ShipnodeApp = {
  name: 'api',
  appType: 'backend',
  domain: 'api.example.com',
  zeroDowntime: true,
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
  apps: [app],
};

const ports = { blue: 3000, green: 13000 };

describe('blue-green site', () => {
  it('names both colours and picks one by the marker file', () => {
    expect(generateBackendCaddyfile(app, ports)).toContain(`    header @reloading Connection close
    @green file {
        root /etc/caddy/shipnode-live
        try_files /api.green
    }
    handle @green {
        reverse_proxy localhost:13000
    }
    handle {
        reverse_proxy localhost:3000
    }

    encode gzip`);
  });

  it('does not depend on which colour is live, so a deploy never changes it', () => {
    expect(generateBackendCaddyfile(app, ports)).toBe(generateBackendCaddyfile(app, { ...ports }));
    expect(generateBackendCaddyfile(app, ports)).not.toBe(generateBackendCaddyfile(app, 3000));
  });

  it('lists every instance port of each colour', () => {
    const three = { ...app, pm2: { apps: [{ name: 'api', port: 3000, instances: 3 }] } };
    const site = generateBackendCaddyfile(three, ports);
    expect(site).toContain('reverse_proxy localhost:13000 localhost:13001 localhost:13002 {');
    expect(site).toContain('reverse_proxy localhost:3000 localhost:3001 localhost:3002 {');
  });

  it('does the same on a fleet replica', () => {
    const site = generateFleetCaddyfile(app, { listen: 80, upstream: ports });
    expect(site).toContain('try_files /api.green');
    expect(site).toContain('            reverse_proxy localhost:13000');
  });
});

describe('CaddyService.switchColour', () => {
  const commandsOf = async (from: 'blue' | 'green' | null, to: 'blue' | 'green') => {
    const executor = new FakeRemoteExecutor();
    await new CaddyService(executor, config).switchColour(app, ports, from, to);
    return executor.getHistory().map((entry) => entry.command);
  };
  const marker = liveMarker(app);

  it('keeps the marker on the serving colour through the reload, then moves it', async () => {
    const commands = await commandsOf('blue', 'green');
    expect(commands).toHaveLength(4);
    expect(commands[0]).toContain('/etc/caddy/conf.d/api.caddy');
    expect(commands[1]).toContain(`$SUDO rm -f ${marker}`);
    expect(commands[2]).toContain('systemctl reload caddy');
    expect(commands[3]).toContain(`$SUDO touch ${marker}`);
  });

  it('moves back to blue by removing the marker', async () => {
    const commands = await commandsOf('green', 'blue');
    expect(commands[1]).toContain(`$SUDO touch ${marker}`);
    expect(commands[3]).toContain(`$SUDO rm -f ${marker}`);
  });

  it('on a first deploy sets the marker once, before the site is loaded', async () => {
    const commands = await commandsOf(null, 'green');
    expect(commands).toHaveLength(3);
    expect(commands[1]).toContain(`$SUDO touch ${marker}`);
  });

  it('reloads only when the site file changed', async () => {
    const commands = await commandsOf('blue', 'green');
    expect(commands[0]).toContain('cmp -s');
    expect(commands[2]).toContain('if [ -e /etc/caddy/conf.d/.shipnode-reload-needed ]');
  });
});
