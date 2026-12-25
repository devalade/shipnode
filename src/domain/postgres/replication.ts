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

/** The accessory name of a cluster's second node. */
export function replicaAccessoryName(cluster: string): string {
  return `${cluster}-replica`;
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
  /** Running and following a primary. */
  | { readonly kind: 'standby'; readonly streaming: boolean; readonly lagBytes: number | undefined }
  /** Has data, but its container is not running. */
  | { readonly kind: 'stopped'; readonly fenced: boolean }
  /** No data yet. */
  | { readonly kind: 'empty' }
  /** The server did not answer. */
  | { readonly kind: 'unreachable' };

/**
 * One line the CLI parses into a `NodeState`. Runs on the node's server.
 *
 * `primary <timeline>`, `standby <t|f> <lag bytes>`, `stopped <fenced|free>`
 * or `empty`.
 */
export function probeCommand(accessory: string, dataMount: string): string {
  const name = shellQuote(container(accessory));
  const volume = shellQuote(dataMount.split(':')[0] ?? '');
  const sql =
    'select case when pg_is_in_recovery() ' +
    "then 'standby ' || coalesce((select 't' from pg_stat_wal_receiver where status = 'streaming'), 'f') || ' ' || " +
    'coalesce(pg_wal_lsn_diff(pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn())::bigint::text, \'\') ' +
    "else 'primary ' || (select timeline_id from pg_control_checkpoint()) end";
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
  const [kind, first, second] = output.trim().split(/\s+/);
  if (kind === 'primary') {
    const timeline = Number.parseInt(first ?? '', 10);
    return { kind: 'primary', timeline: Number.isInteger(timeline) ? timeline : 0 };
  }
  if (kind === 'standby') {
    const lag = Number.parseInt(second ?? '', 10);
    return { kind: 'standby', streaming: first === 't', lagBytes: Number.isInteger(lag) ? lag : undefined };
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
 * Decide what to do with both nodes from what they are now.
 *
 * The rules, in order:
 * - Two primaries: one of them is an old primary that came back after a
 *   failover. The one promoted later (higher timeline) is the real one; the
 *   other is left alone and reported. Same timeline: refuse.
 * - One primary: an empty peer is seeded from it. A stopped peer that was
 *   fenced stays stopped.
 * - No primary and no data anywhere: the first node is created.
 * - No primary but data somewhere: nothing is created or promoted here. A new
 *   empty database next to an existing one would be served to the apps.
 */
export function planCluster(
  first: { readonly accessory: string; readonly state: NodeState },
  second: { readonly accessory: string; readonly state: NodeState },
): ClusterPlan {
  const nodes = [first, second];
  const primaries = nodes.filter((node) => node.state.kind === 'primary');
  const warnings: string[] = [];
  const actions: Record<string, NodeAction> = {};

  if (primaries.length === 2) {
    const [a, b] = primaries;
    const ta = a?.state.kind === 'primary' ? a.state.timeline : 0;
    const tb = b?.state.kind === 'primary' ? b.state.timeline : 0;
    if (ta === tb || a === undefined || b === undefined) {
      return {
        primary: undefined,
        actions: { [first.accessory]: 'leave', [second.accessory]: 'leave' },
        warnings,
        refuse:
          `Both ${first.accessory} and ${second.accessory} accept writes and neither was promoted after the other. ` +
          'Stop the one that must not be used, then run: shipnode db rejoin',
      };
    }
    const real = ta > tb ? a : b;
    const stale = ta > tb ? b : a;
    warnings.push(
      `${stale.accessory} is an old primary that came back after a failover. Apps use ${real.accessory}. ` +
      'Run: shipnode db rejoin',
    );
    return { primary: real.accessory, actions: { [real.accessory]: 'start', [stale.accessory]: 'leave' }, warnings };
  }

  const [primary] = primaries;
  if (primary !== undefined) {
    const other = primary === first ? second : first;
    actions[primary.accessory] = 'start';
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
        actions[other.accessory] = 'leave';
        warnings.push(
          other.state.fenced
            ? `${other.accessory} was shut out in a failover and is stopped. Run: shipnode db rejoin`
            : `${other.accessory} is stopped. Start it with: shipnode accessory restart ${other.accessory}, or rebuild it with: shipnode db rejoin`,
        );
        break;
      case 'unreachable':
        actions[other.accessory] = 'leave';
        warnings.push(`${other.accessory} cannot be reached. ${primary.accessory} runs without a replica.`);
        break;
      case 'primary':
        break;
    }
    return { primary: primary.accessory, actions, warnings };
  }

  if (first.state.kind === 'empty' && second.state.kind === 'empty') {
    return { primary: first.accessory, actions: { [first.accessory]: 'create', [second.accessory]: 'seed' }, warnings };
  }

  // No primary, and at least one node holds data or cannot be seen.
  actions[first.accessory] = 'leave';
  actions[second.accessory] = 'leave';
  const standby = nodes.find((node) => node.state.kind === 'standby');
  if (standby !== undefined) {
    const other = standby === first ? second : first;
    return {
      primary: undefined,
      actions: { ...actions, [standby.accessory]: 'start' },
      warnings,
      refuse:
        `${other.accessory} is ${describe(other.state)} and ${standby.accessory} is a replica: no database accepts writes. ` +
        `To make ${standby.accessory} the primary run: shipnode db promote`,
    };
  }
  return {
    primary: undefined,
    actions,
    warnings,
    refuse:
      `${first.accessory} is ${describe(first.state)} and ${second.accessory} is ${describe(second.state)}: ` +
      'no database accepts writes, and ShipNode will not create a new empty one next to existing data. Run: shipnode db status',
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
 * Copy the primary's data onto this node's empty volume. Runs on the replica's
 * server, in a one-off container of the same image. `-R` writes the standby
 * settings, so the node follows the primary when it is started.
 */
export function seedCommand(accessory: string, config: AccessoryConfig, node: PostgresClusterNode): string {
  const mount = (config.directories ?? [])[0] ?? '';
  const [volume, dataDir] = mount.split(':');
  const password = replicationPassword(config.env?.POSTGRES_PASSWORD ?? '');
  // The image keeps its data one level down from the mount on PostgreSQL 18+.
  const script =
    'set -e; target="${PGDATA:-/var/lib/postgresql/data}"; mkdir -p "$target"; chown postgres:postgres "$target"; chmod 700 "$target"; ' +
    `exec gosu postgres pg_basebackup -h ${shellQuote(node.peerAddress)} -p ${node.port} -U ${REPLICATION_ROLE} ` +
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
