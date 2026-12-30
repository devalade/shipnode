import { poolerName } from '../../compose/pgbouncer.js';
import { parseProbe, parseReport, probeCommand, reportCommand, type NodeState, type ReplicationReport } from '../../domain/postgres/replication.js';
import { getPm2Name } from '../../domain/pm2/apps.js';
import type { AppSnapshot, ServerSnapshot } from '../../domain/observe/snapshot.js';
import type { ShipnodeApp } from '../../shared/types.js';
import { accessoryState } from '../monitor/fleet-model.js';
import type { Tone } from '../monitor/theme.js';
import type { FleetHost } from '../observe.js';

/** How requests reach the apps: one card per load balancer, and one for what needs none. */
export interface Entry {
  id: string;
  /** `balancer` is ShipNode's own; `outside` is a fleet whose balancer the config does not know. */
  kind: 'balancer' | 'outside' | 'visitors';
  server?: string;
  apps: string[];
  domains: string[];
  tone: Tone;
  state: string;
}

export interface AppServer {
  id: string;
  name: string;
  tone: Tone;
  /** `copies` is how many processes answer for the app on this server. */
  apps: Array<{ name: string; copies: number; tone: Tone }>;
  cpu: number | null;
  memory: number | null;
}

export interface DatabaseCopy {
  accessory: string;
  server: string;
  role: 'primary' | 'replica' | 'only' | 'unknown';
  tone: Tone;
  state: string;
}

export interface Database {
  id: string;
  name: string;
  copies: DatabaseCopy[];
  /** PgBouncer beside it, when there is one. */
  pooler: { tone: Tone; state: string } | null;
  /** A write is confirmed only once a replica has it: what the primary does now, not what the config asks. */
  synchronous: boolean;
  tone: Tone;
}

export interface Link {
  from: string;
  to: string;
  tone: Tone;
}

/** What runs where, and what talks to what. */
export interface Topology {
  entries: Entry[];
  servers: AppServer[];
  databases: Database[];
  links: Link[];
}

/** What a poll does not tell: whether each balancer's Caddy runs, and which database copy is the primary. */
export interface Roles {
  balancers: ReadonlyMap<string, boolean>;
  /** By accessory name, which is unique in a config. */
  databases: ReadonlyMap<string, NodeState>;
  /** From each copy that takes writes. */
  reports: ReadonlyMap<string, ReplicationReport>;
}

const PROBE_TIMEOUT_MS = 10_000;

export async function readRoles(hosts: readonly FleetHost[]): Promise<Roles> {
  const balancers = new Map<string, boolean>();
  const databases = new Map<string, NodeState>();
  const reports = new Map<string, ReplicationReport>();
  const balancerServers = new Set(hosts.flatMap((host) => host.apps.flatMap((app) => app.balancer?.on ?? [])));
  await Promise.all(hosts.map(async ({ name, executor, config, accessoryNames }) => {
    if (executor === null) {
      return;
    }
    const ask = (command: string): Promise<string | null> =>
      executor.exec(command, { timeout: PROBE_TIMEOUT_MS }).then((result) => result.stdout, () => null);
    if (balancerServers.has(name)) {
      const answer = await ask('systemctl is-active caddy');
      if (answer !== null) {
        balancers.set(name, answer.trim() === 'active');
      }
    }
    // One after the other: a server allows few commands at once on a connection.
    for (const accessory of accessoryNames) {
      const node = config.accessories?.[accessory];
      if (node?.cluster !== undefined) {
        const answer = await ask(probeCommand(accessory, node.directories?.[0] ?? ''));
        if (answer !== null) {
          const state = parseProbe(answer);
          databases.set(accessory, state);
          const report = state.kind === 'primary' ? parseReport(await ask(reportCommand(accessory)) ?? '') : null;
          if (report !== null) {
            reports.set(accessory, report);
          }
        }
      }
    }
  }));
  return { balancers, databases, reports };
}

/** Processes that answer requests: not the workers, and not the idle blue-green colour, which has fewer or as many. */
function copiesOf(app: AppSnapshot, config: ShipnodeApp): number {
  const declared = config.pm2?.apps ?? [];
  const web = declared.find((process) => process.port !== undefined)?.name;
  const webName = web === undefined ? undefined : getPm2Name(declared[0].name, web);
  const counts = new Map<string, number>();
  for (const { status, pm2Name, execMode, instances } of app.processes) {
    const base = pm2Name.replace(/^shipnode-/, '').replace(/-(blue|green)$/, '');
    if (status === 'online' && (webName === undefined || base === webName)) {
      // wattpm runs its copies as threads of one unit.
      counts.set(pm2Name, (counts.get(pm2Name) ?? 0) + (execMode === 'threads' ? instances : 1));
    }
  }
  return Math.max(0, ...counts.values());
}

const WORST: readonly Tone[] = ['bad', 'warn', 'info', 'muted', 'ok'];
function worst(tones: readonly Tone[]): Tone {
  return WORST.find((tone) => tones.includes(tone)) ?? 'ok';
}

export function buildTopology(
  hosts: readonly FleetHost[],
  snapshots: readonly ServerSnapshot[],
  roles: Roles,
  toneOf: (app: string, server: string) => Tone,
): Topology {
  const snapshotOf = (name: string): ServerSnapshot | undefined => snapshots.find((server) => server.server === name);
  const servers = hosts.filter((host) => host.apps.length > 0).map((host): AppServer => {
    const snapshot = snapshotOf(host.name);
    const up = snapshot !== undefined && snapshot.error === undefined;
    return {
      id: `server:${host.name}`,
      name: host.name,
      tone: snapshot === undefined ? 'muted' : up ? 'ok' : 'bad',
      apps: host.apps.map((config) => {
        const { name } = config;
        const app = snapshot?.apps.find((candidate) => candidate.app === name);
        return { name, copies: app === undefined ? 0 : copiesOf(app, config), tone: toneOf(name, host.name) };
      }),
      cpu: up && snapshot.system.cores > 0 ? snapshot.system.load1 / snapshot.system.cores : null,
      memory: up && snapshot.system.totalMem > 0 ? snapshot.system.usedMem / snapshot.system.totalMem : null,
    };
  });

  const placed = new Map<string, { app: ShipnodeApp; servers: string[] }>();
  for (const host of hosts) {
    for (const app of host.apps) {
      const known = placed.get(app.name) ?? { app, servers: [] };
      known.servers.push(host.name);
      placed.set(app.name, known);
    }
  }

  const databases = databasesOf(hosts, snapshotOf, roles);
  const databaseOf = new Map(databases.flatMap((database) => database.copies.flatMap(({ accessory }) => [
    [accessory, database] as const, [poolerName(accessory), database] as const,
  ])));

  const entries = new Map<string, Entry>();
  const links = new Map<string, Link>();
  const connect = (from: string, to: string, tone: Tone): void => {
    const key = `${from}>${to}`;
    links.set(key, { from, to, tone: worst([tone, links.get(key)?.tone ?? 'ok']) });
  };
  for (const { app, servers: names } of placed.values()) {
    const entry = entryOf(app, names, snapshotOf, roles);
    if (entry !== null) {
      const known = entries.get(entry.id) ?? entry;
      entries.set(entry.id, known);
      known.apps.push(app.name);
      known.domains.push(...(app.domain === undefined ? [] : [app.domain]));
      names.forEach((name) => connect(entry.id, `server:${name}`, worst([toneOf(app.name, name), entry.tone])));
    }
    for (const dependency of app.dependsOn ?? []) {
      const database = databaseOf.get(dependency);
      if (database !== undefined) {
        names.forEach((name) => connect(
          `server:${name}`,
          database.id,
          // A replica that is down does not cut the apps off.
          worst([servers.find((server) => server.name === name)?.tone ?? 'muted', servingTone(database)]),
        ));
      }
    }
  }
  return { entries: [...entries.values()], servers, databases, links: [...links.values()] };
}

function servingTone(database: Database): Tone {
  const serving = database.copies.filter((copy) => copy.role === 'primary' || copy.role === 'only');
  if (serving.length > 0) {
    // One that takes writes is enough; a leftover old primary beside it is not in the way.
    const best = serving.some((copy) => copy.tone === 'ok') ? 'ok' : worst(serving.map((copy) => copy.tone));
    return worst([best, database.pooler?.tone ?? 'ok']);
  }
  return database.copies.some((copy) => copy.tone === 'muted') ? 'muted' : 'bad';
}

function entryOf(app: ShipnodeApp, servers: readonly string[], snapshotOf: (name: string) => ServerSnapshot | undefined, roles: Roles): Entry | null {
  const blank = { apps: [], domains: [] };
  if (app.balancer !== undefined) {
    const { on } = app.balancer;
    const snapshot = snapshotOf(on);
    const running = roles.balancers.get(on);
    const [tone, state]: [Tone, string] = snapshot?.error !== undefined
      ? ['bad', 'unreachable']
      : running === undefined ? ['muted', 'checking…'] : running ? ['ok', 'running'] : ['bad', 'Caddy is stopped'];
    return { ...blank, id: `balancer:${on}`, kind: 'balancer', server: on, tone, state };
  }
  if (app.domain === undefined) {
    return null;
  }
  return servers.length > 1
    ? { ...blank, id: `outside:${[...servers].sort().join(',')}`, kind: 'outside', tone: 'ok', state: '' }
    : { ...blank, id: 'visitors', kind: 'visitors', tone: 'ok', state: '' };
}

function databasesOf(hosts: readonly FleetHost[], snapshotOf: (name: string) => ServerSnapshot | undefined, roles: Roles): Database[] {
  const placed = hosts.flatMap((host) => host.accessoryNames.map((accessory) => ({ accessory, host, cluster: host.config.accessories?.[accessory]?.cluster })));
  const poolers = new Set(placed.map(({ accessory }) => poolerName(accessory)));
  const lags = new Map([...roles.reports.values()].flatMap((report) => [...report.streaming]));
  const lagOf = (address: string): number | undefined => lags.get(address);
  const found = new Map<string, Database>();
  for (const { accessory, host, cluster } of placed) {
    if (poolers.has(accessory)) {
      continue;
    }
    const name = cluster?.cluster ?? accessory;
    const database = found.get(name) ?? { id: `database:${name}`, name, copies: [], pooler: null, synchronous: false, tone: 'ok' as const };
    found.set(name, database);
    const container = containerOf(accessory, snapshotOf(host.name));
    const pooler = placed.find((other) => other.accessory === poolerName(accessory));
    if (pooler !== undefined) {
      const { tone, text } = containerOf(pooler.accessory, snapshotOf(pooler.host.name));
      if (database.pooler === null || worst([tone, database.pooler.tone]) !== database.pooler.tone) {
        database.pooler = { tone, state: text };
      }
    }
    database.copies.push({
      accessory, server: host.name,
      ...(cluster === undefined
        ? { role: 'only' as const, tone: container.tone, state: container.text }
        : copyOf(roles.databases.get(accessory), container, lagOf(cluster.address))),
    });
  }
  for (const database of found.values()) {
    judgePrimaries(database, roles);
    const order = ['primary', 'only', 'replica', 'unknown'];
    database.copies.sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role));
    database.tone = worst([...database.copies.map((copy) => copy.tone), database.pooler?.tone ?? 'ok']);
  }
  return [...found.values()];
}

function containerOf(accessory: string, snapshot: ServerSnapshot | undefined): { tone: Tone; text: string } {
  if (snapshot === undefined) {
    return { tone: 'muted', text: 'checking…' };
  }
  return snapshot.error === undefined ? accessoryState(snapshot, accessory) : { tone: 'bad', text: 'server unreachable' };
}

/** After a forced failover two copies can take writes. Apps use the one promoted last, as deploy decides it. */
function judgePrimaries(database: Database, roles: Roles): void {
  const primaries = database.copies.filter((copy) => copy.role === 'primary');
  const timelineOf = (copy: DatabaseCopy): number => {
    const state = roles.databases.get(copy.accessory);
    return state?.kind === 'primary' ? state.timeline : -1;
  };
  const newest = Math.max(...primaries.map(timelineOf));
  const current = primaries.filter((copy) => timelineOf(copy) === newest);
  for (const copy of primaries) {
    if (!current.includes(copy)) {
      Object.assign(copy, { role: 'unknown', tone: 'bad', state: 'old primary' });
    } else if (current.length > 1) {
      Object.assign(copy, { tone: 'bad', state: 'two primaries' });
    }
  }
  const report = current.length === 1 ? roles.reports.get(current[0].accessory) : undefined;
  database.synchronous = report?.synchronous === true;
  if (report?.synchronous === true && report.streaming.size === 0) {
    Object.assign(current[0], { tone: 'bad', state: 'writes blocked' });
  }
}

const MEGABYTE = 1024 * 1024;
/** Less than this is ordinary under load. */
const NOTABLE_LAG = 16 * MEGABYTE;

function copyOf(role: NodeState | undefined, container: { tone: Tone; text: string }, behind: number | undefined): Pick<DatabaseCopy, 'role' | 'tone' | 'state'> {
  // The poll is newer than the role, so a container it found down is down.
  if (role === undefined || container.tone === 'bad' || container.tone === 'warn') {
    return { role: 'unknown', tone: container.tone === 'ok' ? 'muted' : container.tone, state: container.tone === 'ok' ? 'checking…' : container.text };
  }
  switch (role.kind) {
    case 'primary':
      return { role: 'primary', tone: 'ok', state: 'writes' };
    case 'standby': {
      // Only the primary knows how far behind a replica is; the replica cannot see what it has not received.
      if (role.streaming && behind !== undefined && behind >= NOTABLE_LAG) {
        return { role: 'replica', tone: 'info', state: `${Math.round(behind / MEGABYTE)} MB behind` };
      }
      return role.streaming
        ? { role: 'replica', tone: 'ok', state: 'following' }
        : { role: 'replica', tone: 'bad', state: 'not following' };
    }
    case 'stopped':
      return { role: 'unknown', tone: 'bad', state: role.fenced ? 'shut out' : 'stopped' };
    case 'empty':
      return { role: 'unknown', tone: 'warn', state: 'no data yet' };
    case 'unreachable':
      return { role: 'unknown', tone: 'muted', state: 'checking…' };
  }
}

/** A node with everything it depends on and everything that depends on it. */
export function connectedTo(id: string, links: readonly Link[]): Set<string> {
  const reached = new Set([id]);
  const walk = (at: string, near: 'from' | 'to', far: 'from' | 'to'): void => {
    for (const link of links) {
      if (link[near] === at) {
        reached.add(link[far]);
        walk(link[far], near, far);
      }
    }
  };
  walk(id, 'from', 'to');
  walk(id, 'to', 'from');
  return reached;
}
