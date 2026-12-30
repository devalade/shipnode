import { rolePassword } from '../../compose/postgres-init.js';
import type { AccessoryConfig, PostgresClusterNode } from '../../shared/types.js';

/**
 * A `postgres()` with a replica: two nodes on two servers, one of them the
 * primary. See ADR-0040.
 *
 * Which node is the primary is not written in the config. It is read from the
 * nodes themselves, so a failover needs no config change. The config only says
 * which node starts as the primary when neither holds data yet.
 */

/** The role the replica logs in with to receive the primary's changes. */
export const REPLICATION_ROLE = 'shipnode_replicator';

/** The name apps connect to. Each app server maps it to the primary in /etc/hosts. */
export function primaryHostName(cluster: string): string {
  return `shipnode-${cluster}-primary`;
}

/** The accessory name of a cluster's replica: `<name>-replica`, then `<name>-replica-2`. */
export function replicaAccessoryName(cluster: string, index = 0): string {
  return index === 0 ? `${cluster}-replica` : `${cluster}-replica-${index + 1}`;
}

/** Where a node records that it must not be started: it lost its role in a failover. */
export function fenceFile(accessory: string): string {
  return `/etc/shipnode/${accessory}.fenced`;
}

export function replicationPassword(superPassword: string): string {
  return rolePassword(superPassword, REPLICATION_ROLE);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\"'\"'")}'`;
}

const container = (accessory: string): string => `shipnode-${accessory}`;

/** What a node is right now, as far as the CLI can tell. */
export type NodeState =
  /** Running and accepting writes. `timeline` grows by one at every promotion. */
  | { readonly kind: 'primary'; readonly timeline: number }
  /**
   * Running and following a primary. `received` is how much of the primary's
   * log it holds, in bytes: the replica with the most is the one to promote.
   */
  | { readonly kind: 'standby'; readonly streaming: boolean; readonly lagBytes: number | undefined; readonly received: number }
  /** Has data, but its container is not running. */
  | { readonly kind: 'stopped'; readonly fenced: boolean }
  /** No data yet. */
  | { readonly kind: 'empty' }
  /** The server did not answer. */
  | { readonly kind: 'unreachable' };

/**
 * One line the CLI parses into a `NodeState`. Runs on the node's server.
 *
 * `primary <timeline>`, `standby <t|f> <received bytes> <lag bytes>`,
 * `stopped <fenced|free>` or `empty`.
 */
export function probeCommand(accessory: string, dataMount: string): string {
  const name = shellQuote(container(accessory));
  const volume = shellQuote(dataMount.split(':')[0] ?? '');
  const sql =
    'select case when pg_is_in_recovery() ' +
    "then 'standby ' || coalesce((select 't' from pg_stat_wal_receiver where status = 'streaming'), 'f') || ' ' || " +
    "pg_wal_lsn_diff(greatest(pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn()), '0/0')::bigint || ' ' || " +
    'coalesce(pg_wal_lsn_diff(pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn())::bigint::text, \'\') ' +
    // The timeline in use now, from the name of the current log file. The control
    // file's value is only updated by the first checkpoint after a promotion,
    // which can be minutes later: until then a new primary looked as old as the old one.
    "else 'primary ' || ('x' || substr(pg_walfile_name(pg_current_wal_lsn()), 1, 8))::bit(32)::int end";
  // A node that was started a moment ago may not answer yet: ask for up to 20 seconds.
  return (
    `if [ "$(sudo docker inspect -f '{{.State.Running}}' ${name} 2>/dev/null)" = true ]; then ` +
    `out=; for i in $(seq 1 10); do out=$(sudo docker exec ${name} psql -U postgres -d postgres -Atc ${shellQuote(sql)} 2>/dev/null) && [ -n "$out" ] && break; sleep 2; done; ` +
    `[ -n "$out" ] && echo "$out" || echo "stopped free"; ` +
    `elif sudo docker volume inspect ${volume} >/dev/null 2>&1 && ` +
    `[ -n "$(sudo find "$(sudo docker volume inspect -f '{{.Mountpoint}}' ${volume})" -maxdepth 3 -name PG_VERSION 2>/dev/null | head -1)" ]; then ` +
    `if sudo test -e ${fenceFile(accessory)}; then echo "stopped fenced"; else echo "stopped free"; fi; ` +
    `else echo empty; fi`
  );
}

export function parseProbe(output: string): NodeState {
  const [kind, first, second, third] = output.trim().split(/\s+/);
  if (kind === 'primary') {
    const timeline = Number.parseInt(first ?? '', 10);
    return { kind: 'primary', timeline: Number.isInteger(timeline) ? timeline : 0 };
  }
  if (kind === 'standby') {
    const received = Number.parseInt(second ?? '', 10);
    const lag = Number.parseInt(third ?? '', 10);
    return {
      kind: 'standby',
      streaming: first === 't',
      received: Number.isInteger(received) ? received : 0,
      lagBytes: Number.isInteger(lag) ? lag : undefined,
    };
  }
  if (kind === 'stopped') {
    return { kind: 'stopped', fenced: first === 'fenced' };
  }
  if (kind === 'empty') {
    return { kind: 'empty' };
  }
  return { kind: 'unreachable' };
}

/** What deploy does with one node. */
export type NodeAction =
  /** Start it (or leave it running): its data decides its role. */
  | 'start'
  /** Start it on an empty disk: PostgreSQL creates a new database. Only ever the first node, the first time. */
  | 'create'
  /** Copy the primary's data onto its empty disk, then start it as a standby. */
  | 'seed'
  /** Do not touch it. */
  | 'leave';

export interface ClusterPlan {
  /** The accessory name of the node apps must write to, when one is known. */
  readonly primary: string | undefined;
  readonly actions: Readonly<Record<string, NodeAction>>;
  /** Things the operator must know. */
  readonly warnings: readonly string[];
  /** Set when deploy must stop instead of guessing. */
  readonly refuse?: string;
}

/**
 * Decide what to do with the nodes from what they are now. The first node in
 * the list is the one created when none holds data.
 *
 * The rules, in order:
 * - Several primaries: all but one are old primaries that came back after a
 *   failover. The one promoted last (highest timeline) is the real one; the
 *   others are left alone and reported. Same timeline: refuse.
 * - One primary: an empty node is seeded from it. A stopped node stays stopped.
 * - No primary and no data anywhere: the first node is created, the others
 *   seeded from it.
 * - No primary but data somewhere: nothing is created or promoted here. A new
 *   empty database next to an existing one would be served to the apps.
 */
export function planCluster(
  nodes: ReadonlyArray<{ readonly accessory: string; readonly state: NodeState }>,
): ClusterPlan {
  const warnings: string[] = [];
  const actions: Record<string, NodeAction> = {};
  for (const node of nodes) {
    actions[node.accessory] = 'leave';
  }
  const timelineOf = (state: NodeState): number => (state.kind === 'primary' ? state.timeline : -1);
  const primaries = nodes.filter((node) => node.state.kind === 'primary');
  const summary = nodes.map((node) => `${node.accessory} is ${describe(node.state)}`).join(', ');

  let primary = primaries[0];
  if (primaries.length > 1) {
    const top = Math.max(...primaries.map((node) => timelineOf(node.state)));
    const latest = primaries.filter((node) => timelineOf(node.state) === top);
    if (latest.length > 1) {
      return {
        primary: undefined,
        actions,
        warnings,
        refuse:
          `${latest.map((node) => node.accessory).join(' and ')} all accept writes and none was promoted after the others. ` +
          'Stop the ones that must not be used, then run: shipnode db rejoin',
      };
    }
    primary = latest[0];
    for (const stale of primaries) {
      if (stale !== primary) {
        warnings.push(
          `${stale.accessory} is an old primary that came back after a failover. Apps use ${primary?.accessory ?? ''}. ` +
          'Run: shipnode db rejoin',
        );
      }
    }
  }

  if (primary !== undefined) {
    actions[primary.accessory] = 'start';
    for (const other of nodes) {
      if (other === primary) {
        continue;
      }
      switch (other.state.kind) {
        case 'empty':
          actions[other.accessory] = 'seed';
          break;
        case 'standby':
          actions[other.accessory] = 'start';
          if (!other.state.streaming) {
            warnings.push(`${other.accessory} is not receiving changes from ${primary.accessory}. Run: shipnode db status`);
          }
          break;
        case 'stopped':
          warnings.push(
            other.state.fenced
              ? `${other.accessory} was shut out in a failover and is stopped. Run: shipnode db rejoin`
              : `${other.accessory} is stopped. Start it with: shipnode accessory restart ${other.accessory}, or rebuild it with: shipnode db rejoin`,
          );
          break;
        case 'unreachable':
          warnings.push(`${other.accessory} cannot be reached.`);
          break;
        case 'primary':
          break;
      }
    }
    return { primary: primary.accessory, actions, warnings };
  }

  const [first, ...rest] = nodes;
  if (first !== undefined && nodes.every((node) => node.state.kind === 'empty')) {
    actions[first.accessory] = 'create';
    for (const node of rest) {
      actions[node.accessory] = 'seed';
    }
    return { primary: first.accessory, actions, warnings };
  }

  // No primary, and at least one node holds data or cannot be seen.
  const standbys = nodes.filter((node) => node.state.kind === 'standby');
  for (const standby of standbys) {
    actions[standby.accessory] = 'start';
  }
  return {
    primary: undefined,
    actions,
    warnings,
    refuse: standbys.length > 0
      ? `No database accepts writes: ${summary}. To make a replica the primary run: shipnode db promote`
      : `No database accepts writes: ${summary}. ShipNode will not create a new empty one next to existing data. Run: shipnode db status`,
  };
}

export function describe(state: NodeState): string {
  switch (state.kind) {
    case 'primary':
      return 'the primary';
    case 'standby':
      return state.streaming ? 'a replica' : 'a replica that is not receiving changes';
    case 'stopped':
      return state.fenced ? 'stopped (shut out in a failover)' : 'stopped';
    case 'empty':
      return 'empty';
    case 'unreachable':
      return 'unreachable';
  }
}

/**
 * Run on the primary after it is healthy: the replication role, and a
 * `pg_hba.conf` line that lets it log in. The line is copied to the replica
 * with the data, so it is already there after a failover.
 */
export function replicationSetupCommand(accessory: string, superPassword: string): string {
  const name = shellQuote(container(accessory));
  const password = replicationPassword(superPassword);
  const sql =
    `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${REPLICATION_ROLE}') THEN ` +
    `CREATE ROLE ${REPLICATION_ROLE} REPLICATION LOGIN; END IF; END $$; ` +
    `ALTER ROLE ${REPLICATION_ROLE} REPLICATION LOGIN PASSWORD '${password}';`;
  const hba = `host replication ${REPLICATION_ROLE} all scram-sha-256`;
  return (
    `sudo docker exec ${name} psql -v ON_ERROR_STOP=1 -q -U postgres -d postgres -c ${shellQuote(sql)} && ` +
    `sudo docker exec ${name} sh -c ${shellQuote(
      `grep -qF "${hba}" "$PGDATA/pg_hba.conf" || echo "${hba}" >> "$PGDATA/pg_hba.conf"`,
    )} && ` +
    `sudo docker exec ${name} psql -q -U postgres -d postgres -Atc 'select pg_reload_conf()' >/dev/null`
  );
}

/**
 * Copy the primary's data (reached at `from`) onto this node's empty volume. Runs on the replica's
 * server, in a one-off container of the same image. `-R` writes the standby
 * settings, so the node follows the primary when it is started.
 */
export function seedCommand(accessory: string, config: AccessoryConfig, node: PostgresClusterNode, from: string): string {
  const mount = (config.directories ?? [])[0] ?? '';
  const [volume, dataDir] = mount.split(':');
  const password = replicationPassword(config.env?.POSTGRES_PASSWORD ?? '');
  // The image keeps its data one level down from the mount on PostgreSQL 18+.
  const script =
    'set -e; target="${PGDATA:-/var/lib/postgresql/data}"; mkdir -p "$target"; chown postgres:postgres "$target"; chmod 700 "$target"; ' +
    `exec gosu postgres pg_basebackup -h ${shellQuote(from)} -p ${node.port} -U ${REPLICATION_ROLE} ` +
    '-D "$target" -R -X stream -c fast';
  return (
    `sudo docker volume inspect ${shellQuote(volume ?? '')} >/dev/null 2>&1 || sudo docker volume create ${shellQuote(volume ?? '')} >/dev/null; ` +
    `sudo docker run --rm --network host -e ${shellQuote(`PGPASSWORD=${password}`)} ` +
    `-v ${shellQuote(`${volume ?? ''}:${dataDir ?? ''}`)} --entrypoint sh ${shellQuote(config.image)} -c ${shellQuote(script)}` +
    ` # seed ${accessory}`
  );
}

/** Stop a node and mark it so no deploy starts it again. Runs on that node's server. */
export function fenceCommand(accessory: string): string {
  const name = shellQuote(container(accessory));
  return (
    `sudo mkdir -p /etc/shipnode && sudo touch ${fenceFile(accessory)} && ` +
    `{ sudo docker update --restart=no ${name} >/dev/null 2>&1 || true; } && ` +
    `{ sudo docker stop -t 30 ${name} >/dev/null 2>&1 || true; }`
  );
}

/** Make a standby the primary and wait until it accepts writes. */
export function promoteCommand(accessory: string): string {
  const name = shellQuote(container(accessory));
  return (
    `sudo docker exec ${name} psql -v ON_ERROR_STOP=1 -U postgres -d postgres -Atc 'select pg_promote(true, 60)' | grep -qx t`
  );
}

/**
 * Make a standby follow another primary: after a failover the replica that was
 * not promoted still points at the old one. PostgreSQL re-reads the setting on
 * reload and switches to the new primary's timeline by itself.
 */
export function followCommand(accessory: string, superPassword: string, primaryAddress: string, port: number): string {
  const name = shellQuote(container(accessory));
  const conninfo = `host=${primaryAddress} port=${port} user=${REPLICATION_ROLE} password=${replicationPassword(superPassword)}`;
  return (
    `sudo docker exec ${name} psql -v ON_ERROR_STOP=1 -q -U postgres -d postgres ` +
    `-c ${shellQuote(`ALTER SYSTEM SET primary_conninfo = '${conninfo}'`)} -c 'select pg_reload_conf()' >/dev/null`
  );
}

/** What `synchronous_standby_names` is set to on a synchronous cluster. */
export const SYNCHRONOUS_STANDBYS = 'ANY 1 (*)';

/**
 * Turn synchronous replication on when at least one replica is connected, and
 * off when none is. Runs on the primary; prints how many replicas are
 * connected. `waitSeconds` gives replicas that were just (re)started time to
 * connect.
 *
 * With it on, a write is confirmed only once one replica has it. With no
 * replica connected every write would wait forever, so it is turned off and
 * the caller warns. `ALTER SYSTEM` itself never waits for a replica.
 */
export function synchronousCommand(accessory: string, waitSeconds: number): string {
  const name = shellQuote(container(accessory));
  const psql = `sudo docker exec ${name} psql -v ON_ERROR_STOP=1 -U postgres -d postgres -Atq`;
  const count = `${psql} -c "select count(*) from pg_stat_replication where state = 'streaming'"`;
  return (
    `n=0; for i in $(seq 0 ${Math.max(0, Math.floor(waitSeconds))}); do n=$(${count}); [ "\${n:-0}" -ge 1 ] && break; sleep 1; done; ` +
    `if [ "\${n:-0}" -ge 1 ]; then ${psql} -c "ALTER SYSTEM SET synchronous_standby_names = '${SYNCHRONOUS_STANDBYS}'"; ` +
    `else ${psql} -c 'ALTER SYSTEM RESET synchronous_standby_names'; fi && ` +
    `${psql} -c 'select pg_reload_conf()' >/dev/null && echo "\${n:-0}"`
  );
}

/** Remove a node's container, data and fence, so it can be seeded again. */
export function wipeCommand(accessory: string, config: AccessoryConfig): string {
  const name = shellQuote(container(accessory));
  const [volume] = ((config.directories ?? [])[0] ?? '').split(':');
  return (
    `{ sudo docker rm -f ${name} >/dev/null 2>&1 || true; } && ` +
    `{ sudo docker volume rm ${shellQuote(volume ?? '')} >/dev/null 2>&1 || true; } && ` +
    `sudo rm -f ${fenceFile(accessory)}`
  );
}

const hostsBegin = (cluster: string): string => `# shipnode-database ${cluster} begin`;
const hostsEnd = (cluster: string): string => `# shipnode-database ${cluster} end`;

/**
 * Point the cluster's name at `address` on this server. Also written to the
 * cloud-init template, which some images rebuild `/etc/hosts` from at boot.
 */
export function writePrimaryHostCommand(cluster: string, address: string): string {
  const block = `${hostsBegin(cluster)}\\n${address} ${primaryHostName(cluster)}\\n${hostsEnd(cluster)}`;
  const edit = (file: string): string =>
    `sudo sed -i '/^${hostsBegin(cluster)}$/,/^${hostsEnd(cluster)}$/d' ${file} && printf '${block}\\n' | sudo tee -a ${file} >/dev/null`;
  const template = '/etc/cloud/templates/hosts.debian.tmpl';
  return `${edit('/etc/hosts')}; if [ -f ${template} ]; then ${edit(template)}; fi`;
}

/** What the primary says about its replicas now, which the config cannot know. */
export interface ReplicationReport {
  /** Writes wait for a replica. Deploy turns this off when no replica is connected. */
  readonly synchronous: boolean;
  /** Bytes each connected replica has yet to apply, by its address. */
  readonly streaming: ReadonlyMap<string, number>;
}

/** Runs on the primary. `sync <t|f>`, then `<address> <bytes behind>` per connected replica. */
export function reportCommand(accessory: string): string {
  const sql =
    "select 'sync ' || (current_setting('synchronous_standby_names') <> '')::text " +
    "union all select coalesce(host(client_addr), 'local') || ' ' || coalesce(pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn)::bigint, 0) " +
    "from pg_stat_replication where state = 'streaming'";
  return `sudo docker exec ${shellQuote(container(accessory))} psql -U postgres -d postgres -Atc ${shellQuote(sql)}`;
}

export function parseReport(output: string): ReplicationReport | null {
  const lines = output.trim().split('\n').map((line) => line.trim().split(' '));
  const sync = lines.find(([key]) => key === 'sync');
  if (sync === undefined) {
    return null;
  }
  return {
    synchronous: sync[1] === 'true',
    streaming: new Map(lines.flatMap(([address, bytes]) => (address === 'sync' || bytes === undefined ? [] : [[address, Number(bytes) || 0] as const]))),
  };
}
