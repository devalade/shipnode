import { describe, expect, it } from 'vitest';
import { ShipnodeConfigSchema } from '../../src/config/schema.js';
import { accessoryHostVar, fleetFirewallRules, isLoopbackOnly } from '../../src/domain/networking.js';
import { dockerUserRules, sanitizeUfwComment, ufwAllowIfActiveCommand, ufwAllowRule, ufwConfigureCommands } from '../../src/infrastructure/provisioning/security.js';
import type { ShipnodeConfig } from '../../src/shared/types.js';

function workspace(overrides: Record<string, unknown> = {}): unknown {
  return {
    servers: { user: 'deploy', hosts: ['1.1.1.1', '1.1.1.2', '1.1.1.3'] },
    remotePath: '/var/www/app',
    accessories: {
      postgres: { image: 'postgres:16', on: '1.1.1.3', port: '0.0.0.0:5432:5432' },
    },
    apps: [{
      name: 'api',
      appType: 'backend',
      on: ['1.1.1.1', '1.1.1.2'],
      domain: 'api.example.com',
      dependsOn: ['postgres'],
      pm2: { apps: [{ name: 'api', port: 3333 }] },
    }],
    ...overrides,
  };
}

const envOf = (config: ShipnodeConfig): Record<string, string> =>
  config.apps[0]!.pm2!.apps[0]!.env ?? {};

describe('accessoryHostVar', () => {
  it('uppercases and sanitises the accessory name', () => {
    expect(accessoryHostVar('postgres')).toBe('SHIPNODE_POSTGRES_HOST');
    expect(accessoryHostVar('my-cache.1')).toBe('SHIPNODE_MY_CACHE_1_HOST');
  });
});

describe('isLoopbackOnly', () => {
  it('is true only when every mapping pins a loopback bind', () => {
    expect(isLoopbackOnly({ image: 'r', port: '127.0.0.1:6379:6379' })).toBe(true);
    expect(isLoopbackOnly({ image: 'r', port: ['127.0.0.1:6379:6379', '[::1]:6380:6380'] })).toBe(true);
    expect(isLoopbackOnly({ image: 'r', port: ['127.0.0.1:6379:6379', '5432:5432'] })).toBe(false);
  });

  it('treats an unqualified mapping as reachable, because Docker binds it to every interface', () => {
    expect(isLoopbackOnly({ image: 'r', port: '5432:5432' })).toBe(false);
    expect(isLoopbackOnly({ image: 'r', port: '5432' })).toBe(false);
  });

  it('is false when nothing is published at all', () => {
    expect(isLoopbackOnly({ image: 'r' })).toBe(false);
  });
});

describe('fleetFirewallRules', () => {
  const parsed = (overrides: Record<string, unknown> = {}): ShipnodeConfig =>
    ShipnodeConfigSchema.parse(workspace(overrides)) as ShipnodeConfig;

  it('opens an accessory port only to the servers that depend on it', () => {
    // Not `ufw allow 5432/tcp` — a database reachable from the whole internet is
    // a worse outcome than one that is unreachable.
    const rules = fleetFirewallRules(parsed(), '1.1.1.3');

    expect(rules).toEqual([
      { port: 5432, from: '1.1.1.1', comment: 'shipnode postgres accessory', docker: true },
      { port: 5432, from: '1.1.1.2', comment: 'shipnode postgres accessory', docker: true },
    ]);
  });

  it('opens nothing for an accessory whose only consumer is co-located', () => {
    const rules = fleetFirewallRules(parsed({
      accessories: { postgres: { image: 'postgres:16', on: '1.1.1.1', port: '5432:5432' } },
      apps: [{
        name: 'api',
        appType: 'backend',
        on: '1.1.1.1',
        dependsOn: ['postgres'],
        pm2: { apps: [{ name: 'api', port: 3333 }] },
      }],
    }), '1.1.1.1');

    expect(rules).toEqual([]);
  });

  it('opens nothing for the fleet port itself', () => {
    // Replicas serve the load balancer on 80, which the base rules already allow.
    expect(fleetFirewallRules(parsed(), '1.1.1.1')).toEqual([]);
  });

  it('names the address of a legacy named server, never its record key', () => {
    // The legacy record is keyed by arbitrary names, so the key is not routable:
    // `ufw allow from web-a` is a rule ufw cannot act on. Two keys sharing an
    // address collapse to one rule, since the dedupe key is port plus source.
    const config = ShipnodeConfigSchema.parse({
      servers: {
        'web-a': { host: '10.0.0.11', user: 'deploy' },
        'web-b': { host: '10.0.0.11', user: 'deploy' },
        db: { host: '10.0.0.20', user: 'deploy' },
      },
      remotePath: '/var/www/app',
      accessories: {
        postgres: { image: 'postgres:16', on: 'db', port: '0.0.0.0:5432:5432' },
      },
      apps: [{
        name: 'api',
        appType: 'backend',
        on: ['web-a', 'web-b'],
        domain: 'api.example.com',
        dependsOn: ['postgres'],
        pm2: { apps: [{ name: 'api', port: 3333 }] },
      }],
    }) as ShipnodeConfig;

    expect(fleetFirewallRules(config, 'db')).toEqual([
      { port: 5432, from: '10.0.0.11', comment: 'shipnode postgres accessory', docker: true },
    ]);
  });

  it('uses the consuming server private address as the rule source when set', () => {
    const config = ShipnodeConfigSchema.parse({
      servers: {
        'web-a': { host: '203.0.113.11', privateAddress: '10.0.0.11', user: 'deploy', port: 22 },
        'web-b': { host: '203.0.113.12', user: 'deploy', port: 22 },
        db: { host: '203.0.113.20', user: 'deploy', port: 22 },
      },
      remotePath: '/var/www/app',
      accessories: {
        postgres: { image: 'postgres:16', on: 'db', port: '0.0.0.0:5432:5432' },
      },
      apps: [{
        name: 'api',
        appType: 'backend',
        on: ['web-a', 'web-b'],
        domain: 'api.example.com',
        dependsOn: ['postgres'],
        pm2: { apps: [{ name: 'api', port: 3333 }] },
      }],
    }) as ShipnodeConfig;

    expect(fleetFirewallRules(config, 'db')).toEqual([
      { port: 5432, from: '10.0.0.11', comment: 'shipnode postgres accessory', docker: true },
      { port: 5432, from: '203.0.113.12', comment: 'shipnode postgres accessory', docker: true },
    ]);
  });

  it('ignores a mapping with no host port to name', () => {
    const rules = fleetFirewallRules(parsed({
      accessories: { postgres: { image: 'postgres:16', on: '1.1.1.3', port: '5432' } },
    }), '1.1.1.3');

    expect(rules).toEqual([]);
  });

  it('opens the balanced fleet port on a replica to the balancer address only', () => {
    const config = parsed({
      servers: {
        'web-a': { host: '203.0.113.11', privateAddress: '10.0.0.11', user: 'deploy', port: 22 },
        'web-b': { host: '203.0.113.12', user: 'deploy', port: 22 },
        'lb': { host: '203.0.113.20', privateAddress: '10.0.0.20', user: 'deploy', port: 22 },
      },
      accessories: {},
      apps: [{
        name: 'api',
        appType: 'backend',
        on: ['web-a', 'web-b'],
        domain: 'api.example.com',
        balancer: { on: 'lb' },
        pm2: { apps: [{ name: 'api', port: 3333 }] },
      }],
    });

    expect(fleetFirewallRules(config, 'web-a')).toEqual([
      { port: 8480, from: '10.0.0.20', comment: 'shipnode api balancer' },
    ]);
    expect(fleetFirewallRules(config, 'lb')).toEqual([]);
  });

  it('opens no balancer port on the replica that hosts the balancer', () => {
    const config = parsed({
      servers: {
        'web-a': { host: '203.0.113.11', user: 'deploy', port: 22 },
        'web-b': { host: '203.0.113.12', user: 'deploy', port: 22 },
      },
      accessories: {},
      apps: [{
        name: 'api',
        appType: 'backend',
        on: ['web-a', 'web-b'],
        domain: 'api.example.com',
        balancer: { on: 'web-a' },
        pm2: { apps: [{ name: 'api', port: 3333 }] },
      }],
    });

    expect(fleetFirewallRules(config, 'web-a')).toEqual([]);
    expect(fleetFirewallRules(config, 'web-b')).toEqual([
      { port: 8480, from: '203.0.113.11', comment: 'shipnode api balancer' },
    ]);
  });

  it('opens no balancer port for apps without a balancer', () => {
    expect(fleetFirewallRules(parsed(), '1.1.1.1')).toEqual([]);
  });
});

describe('ufwConfigureCommands', () => {
  it('adds the workspace rules before enabling, never after', () => {
    // Enabling first would leave the firewall briefly up with the holes closed.
    const commands = ufwConfigureCommands([{ port: 5432, from: '10.0.0.11', comment: 'postgres' }]);

    const allow = commands.findIndex((cmd) => cmd.includes('from 10.0.0.11 to any port 5432 proto tcp'));
    const enable = commands.findIndex((cmd) => cmd.includes('--force enable'));

    expect(allow).toBeGreaterThan(-1);
    expect(enable).toBeGreaterThan(allow);
  });

  it('is unchanged for a workspace with no extra rules', () => {
    expect(ufwConfigureCommands()).toHaveLength(6);
  });
});

describe('cross-server accessory addressing', () => {
  it('injects the accessory host into every process of the app', () => {
    // With servers keyed by host, the host string *is* the address.
    const config = ShipnodeConfigSchema.parse(workspace()) as ShipnodeConfig;

    expect(envOf(config)).toMatchObject({ SHIPNODE_POSTGRES_HOST: '1.1.1.3' });
  });

  it('prefers the accessory server private address for SHIPNODE_<NAME>_HOST', () => {
    const config = ShipnodeConfigSchema.parse({
      servers: {
        db: { host: '203.0.113.5', privateAddress: '10.0.0.5', user: 'deploy', port: 22 },
        web: { host: '203.0.113.6', user: 'deploy', port: 22 },
      },
      remotePath: '/var/www/app',
      accessories: {
        postgres: { image: 'postgres:16', on: 'db', port: '10.0.0.5:5432:5432' },
      },
      apps: [{
        name: 'api',
        appType: 'backend',
        on: 'web',
        dependsOn: ['postgres'],
        pm2: { apps: [{ name: 'api', port: 3333 }] },
      }],
    }) as ShipnodeConfig;

    expect(envOf(config)).toMatchObject({ SHIPNODE_POSTGRES_HOST: '10.0.0.5' });
  });

  it('uses loopback when the accessory is on the same server as the app', () => {
    // The variable exists either way, so moving the database to its own box is
    // a config change and not a code change.
    const config = ShipnodeConfigSchema.parse(workspace({
      accessories: { postgres: { image: 'postgres:16', on: '1.1.1.1', port: '5432:5432' } },
      apps: [{
        name: 'api',
        appType: 'backend',
        on: '1.1.1.1',
        dependsOn: ['postgres'],
        pm2: { apps: [{ name: 'api', port: 3333 }] },
      }],
    })) as ShipnodeConfig;

    expect(envOf(config)).toMatchObject({ SHIPNODE_POSTGRES_HOST: '127.0.0.1' });
  });

  it('does not overwrite an address the user set explicitly', () => {
    const config = ShipnodeConfigSchema.parse(workspace({
      apps: [{
        name: 'api',
        appType: 'backend',
        on: ['1.1.1.1', '1.1.1.2'],
        domain: 'api.example.com',
        dependsOn: ['postgres'],
        pm2: { apps: [{ name: 'api', port: 3333, env: { SHIPNODE_POSTGRES_HOST: 'db.managed.example' } }] },
      }],
    })) as ShipnodeConfig;

    expect(envOf(config).SHIPNODE_POSTGRES_HOST).toBe('db.managed.example');
  });

  it('rejects a cross-server accessory published only on loopback', () => {
    // No connection string can reach 127.0.0.1 on another machine, so this is
    // broken however the user configures the app.
    const parsed = ShipnodeConfigSchema.safeParse(workspace({
      accessories: { postgres: { image: 'postgres:16', on: '1.1.1.3', port: '127.0.0.1:5432:5432' } },
    }));

    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(JSON.stringify(parsed.error.issues)).toContain('can never reach it across the network');
    }
  });

  it('allows a loopback bind when the app is on the same server', () => {
    const parsed = ShipnodeConfigSchema.safeParse(workspace({
      accessories: { postgres: { image: 'postgres:16', on: '1.1.1.1', port: '127.0.0.1:5432:5432' } },
      apps: [{
        name: 'api',
        appType: 'backend',
        on: '1.1.1.1',
        dependsOn: ['postgres'],
        pm2: { apps: [{ name: 'api', port: 3333 }] },
      }],
    }));

    expect(parsed.success).toBe(true);
  });
});

describe('sanitizeUfwComment', () => {
  it('strips the characters ufw rejects a rule for', () => {
    // ufw answers `ERROR: Invalid syntax` and adds nothing, however the shell
    // quotes it — while `ufw --force enable` still succeeds. The firewall comes
    // up hard with the hole never opened, which is the worst available outcome.
    expect(sanitizeUfwComment("postgres for db-1's dependants")).toBe('postgres for db-1 s dependants');
    expect(sanitizeUfwComment('a "quoted" name')).toBe('a quoted name');
    expect(sanitizeUfwComment('back\\slash and `tick` and $var')).toBe('back slash and tick and var');
  });

  it('caps length, since comments come from user-controlled names', () => {
    expect(sanitizeUfwComment('x'.repeat(500))).toHaveLength(200);
  });

  it('produces a rule ufw can parse for every generated comment', () => {
    const rule = ufwAllowRule({ port: 5432, from: '10.0.0.11', comment: "it's \"fine\"" });

    expect(rule).toBe('ufw allow from 10.0.0.11 to any port 5432 proto tcp comment "it s fine"');
  });
});

describe('dockerUserRules', () => {
  const accessory = (from: string) => ({ port: 5432, from, comment: 'pg', docker: true });

  it('drops after the allowed sources, never before', () => {
    // Each `-I ... 1` pushes the previous entry down, so the DROP must be
    // inserted first to end up last. Insert it after and it shadows every
    // RETURN, cutting the accessory off from the replicas that need it.
    const [script] = dockerUserRules([accessory('10.0.0.11'), accessory('10.0.0.12')]);

    const drop = script.indexOf('-I DOCKER-USER 1 -p tcp -m conntrack --ctstate DNAT --ctorigdstport 5432 --ctdir ORIGINAL -j DROP');
    const first = script.indexOf('-I DOCKER-USER 1 -p tcp -m conntrack --ctstate DNAT --ctorigdstport 5432 --ctdir ORIGINAL -s 10.0.0.11 -j RETURN');
    expect(drop).toBeGreaterThan(-1);
    expect(first).toBeGreaterThan(drop);
  });

  it('never appends, which would land after Docker own trailing RETURN', () => {
    const [script] = dockerUserRules([accessory('10.0.0.11')]);

    expect(script).not.toContain('-A DOCKER-USER');
  });

  it('deletes before inserting, so re-running harden does not stack duplicates', () => {
    const [script] = dockerUserRules([accessory('10.0.0.11')]);

    const del = script.indexOf('-D DOCKER-USER -p tcp -m conntrack --ctstate DNAT --ctorigdstport 5432 --ctdir ORIGINAL -s 10.0.0.11 -j RETURN');
    const ins = script.indexOf('-I DOCKER-USER 1 -p tcp -m conntrack --ctstate DNAT --ctorigdstport 5432 --ctdir ORIGINAL -s 10.0.0.11 -j RETURN');
    expect(del).toBeGreaterThan(-1);
    expect(ins).toBeGreaterThan(del);
    // Rules from earlier versions matched --dport and must not survive an upgrade.
    expect(script).toContain('-D DOCKER-USER -p tcp --dport 5432 -s 10.0.0.11 -j RETURN');
    expect(script).toContain('-D DOCKER-USER -p tcp --dport 5432 -j DROP');
    // So must the rule without --ctstate: it also dropped a container's own outgoing connections.
    expect(script).toContain('-D DOCKER-USER -p tcp -m conntrack --ctorigdstport 5432 --ctdir ORIGINAL -j DROP');
    expect(script).not.toContain('-I DOCKER-USER 1 -p tcp --dport');
  });

  it('persists the rules, which iptables loses on reboot', () => {
    const [script] = dockerUserRules([accessory('10.0.0.11')]);

    expect(script).toContain('netfilter-persistent save');
  });

  it('emits nothing for a host-listening port, which ufw already covers', () => {
    expect(dockerUserRules([{ port: 8080, comment: 'replica port' }])).toEqual([]);
    expect(dockerUserRules([])).toEqual([]);
  });
});

describe('ufwAllowIfActiveCommand', () => {
  it('adds the rule only where ufw is already active', () => {
    const command = ufwAllowIfActiveCommand({ port: 8480, from: '10.0.0.1', comment: 'shipnode api balancer' });

    expect(command).toContain('grep -q "Status: active"');
    expect(command).toContain('ufw allow from 10.0.0.1 to any port 8480 proto tcp');
    expect(command.indexOf('Status: active')).toBeLessThan(command.indexOf('ufw allow from'));
  });
});
