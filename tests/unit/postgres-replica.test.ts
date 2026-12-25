import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { composition, runCompose } from '../../src/compose/compile.js';
import { backend, postgres, server } from '../../src/compose/resources.js';
import { fleetFirewallRules } from '../../src/domain/networking.js';
import {
  clustersOf,
  ensureCluster,
  promoteReplica,
  runCluster,
  type Servers,
} from '../../src/domain/postgres/cluster.js';
import {
  fenceCommand,
  parseProbe,
  planCluster,
  seedCommand,
  writePrimaryHostCommand,
  type NodeState,
} from '../../src/domain/postgres/replication.js';
import { AccessoryService } from '../../src/services/accessory.service.js';
import { pendingGeneratedSecrets } from '../../src/services/generated-secrets.js';
import { FakeRemoteExecutor } from '../testing/fake-executor.js';

function workspace() {
  const app = server('app').ssh('203.0.113.10');
  const db1 = server('db1').ssh('203.0.113.11');
  const db2 = server('db2').ssh('203.0.113.12');
  const db = postgres().on(db1).replica(db2).database('shop').password('secret');
  return runCompose(composition([backend('api').on(app).port(3000).connect(db)]));
}

const primary: NodeState = { kind: 'primary', timeline: 1 };
const standby: NodeState = { kind: 'standby', streaming: true, lagBytes: 0 };
const plan = (first: NodeState, second: NodeState) =>
  planCluster({ accessory: 'database', state: first }, { accessory: 'database-replica', state: second });

describe('postgres().replica() in the config (ADR 0040)', () => {
  it('adds a second node and its pooler on the replica server', () => {
    const config = workspace();
    expect(Object.keys(config.accessories ?? {})).toEqual([
      'database', 'database-pooler', 'database-replica-pooler', 'database-replica',
    ]);
    expect(config.accessories?.['database-replica']).toMatchObject({
      on: 'db2',
      image: config.accessories?.database.image,
      port: '0.0.0.0:5432:5432',
      networks: ['shipnode-database-replica'],
      cluster: { cluster: 'database', peer: 'database', first: false, address: '203.0.113.12', peerAddress: '203.0.113.11', port: 5432 },
    });
    expect(config.accessories?.['database-replica'].directories?.[0]).toMatch(/^shipnode-database-replica-data:/);
    expect(config.accessories?.database.cluster).toMatchObject({ first: true, peer: 'database-replica' });
    expect(config.accessories?.['database-replica-pooler'].on).toBe('db2');
  });

  it('gives apps a name that follows the primary, not a server address', () => {
    const env = workspace().apps[0]?.pm2?.apps[0]?.env ?? {};
    expect(env.DATABASE_URL).toMatch(/@shipnode-database-primary:5432\/shop$/);
    expect(env.DATABASE_POOL_URL).toMatch(/@shipnode-database-primary:6432\/shop$/);
  });

  it('opens each node to the app server and to the other node', () => {
    const config = workspace();
    const sources = (serverName: string, port: number) =>
      fleetFirewallRules(config, serverName).filter((rule) => rule.port === port).map((rule) => rule.from).sort();
    expect(sources('db1', 5432)).toEqual(['203.0.113.10', '203.0.113.12']);
    expect(sources('db2', 5432)).toEqual(['203.0.113.10', '203.0.113.11']);
    expect(sources('db2', 6432)).toEqual(['203.0.113.10']);
  });

  it('refuses a replica on the same server', () => {
    const box = server('box').ssh('203.0.113.10');
    const db = postgres().on(box).replica(box).password('secret');
    expect(() => runCompose(composition([backend('api').on(box).port(3000).connect(db)]))).toThrow(/replica is on the same server/);
  });

  it('reads one generated secret for both nodes, from either server', () => {
    const app = server('app').ssh('203.0.113.10');
    const db1 = server('db1').ssh('203.0.113.11');
    const db2 = server('db2').ssh('203.0.113.12');
    const db = postgres().on(db1).replica(db2);
    const config = runCompose(composition([backend('api').on(app).port(3000).connect(db)]), { secrets: 'optional' });
    expect(pendingGeneratedSecrets(config)).toEqual([{ accessory: 'database', server: 'db1', peer: 'db2' }]);
  });

  it('leaves both nodes to the cluster step: a per-server deploy must not start a shut-out node', async () => {
    const config = workspace();
    const executor = new FakeRemoteExecutor();
    await new AccessoryService(executor, { ...config, accessories: { database: config.accessories!.database! } }).ensureAll();
    expect(executor.getHistory()).toHaveLength(0);
  });
});

describe('planCluster', () => {
  it('creates the first node and copies it to the second when neither holds data', () => {
    expect(plan({ kind: 'empty' }, { kind: 'empty' })).toMatchObject({
      primary: 'database',
      actions: { database: 'create', 'database-replica': 'seed' },
    });
  });

  it('copies the primary onto an empty node, whichever node the primary is', () => {
    expect(plan(primary, { kind: 'empty' }).actions).toEqual({ database: 'start', 'database-replica': 'seed' });
    expect(plan({ kind: 'empty' }, primary)).toMatchObject({
      primary: 'database-replica',
      actions: { database: 'seed', 'database-replica': 'start' },
    });
  });

  it('changes nothing for a healthy pair', () => {
    const result = plan(primary, standby);
    expect(result.actions).toEqual({ database: 'start', 'database-replica': 'start' });
    expect(result.warnings).toEqual([]);
    expect(result.refuse).toBeUndefined();
  });

  it('does not start a node that was shut out in a failover', () => {
    const result = plan({ kind: 'stopped', fenced: true }, primary);
    expect(result.primary).toBe('database-replica');
    expect(result.actions.database).toBe('leave');
    expect(result.warnings[0]).toContain('shipnode db rejoin');
  });

  it('with two primaries follows the one promoted later and leaves the old one alone', () => {
    const result = plan({ kind: 'primary', timeline: 1 }, { kind: 'primary', timeline: 2 });
    expect(result.primary).toBe('database-replica');
    expect(result.actions).toEqual({ 'database-replica': 'start', database: 'leave' });
    expect(result.warnings[0]).toContain('old primary');
  });

  it('refuses two primaries that it cannot tell apart', () => {
    expect(plan(primary, primary).refuse).toContain('Both');
  });

  it('never promotes or creates when the primary is gone: it says how to fail over', () => {
    const result = plan({ kind: 'unreachable' }, standby);
    expect(result.primary).toBeUndefined();
    expect(result.refuse).toContain('shipnode db promote');
    expect(plan({ kind: 'empty' }, { kind: 'stopped', fenced: false }).refuse).toContain('will not create a new empty one');
    expect(plan({ kind: 'empty' }, { kind: 'unreachable' }).refuse).toBeDefined();
  });
});

describe('replication commands', () => {
  it('parses what a node reports', () => {
    expect(parseProbe('primary 3\n')).toEqual({ kind: 'primary', timeline: 3 });
    expect(parseProbe('standby t 128')).toEqual({ kind: 'standby', streaming: true, lagBytes: 128 });
    expect(parseProbe('standby f ')).toEqual({ kind: 'standby', streaming: false, lagBytes: undefined });
    expect(parseProbe('stopped fenced')).toEqual({ kind: 'stopped', fenced: true });
    expect(parseProbe('empty')).toEqual({ kind: 'empty' });
    expect(parseProbe('')).toEqual({ kind: 'unreachable' });
  });

  it('copies from the other node as a standby, into the node\'s own volume', () => {
    const config = workspace();
    const node = config.accessories!['database-replica']!;
    const command = seedCommand('database-replica', node, node.cluster!);
    expect(command).toContain('pg_basebackup -h ');
    expect(command).toContain('203.0.113.11');
    expect(command).toContain('-p 5432 -U shipnode_replicator');
    expect(command).toContain(' -R ');
    expect(command).toContain('shipnode-database-replica-data:');
  });

  it('marks a shut-out node before stopping it, so a failed stop still leaves the mark', () => {
    const command = fenceCommand('database');
    expect(command.indexOf('touch /etc/shipnode/database.fenced')).toBeLessThan(command.indexOf('docker stop'));
    expect(command).toContain('docker update --restart=no');
  });

  it('replaces the hosts entry instead of adding a second one', () => {
    const command = writePrimaryHostCommand('database', '203.0.113.12');
    expect(command).toContain("sed -i '/^# shipnode-database database begin$/,/^# shipnode-database database end$/d' /etc/hosts");
    expect(command).toContain('203.0.113.12 shipnode-database-primary');
    expect(command).toContain('/etc/cloud/templates/hosts.debian.tmpl');
  });
});

/** Servers that answer the probe from a table and record everything else. */
function fakeServers(states: Record<string, string | undefined>) {
  const ran: Array<{ server: string; step: string }> = [];
  const service: Servers['Service'] = {
    run: (serverName, step, _command) => {
      if (states[serverName] === undefined) {
        return Effect.fail({ _tag: 'ServerUnreachable', server: serverName, detail: 'timeout' } as never);
      }
      if (step !== 'probe') {
        ran.push({ server: serverName, step });
      }
      return Effect.succeed(step === 'probe' ? states[serverName] ?? '' : '');
    },
    say: () => Effect.void,
    warn: () => Effect.void,
  };
  return { service, ran };
}

describe('failover', () => {
  const cluster = () => clustersOf(workspace())[0]!;

  it('finds the cluster and the servers whose apps use it', () => {
    expect(cluster()).toMatchObject({ name: 'database', consumers: ['app'] });
    expect(cluster().nodes.map((node) => node.server)).toEqual(['db1', 'db2']);
  });

  it('shuts out the old primary before it promotes, then points the apps', async () => {
    const { service, ran } = fakeServers({ db1: 'primary 1', db2: 'standby t 0', app: '' });
    const result = await runCluster(promoteReplica(cluster(), { force: false }), service);
    expect(result).toMatchObject({ fenced: true, alreadyPrimary: false });
    expect(result.primary.server).toBe('db2');
    expect(ran.map((entry) => `${entry.server}: ${entry.step}`)).toEqual([
      'db1: shut out database',
      'db2: promote database-replica',
      'app: point apps at the primary',
    ]);
  });

  it('refuses when the old primary cannot be reached, unless forced', async () => {
    const down = { db1: undefined, db2: 'standby f ', app: '' };
    const refused = fakeServers(down);
    await expect(runCluster(promoteReplica(cluster(), { force: false }), refused.service)).rejects.toThrow(/--force/);
    expect(refused.ran).toEqual([]);

    const forced = fakeServers(down);
    const result = await runCluster(promoteReplica(cluster(), { force: true }), forced.service);
    expect(result.fenced).toBe(false);
    expect(forced.ran.map((entry) => entry.step)).toEqual(['promote database-replica', 'point apps at the primary']);
  });

  it('refuses when there is no replica to promote', async () => {
    const { service } = fakeServers({ db1: 'stopped free', db2: 'empty', app: '' });
    await expect(runCluster(promoteReplica(cluster(), { force: true }), service)).rejects.toThrow(/no replica to promote/);
  });

  it('run again after a promotion that was cut short, it only points the apps', async () => {
    const { service, ran } = fakeServers({ db1: 'stopped fenced', db2: 'primary 2', app: '' });
    const result = await runCluster(promoteReplica(cluster(), { force: false }), service);
    expect(result.alreadyPrimary).toBe(true);
    expect(ran.map((entry) => entry.step)).toEqual(['point apps at the primary']);
  });

  it('deploy stops instead of guessing when no node accepts writes', async () => {
    const { service, ran } = fakeServers({ db1: undefined, db2: 'standby f ', app: '' });
    await expect(runCluster(ensureCluster(workspace(), cluster()), service)).rejects.toThrow(/shipnode db promote/);
    expect(ran).toEqual([]);
  });

  it('deploy seeds an empty second node after the first is prepared', async () => {
    const { service, ran } = fakeServers({ db1: 'empty', db2: 'empty', app: '' });
    await runCluster(ensureCluster(workspace(), cluster()), service);
    const steps = ran.map((entry) => `${entry.server}: ${entry.step}`);
    expect(steps.indexOf('db1: replication login on database')).toBeLessThan(steps.indexOf('db2: copy the database to database-replica'));
    expect(steps.at(-1)).toBe('app: point apps at the primary');
  });
});
