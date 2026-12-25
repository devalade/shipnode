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

const app = server('app').ssh('203.0.113.10').privateAddress('10.0.0.10');
const db1 = server('db1').ssh('203.0.113.11').privateAddress('10.0.0.11');
const db2 = server('db2').ssh('203.0.113.12').privateAddress('10.0.0.12');
const db3 = server('db3').ssh('203.0.113.13').privateAddress('10.0.0.13');

function workspace() {
  const db = postgres().on(db1).replica(db2).database('shop').password('secret');
  return runCompose(composition([backend('api').on(app).port(3000).connect(db)]));
}

function three() {
  const db = postgres().on(db1).replica(db2, db3).database('shop').password('secret');
  return runCompose(composition([backend('api').on(app).port(3000).connect(db)]));
}

const primary: NodeState = { kind: 'primary', timeline: 1 };
const standby: NodeState = { kind: 'standby', streaming: true, lagBytes: 0, received: 1000 };
const plan = (first: NodeState, second: NodeState) =>
  planCluster([{ accessory: 'database', state: first }, { accessory: 'database-replica', state: second }]);

describe('postgres().replica() in the config (ADR 0040)', () => {
  it('adds a second node and its pooler on the replica server', () => {
    const config = workspace();
    expect(Object.keys(config.accessories ?? {})).toEqual([
      'database', 'database-pooler', 'database-replica-pooler', 'database-replica',
    ]);
    expect(config.accessories?.['database-replica']).toMatchObject({
      on: 'db2',
      image: config.accessories?.database.image,
      port: '10.0.0.12:5432:5432',
      networks: ['shipnode-database-replica'],
      cluster: { cluster: 'database', peers: ['database'], first: false, address: '10.0.0.12', peerAddresses: ['10.0.0.11'], port: 5432, synchronous: false },
    });
    expect(config.accessories?.['database-replica'].directories?.[0]).toMatch(/^shipnode-database-replica-data:/);
    expect(config.accessories?.database.cluster).toMatchObject({ first: true, peers: ['database-replica'] });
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
    expect(sources('db1', 5432)).toEqual(['10.0.0.10', '10.0.0.12']);
    expect(sources('db2', 5432)).toEqual(['10.0.0.10', '10.0.0.11']);
    expect(sources('db2', 6432)).toEqual(['10.0.0.10']);
  });

  it('refuses a replica on the same server', () => {
    const db = postgres().on(db1).replica(db1).password('secret');
    expect(() => runCompose(composition([backend('api').on(app).port(3000).connect(db)]))).toThrow(/every replica needs its own server/);
  });

  it('refuses to replicate or serve apps over a public address', () => {
    const open1 = server('open1').ssh('203.0.113.21');
    const open2 = server('open2').ssh('203.0.113.22');
    const exposed = postgres().on(open1).replica(open2).password('secret');
    expect(() => runCompose(composition([backend('api').on(app).port(3000).connect(exposed)]))).toThrow(/needs a private network/);

    const publicApp = server('web').ssh('203.0.113.23');
    const db = postgres().on(db1).replica(db2).password('secret');
    expect(() => runCompose(composition([backend('api').on(publicApp).port(3000).connect(db)]))).toThrow(/over a public address/);
  });

  it('with two replicas makes writes wait for one of them', () => {
    const config = three();
    expect(Object.keys(config.accessories ?? {}).filter((name) => !name.endsWith('pooler'))).toEqual([
      'database', 'database-replica', 'database-replica-2',
    ]);
    expect(config.accessories?.database.cluster).toMatchObject({
      synchronous: true,
      peers: ['database-replica', 'database-replica-2'],
      peerAddresses: ['10.0.0.12', '10.0.0.13'],
    });
    expect(config.accessories?.['database-replica-2']).toMatchObject({
      on: 'db3',
      cluster: { peers: ['database', 'database-replica'], synchronous: true, first: false },
    });
    expect(fleetFirewallRules(config, 'db3').filter((rule) => rule.port === 5432).map((rule) => rule.from).sort())
      .toEqual(['10.0.0.10', '10.0.0.11', '10.0.0.12']);
    expect(workspace().accessories?.database.cluster?.synchronous).toBe(false);
  });

  it('reads one generated secret for both nodes, from either server', () => {
    const db = postgres().on(db1).replica(db2, db3);
    const config = runCompose(composition([backend('api').on(app).port(3000).connect(db)]), { secrets: 'optional' });
    expect(pendingGeneratedSecrets(config)).toEqual([{ accessory: 'database', server: 'db1', peers: ['db2', 'db3'] }]);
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
    expect(plan(primary, primary).refuse).toContain('all accept writes');
  });

  it('never promotes or creates when the primary is gone: it says how to fail over', () => {
    const result = plan({ kind: 'unreachable' }, standby);
    expect(result.primary).toBeUndefined();
    expect(result.refuse).toContain('shipnode db promote');
    expect(plan({ kind: 'empty' }, { kind: 'stopped', fenced: false }).refuse).toContain('will not create a new empty one');
    expect(plan({ kind: 'unreachable' }, standby).actions).toEqual({ database: 'leave', 'database-replica': 'start' });
    expect(plan({ kind: 'empty' }, { kind: 'unreachable' }).refuse).toBeDefined();
  });
});

describe('replication commands', () => {
  it('parses what a node reports', () => {
    expect(parseProbe('primary 3\n')).toEqual({ kind: 'primary', timeline: 3 });
    expect(parseProbe('standby t 5000 128')).toEqual({ kind: 'standby', streaming: true, received: 5000, lagBytes: 128 });
    expect(parseProbe('standby f 5000 ')).toEqual({ kind: 'standby', streaming: false, received: 5000, lagBytes: undefined });
    expect(parseProbe('stopped fenced')).toEqual({ kind: 'stopped', fenced: true });
    expect(parseProbe('empty')).toEqual({ kind: 'empty' });
    expect(parseProbe('')).toEqual({ kind: 'unreachable' });
  });

  it('copies from the other node as a standby, into the node\'s own volume', () => {
    const config = workspace();
    const node = config.accessories!['database-replica']!;
    const command = seedCommand('database-replica', node, node.cluster!, '10.0.0.11');
    expect(command).toContain('pg_basebackup -h ');
    expect(command).toContain('10.0.0.11');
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
    const { service, ran } = fakeServers({ db1: 'primary 1', db2: 'standby t 1000 0', app: '' });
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
    const down = { db1: undefined, db2: 'standby f 1000 ', app: '' };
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
    const { service, ran } = fakeServers({ db1: undefined, db2: 'standby f 1000 ', app: '' });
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

  const trio = () => clustersOf(three())[0]!;

  it('with two replicas promotes the one that holds the most, and the other follows it', async () => {
    const { service, ran } = fakeServers({ db1: 'primary 1', db2: 'standby t 4000 0', db3: 'standby t 9000 0', app: '1' });
    const result = await runCluster(promoteReplica(trio(), { force: false }), service);
    expect(result.primary.server).toBe('db3');
    expect(ran.map((entry) => `${entry.server}: ${entry.step}`)).toEqual([
      'db1: shut out database',
      'db3: promote database-replica-2',
      'db2: make database-replica follow database-replica-2',
      'db3: set synchronous replication',
      'app: point apps at the primary',
    ]);
  });

  it('with the primary gone and one replica left, still needs --force and then promotes it', async () => {
    const down = { db1: undefined, db2: undefined, db3: 'standby f 9000 ', app: '0' };
    await expect(runCluster(promoteReplica(trio(), { force: false }), fakeServers(down).service)).rejects.toThrow(/--force/);
    const forced = fakeServers(down);
    const result = await runCluster(promoteReplica(trio(), { force: true }), forced.service);
    expect(result.primary.server).toBe('db3');
    expect(result.fenced).toBe(false);
  });

  it('deploy turns synchronous replication on only after the replicas are there', async () => {
    const { service, ran } = fakeServers({ db1: 'empty', db2: 'empty', db3: 'empty', app: '2' });
    await runCluster(ensureCluster(three(), trio()), service);
    const steps = ran.map((entry) => `${entry.server}: ${entry.step}`);
    expect(steps.filter((step) => step === 'db1: set synchronous replication')).toHaveLength(1);
    expect(steps.indexOf('db3: copy the database to database-replica-2')).toBeLessThan(steps.indexOf('db1: set synchronous replication'));
    expect(steps.indexOf('db1: set synchronous replication')).toBeLessThan(steps.indexOf('app: point apps at the primary'));
  });
});
