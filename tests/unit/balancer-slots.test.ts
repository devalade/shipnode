import { describe, expect, it } from 'vitest';
import {
  assignSlots,
  balancerSlots,
  drainReplicaCommand,
  generateFleetCaddyfile,
  parseSlots,
  writeSlotsCommand,
} from '../../src/services/caddy.service.js';
import type { ShipnodeApp, ShipnodeConfig } from '../../src/shared/types.js';

const app: ShipnodeApp = {
  name: 'api',
  appType: 'backend',
  domain: 'api.example.com',
  on: ['a', 'b'],
  balancer: { on: 'a' },
  pm2: { apps: [{ name: 'api', port: 3000 }] },
  healthCheck: { enabled: true, path: '/health', timeout: 30, retries: 3, startupDelay: 3 },
  envFile: '.env',
  keepReleases: 5,
};

const config: ShipnodeConfig = {
  ssh: { host: '1.1.1.1', user: 'deploy', port: 22 },
  servers: {
    a: { host: '1.1.1.1', user: 'deploy', port: 22 },
    b: { host: '2.2.2.2', user: 'deploy', port: 22 },
  },
  remotePath: '/var/www/app',
  nodeVersion: 'lts',
  apps: [app],
};

describe('balancerSlots', () => {
  it('has one slot per replica, or the autoscale maximum when that is higher', () => {
    expect(balancerSlots(config, app)).toBe(2);
    expect(balancerSlots(config, { ...app, autoscale: { min: 2, max: 5, load: 60 } })).toBe(5);
  });

  it('has none when the balancer does not check health, since an empty slot would get traffic', () => {
    expect(balancerSlots(config, { ...app, healthCheck: { ...app.healthCheck, enabled: false } })).toBeUndefined();
    expect(balancerSlots(config, { ...app, healthCheck: { ...app.healthCheck, strict: false } })).toBeUndefined();
  });
});

describe('assignSlots', () => {
  it('fills empty slots in order', () => {
    expect(assignSlots([], ['10.0.0.1', '10.0.0.2'], 3)).toEqual(['10.0.0.1', '10.0.0.2', null]);
  });

  it('leaves a replica in the slot it has, and gives a new one the free slot', () => {
    expect(assignSlots(['10.0.0.1', null, '10.0.0.3'], ['10.0.0.3', '10.0.0.4', '10.0.0.1'], 3))
      .toEqual(['10.0.0.1', '10.0.0.4', '10.0.0.3']);
  });

  it('empties the slot of a replica that left', () => {
    expect(assignSlots(['10.0.0.1', '10.0.0.2', '10.0.0.3'], ['10.0.0.1', '10.0.0.3'], 3))
      .toEqual(['10.0.0.1', null, '10.0.0.3']);
  });

  it('refuses more replicas than slots', () => {
    expect(() => assignSlots([], ['10.0.0.1', '10.0.0.2'], 1)).toThrow('The balancer has 1 slots but 2 replicas');
  });
});

describe('the hosts block', () => {
  it('is read back as it was written, with empty slots as null', () => {
    const command = writeSlotsCommand(app, ['127.0.0.1', null, '10.0.0.3']);
    expect(command).toContain("'# shipnode-balancer api begin' '127.0.0.1 shipnode-api-1' '255.255.255.255 shipnode-api-2' '10.0.0.3 shipnode-api-3' '# shipnode-balancer api end'");
    // The template cloud images rebuild /etc/hosts from at boot gets the block too.
    expect(command).toContain('/etc/cloud/templates/hosts.debian.tmpl');

    const block = '# shipnode-balancer api begin\n127.0.0.1 shipnode-api-1\n255.255.255.255 shipnode-api-2\n10.0.0.3 shipnode-api-3\n# shipnode-balancer api end';
    expect(parseSlots(app, block, 3)).toEqual(['127.0.0.1', null, '10.0.0.3']);
  });

  it('ignores another app with a longer name and slots past the end', () => {
    const block = '10.0.0.9 shipnode-api-v2-1\n10.0.0.8 shipnode-api-7\n10.0.0.1 shipnode-api-1';
    expect(parseSlots(app, block, 2)).toEqual(['10.0.0.1', null]);
  });
});

describe('draining a replica', () => {
  it('a balanced replica fails the health check while the marker exists', () => {
    const site = generateFleetCaddyfile(app, { listen: 8480, balanced: true, upstream: 3000 });
    expect(site).toContain(`    @draining {
        file {
            root /etc/caddy/shipnode-live
            try_files /draining
        }
        path /health
    }
    handle @draining {
        respond 503
    }`);
  });

  it('a replica that is not behind the managed balancer has no drain rule', () => {
    expect(generateFleetCaddyfile(app, { listen: 80, upstream: 3000 })).not.toContain('@draining');
  });

  it('sets the marker, then waits for the health check and the requests in flight', () => {
    expect(drainReplicaCommand(10)).toContain('$SUDO touch /etc/caddy/shipnode-live/draining && sleep 16');
  });
});
