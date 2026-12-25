import { Cause, Context, Data, Effect, Exit } from 'effect';
import type { AccessoryConfig, PostgresClusterNode, ShipnodeConfig } from '../../shared/types.js';
import type { RemoteExecutor } from '../remote/executor.js';
import { buildAccessoryRunCommand, waitForHealthCommand } from '../../services/accessory.service.js';
import { dockerUserRules } from '../../infrastructure/provisioning/security.js';
import { fleetFirewallRules } from '../networking.js';
import { expandTarget } from '../servers.js';
import {
  describe,
  followCommand,
  synchronousCommand,
  fenceCommand,
  parseProbe,
  planCluster,
  probeCommand,
  promoteCommand,
  replicationSetupCommand,
  seedCommand,
  wipeCommand,
  writePrimaryHostCommand,
  type NodeState,
} from './replication.js';

/** A server did not accept the SSH connection. */
export class ServerUnreachable extends Data.TaggedError('ServerUnreachable')<{
  readonly server: string;
  readonly detail: string;
}> {}

/** A command on a server exited non-zero. */
export class ClusterCommandFailed extends Data.TaggedError('ClusterCommandFailed')<{
  readonly server: string;
  readonly step: string;
  readonly detail: string;
}> {}

/** ShipNode will not go on, because guessing could lose or split the data. */
export class ClusterRefused extends Data.TaggedError('ClusterRefused')<{
  readonly message: string;
}> {}

export type ClusterError = ServerUnreachable | ClusterCommandFailed | ClusterRefused;

/** The servers of the workspace, as the cluster steps see them. */
export class Servers extends Context.Service<Servers, {
  /** Run a command on a server; fail on a non-zero exit or when it cannot be reached. */
  readonly run: (
    server: string,
    step: string,
    command: string,
  ) => Effect.Effect<string, ServerUnreachable | ClusterCommandFailed>;
  /** Tell the operator something. */
  readonly say: (message: string) => Effect.Effect<void>;
  readonly warn: (message: string) => Effect.Effect<void>;
}>()('shipnode/postgres/Servers') {}

export interface ClusterNode {
  readonly accessory: string;
  readonly server: string;
  readonly config: AccessoryConfig;
  readonly node: PostgresClusterNode;
}

export interface Cluster {
  readonly name: string;
  /** The node created first, then the replicas. */
  readonly nodes: readonly ClusterNode[];
  /** Servers whose apps connect to this database. */
  readonly consumers: readonly string[];
  /** True when a write waits for one replica before it is confirmed. */
  readonly synchronous: boolean;
}

/** Every `postgres()` with replicas in the workspace. */
export function clustersOf(config: ShipnodeConfig): Cluster[] {
  const found: Cluster[] = [];
  for (const [accessory, accessoryConfig] of Object.entries(config.accessories ?? {})) {
    const node = accessoryConfig.cluster;
    const server = accessoryConfig.on;
    if (node === undefined || !node.first || server === undefined) {
      continue;
    }
    const nodes: ClusterNode[] = [{ accessory, server, config: accessoryConfig, node }];
    for (const peer of node.peers) {
      const peerConfig = config.accessories?.[peer];
      if (peerConfig?.cluster !== undefined && peerConfig.on !== undefined) {
        nodes.push({ accessory: peer, server: peerConfig.on, config: peerConfig, node: peerConfig.cluster });
      }
    }
    if (nodes.length !== node.peers.length + 1) {
      continue;
    }
    const consumers = new Set<string>();
    for (const app of config.apps) {
      if (app.dependsOn?.includes(accessory) === true) {
        for (const target of expandTarget(config, app.on)) {
          consumers.add(target);
        }
      }
    }
    found.push({ name: node.cluster, nodes, consumers: [...consumers], synchronous: node.synchronous });
  }
  return found;
}

const dataMount = (node: ClusterNode): string => (node.config.directories ?? [])[0] ?? '';

const probe = (node: ClusterNode): Effect.Effect<NodeState, never, Servers> =>
  Effect.gen(function* () {
    const servers = yield* Servers;
    return yield* servers.run(node.server, 'probe', probeCommand(node.accessory, dataMount(node))).pipe(
      Effect.map(parseProbe),
      Effect.catch(() => Effect.succeed<NodeState>({ kind: 'unreachable' })),
    );
  });

const openFirewall = (config: ShipnodeConfig, node: ClusterNode) =>
  Effect.gen(function* () {
    const servers = yield* Servers;
    const [script] = dockerUserRules(fleetFirewallRules(config, node.server));
    if (script !== undefined) {
      yield* servers.run(node.server, 'firewall', script);
    }
  });

const startNode = (config: ShipnodeConfig, node: ClusterNode) =>
  Effect.gen(function* () {
    const servers = yield* Servers;
    yield* servers.run(
      node.server,
      `start ${node.accessory}`,
      buildAccessoryRunCommand(node.accessory, node.config, config.registry, config.project),
    );
    if (node.config.healthCheck !== undefined) {
      yield* servers.run(
        node.server,
        `wait for ${node.accessory}`,
        waitForHealthCommand(node.accessory, node.config.healthCheck.command),
      );
    }
    yield* openFirewall(config, node);
  });

/** Roles, databases and the replication login: only a primary can be written to. */
const preparePrimary = (node: ClusterNode) =>
  Effect.gen(function* () {
    const servers = yield* Servers;
    if (node.config.init !== undefined) {
      yield* servers.run(node.server, `prepare ${node.accessory}`, node.config.init.command);
    }
    yield* servers.run(
      node.server,
      `replication login on ${node.accessory}`,
      replicationSetupCommand(node.accessory, node.config.env?.POSTGRES_PASSWORD ?? ''),
    );
  });

const seedNode = (config: ShipnodeConfig, node: ClusterNode, primary: ClusterNode) =>
  Effect.gen(function* () {
    const servers = yield* Servers;
    yield* servers.say(`Copying the database to ${node.accessory} on ${node.server}`);
    yield* servers.run(
      node.server,
      `copy the database to ${node.accessory}`,
      seedCommand(node.accessory, node.config, node.node, primary.node.address),
    );
    yield* startNode(config, node);
    const state = yield* probe(node);
    if (state.kind !== 'standby' || !state.streaming) {
      yield* servers.warn(`${node.accessory} was copied but is ${describe(state)}. Run: shipnode db status`);
    }
  });

const pointApps = (cluster: Cluster, primary: ClusterNode) =>
  Effect.gen(function* () {
    const servers = yield* Servers;
    for (const server of cluster.consumers) {
      yield* servers.run(server, 'point apps at the primary', writePrimaryHostCommand(cluster.name, primary.node.address));
    }
  });

/**
 * On a synchronous cluster: confirm writes only once a replica has them, as
 * long as one is connected. With none connected it is turned off, with a
 * warning, because every write would otherwise wait forever.
 */
const applySynchronous = (cluster: Cluster, primary: ClusterNode, waitSeconds: number) =>
  Effect.gen(function* () {
    if (!cluster.synchronous) {
      return;
    }
    const servers = yield* Servers;
    const connected = Number.parseInt(
      (yield* servers.run(primary.server, 'set synchronous replication', synchronousCommand(primary.accessory, waitSeconds))).trim().split('\n').at(-1) ?? '0',
      10,
    );
    if (!(connected >= 1)) {
      yield* servers.warn(
        `No replica of ${cluster.name} is connected: writes are confirmed without a second copy until one is back. Run: shipnode db status`,
      );
    }
  });

const probeAll = (cluster: Cluster) =>
  Effect.gen(function* () {
    const states = new Map<ClusterNode, NodeState>();
    for (const node of cluster.nodes) {
      states.set(node, yield* probe(node));
    }
    return states;
  });

const planOf = (cluster: Cluster, states: ReadonlyMap<ClusterNode, NodeState>) =>
  planCluster(cluster.nodes.map((node) => ({ accessory: node.accessory, state: states.get(node) ?? { kind: 'unreachable' } })));

const byAccessory = (cluster: Cluster, accessory: string | undefined): ClusterNode | undefined =>
  cluster.nodes.find((node) => node.accessory === accessory);

/**
 * Deploy's step for one replicated database: start what should run, copy the
 * data to empty nodes, and point the apps at the primary.
 */
export const ensureCluster = (config: ShipnodeConfig, cluster: Cluster) =>
  Effect.gen(function* () {
    const servers = yield* Servers;
    const plan = planOf(cluster, yield* probeAll(cluster));
    for (const warning of plan.warnings) {
      yield* servers.warn(warning);
    }
    if (plan.refuse !== undefined) {
      return yield* Effect.fail(new ClusterRefused({ message: plan.refuse }));
    }
    const primary = byAccessory(cluster, plan.primary);
    if (primary === undefined) {
      return yield* Effect.fail(new ClusterRefused({ message: `No primary found for ${cluster.name}.` }));
    }
    yield* startNode(config, primary);
    // Before anything is written: with no replica connected, a write would wait forever.
    if (plan.actions[primary.accessory] !== 'create') {
      yield* applySynchronous(cluster, primary, 0);
    }
    yield* preparePrimary(primary);
    for (const other of cluster.nodes) {
      const action = plan.actions[other.accessory];
      if (other === primary) {
        continue;
      }
      if (action === 'seed') {
        yield* seedNode(config, other, primary);
      } else if (action === 'start') {
        yield* startNode(config, other);
      }
    }
    yield* applySynchronous(cluster, primary, 10);
    yield* pointApps(cluster, primary);
    return primary;
  });

export interface NodeStatus {
  readonly accessory: string;
  readonly server: string;
  readonly state: NodeState;
}

export const clusterStatus = (cluster: Cluster) =>
  Effect.gen(function* () {
    const states = yield* probeAll(cluster);
    return cluster.nodes.map((node): NodeStatus => ({
      accessory: node.accessory,
      server: node.server,
      state: states.get(node) ?? { kind: 'unreachable' },
    }));
  });

/**
 * Failover: make a replica the primary.
 *
 * The old primary is shut out first, so two databases never accept writes at
 * once. If its server cannot be reached nobody can shut it out, and the
 * operator has to say so with `force`: they are the one who knows whether the
 * server is really gone.
 *
 * With several replicas the one holding the most of the primary's log is
 * promoted. On a synchronous cluster every confirmed write is on at least one
 * replica, so it is on that one. The other replicas are told to follow it.
 */
export const promoteReplica = (cluster: Cluster, options: { readonly force: boolean }) =>
  Effect.gen(function* () {
    const servers = yield* Servers;
    const states = yield* probeAll(cluster);
    const stateOf = (node: ClusterNode): NodeState => states.get(node) ?? { kind: 'unreachable' };
    const received = (node: ClusterNode): number => {
      const state = stateOf(node);
      return state.kind === 'standby' ? state.received : -1;
    };
    const standbys = cluster.nodes.filter((node) => stateOf(node).kind === 'standby');
    const primaries = cluster.nodes.filter((node) => stateOf(node).kind === 'primary');
    const summary = cluster.nodes.map((node) => `${node.accessory} is ${describe(stateOf(node))}`).join(', ');

    if (standbys.length === 0) {
      const [only] = primaries;
      if (primaries.length === 1 && only !== undefined) {
        // Already promoted, perhaps by a run that was cut short: finish it.
        yield* pointApps(cluster, only);
        return { primary: only, old: [] as ClusterNode[], fenced: false, alreadyPrimary: true };
      }
      return yield* Effect.fail(new ClusterRefused({ message: `There is no replica to promote: ${summary}.` }));
    }

    const target = standbys.reduce((best, node) => (received(node) > received(best) ? node : best));
    const others = cluster.nodes.filter((node) => node !== target && !standbys.includes(node));
    const unreachable = others.filter((node) => stateOf(node).kind === 'unreachable');
    // The old primary is among the nodes that are not replicas. If none of
    // them is a primary we can see, it is one of those we cannot reach.
    if (primaries.length === 0 && unreachable.length > 0 && !options.force) {
      return yield* Effect.fail(new ClusterRefused({
        message:
          `${unreachable.map((node) => `${node.accessory} on ${node.server}`).join(' and ')} cannot be reached, so the old primary cannot be shut out. ` +
          'If it is still running somewhere, two databases would accept writes. ' +
          'When you are sure that server is down, run: shipnode db promote --force',
      }));
    }
    let fenced = others.length > 0;
    for (const old of others) {
      if (stateOf(old).kind === 'unreachable') {
        fenced = false;
        yield* servers.warn(`${old.accessory} could not be shut out. Do not start ${old.server} again without running: shipnode db rejoin`);
      } else {
        yield* servers.say(`Shutting out ${old.accessory} on ${old.server}`);
        yield* servers.run(old.server, `shut out ${old.accessory}`, fenceCommand(old.accessory));
      }
    }
    yield* servers.say(`Promoting ${target.accessory} on ${target.server}`);
    yield* servers.run(target.server, `promote ${target.accessory}`, promoteCommand(target.accessory));
    for (const follower of standbys) {
      if (follower === target) {
        continue;
      }
      yield* servers.say(`${follower.accessory} on ${follower.server} now follows ${target.accessory}`);
      yield* servers.run(
        follower.server,
        `make ${follower.accessory} follow ${target.accessory}`,
        followCommand(follower.accessory, follower.config.env?.POSTGRES_PASSWORD ?? '', target.node.address, target.node.port),
      );
    }
    // The new primary copied the setting: without a connected replica its first write would wait forever.
    yield* applySynchronous(cluster, target, standbys.length > 1 ? 15 : 0);
    yield* pointApps(cluster, target);
    return { primary: target, old: others, fenced, alreadyPrimary: false };
  });

/**
 * Rebuild every node that is neither the primary nor a replica receiving its
 * changes. Their data is deleted: after a failover an old primary holds writes
 * the new primary never saw, and they cannot be merged.
 */
export const rejoinNode = (config: ShipnodeConfig, cluster: Cluster) =>
  Effect.gen(function* () {
    const servers = yield* Servers;
    const states = yield* probeAll(cluster);
    const plan = planOf(cluster, states);
    const primary = byAccessory(cluster, plan.primary);
    if (primary === undefined) {
      return yield* Effect.fail(new ClusterRefused({ message: plan.refuse ?? `No primary found for ${cluster.name}.` }));
    }
    const rejoined: ClusterNode[] = [];
    yield* openFirewall(config, primary);
    yield* applySynchronous(cluster, primary, 0);
    yield* preparePrimary(primary);
    for (const other of cluster.nodes) {
      const state = states.get(other) ?? { kind: 'unreachable' };
      if (other === primary || (state.kind === 'standby' && state.streaming)) {
        continue;
      }
      if (state.kind === 'unreachable') {
        yield* servers.warn(`${other.accessory} on ${other.server} cannot be reached and was left as it is.`);
        continue;
      }
      yield* servers.say(`Deleting the old data of ${other.accessory} on ${other.server}`);
      yield* servers.run(other.server, `stop ${other.accessory}`, fenceCommand(other.accessory));
      yield* servers.run(other.server, `delete the data of ${other.accessory}`, wipeCommand(other.accessory, other.config));
      yield* seedNode(config, other, primary);
      rejoined.push(other);
    }
    yield* applySynchronous(cluster, primary, 10);
    return { primary, rejoined };
  });

export function describeClusterError(error: ClusterError): string {
  switch (error._tag) {
    case 'ServerUnreachable':
      return `Could not reach ${error.server}: ${error.detail}`;
    case 'ClusterCommandFailed':
      return `${error.server}: could not ${error.step}. ${error.detail}`;
    case 'ClusterRefused':
      return error.message;
  }
}

const CLUSTER_TAGS = new Set(['ServerUnreachable', 'ClusterCommandFailed', 'ClusterRefused']);

function isClusterError(value: unknown): value is ClusterError {
  return typeof value === 'object' && value !== null && CLUSTER_TAGS.has((value as { _tag?: string })._tag ?? '');
}

/** The seam to the Promise-based commands: a typed failure becomes an `Error` with its message. */
export async function runCluster<A>(
  program: Effect.Effect<A, ClusterError, Servers>,
  servers: Servers['Service'],
): Promise<A> {
  const exit = await Effect.runPromiseExit(program.pipe(Effect.provideService(Servers, servers)));
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  const error = Cause.squash(exit.cause);
  if (isClusterError(error)) {
    throw new Error(describeClusterError(error));
  }
  throw error;
}

/**
 * `Servers` over SSH. Connections are opened on first use and kept until
 * `close()`. A server that does not answer is remembered, so it is not waited
 * for twice.
 */
export function serversOver(
  connect: (server: string) => Promise<{ executor: RemoteExecutor; close: () => void }>,
  io: { say: (message: string) => void; warn: (message: string) => void },
): { service: Servers['Service']; close: () => void } {
  const open = new Map<string, Promise<{ executor: RemoteExecutor; close: () => void }>>();
  const connection = (server: string) => {
    let pending = open.get(server);
    if (pending === undefined) {
      pending = connect(server);
      open.set(server, pending);
    }
    return pending;
  };
  return {
    service: {
      run: (server, step, command) =>
        Effect.tryPromise({
          try: () => connection(server),
          catch: (error) => new ServerUnreachable({ server, detail: error instanceof Error ? error.message : String(error) }),
        }).pipe(
          Effect.flatMap(({ executor }) => Effect.promise(() => executor.exec(command, { quiet: true }))),
          Effect.flatMap((result) =>
            result.exitCode === 0
              ? Effect.succeed(result.stdout)
              : Effect.fail(new ClusterCommandFailed({
                  server,
                  step,
                  detail: (result.stderr || result.stdout).trim().split('\n').slice(-5).join('\n') || `exit code ${result.exitCode}`,
                })),
          ),
        ),
      say: (message) => Effect.sync(() => io.say(message)),
      warn: (message) => Effect.sync(() => io.warn(message)),
    },
    close: () => {
      for (const pending of open.values()) {
        void pending.then((value) => value.close()).catch(() => undefined);
      }
    },
  };
}
