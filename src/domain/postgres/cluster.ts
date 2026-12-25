import { Cause, Context, Data, Effect, Exit } from 'effect';
import type { AccessoryConfig, PostgresClusterNode, ShipnodeConfig } from '../../shared/types.js';
import type { RemoteExecutor } from '../remote/executor.js';
import { buildAccessoryRunCommand, waitForHealthCommand } from '../../services/accessory.service.js';
import { dockerUserRules } from '../../infrastructure/provisioning/security.js';
import { fleetFirewallRules } from '../networking.js';
import { expandTarget } from '../servers.js';
import {
  describe,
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
  /** The node created first, then the other. */
  readonly nodes: readonly [ClusterNode, ClusterNode];
  /** Servers whose apps connect to this database. */
  readonly consumers: readonly string[];
}

/** Every `postgres()` with a replica in the workspace. */
export function clustersOf(config: ShipnodeConfig): Cluster[] {
  const found: Cluster[] = [];
  for (const [accessory, accessoryConfig] of Object.entries(config.accessories ?? {})) {
    const node = accessoryConfig.cluster;
    if (node === undefined || !node.first) {
      continue;
    }
    const peerConfig = config.accessories?.[node.peer];
    const server = accessoryConfig.on;
    const peerServer = peerConfig?.on;
    if (peerConfig?.cluster === undefined || server === undefined || peerServer === undefined) {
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
    found.push({
      name: node.cluster,
      nodes: [
        { accessory, server, config: accessoryConfig, node },
        { accessory: node.peer, server: peerServer, config: peerConfig, node: peerConfig.cluster },
      ],
      consumers: [...consumers],
    });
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

const seedNode = (config: ShipnodeConfig, node: ClusterNode) =>
  Effect.gen(function* () {
    const servers = yield* Servers;
    yield* servers.say(`Copying the database to ${node.accessory} on ${node.server}`);
    yield* servers.run(node.server, `copy the database to ${node.accessory}`, seedCommand(node.accessory, node.config, node.node));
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

const byAccessory = (cluster: Cluster, accessory: string | undefined): ClusterNode | undefined =>
  cluster.nodes.find((node) => node.accessory === accessory);

/**
 * Deploy's step for one replicated database: start what should run, copy the
 * data to an empty node, and point the apps at the primary.
 */
export const ensureCluster = (config: ShipnodeConfig, cluster: Cluster) =>
  Effect.gen(function* () {
    const servers = yield* Servers;
    const [first, second] = cluster.nodes;
    const plan = planCluster(
      { accessory: first.accessory, state: yield* probe(first) },
      { accessory: second.accessory, state: yield* probe(second) },
    );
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
    yield* preparePrimary(primary);
    const other = primary === first ? second : first;
    const action = plan.actions[other.accessory];
    if (action === 'seed') {
      yield* seedNode(config, other);
    } else if (action === 'start') {
      yield* startNode(config, other);
    }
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
    const statuses: NodeStatus[] = [];
    for (const node of cluster.nodes) {
      statuses.push({ accessory: node.accessory, server: node.server, state: yield* probe(node) });
    }
    return statuses;
  });

/**
 * Failover: make the replica the primary.
 *
 * The old primary is shut out first, so two databases never accept writes at
 * once. If its server cannot be reached nobody can shut it out, and the
 * operator has to say so with `force`: they are the one who knows whether the
 * server is really gone.
 */
export const promoteReplica = (cluster: Cluster, options: { readonly force: boolean }) =>
  Effect.gen(function* () {
    const servers = yield* Servers;
    const [first, second] = cluster.nodes;
    const states = new Map<ClusterNode, NodeState>([
      [first, yield* probe(first)],
      [second, yield* probe(second)],
    ]);
    const standby = cluster.nodes.find((node) => states.get(node)?.kind === 'standby');
    const primaries = cluster.nodes.filter((node) => states.get(node)?.kind === 'primary');
    if (standby === undefined) {
      const [only] = primaries;
      if (primaries.length === 1 && only !== undefined) {
        // Already promoted, perhaps by a run that was cut short: finish it.
        yield* pointApps(cluster, only);
        return { primary: only, old: only === first ? second : first, fenced: false, alreadyPrimary: true };
      }
      return yield* Effect.fail(new ClusterRefused({
        message: `There is no replica to promote: ${first.accessory} is ${describe(states.get(first) ?? { kind: 'unreachable' })}, ` +
          `${second.accessory} is ${describe(states.get(second) ?? { kind: 'unreachable' })}.`,
      }));
    }
    const old = standby === first ? second : first;
    const oldState = states.get(old) ?? { kind: 'unreachable' };
    let fenced = false;
    if (oldState.kind === 'unreachable') {
      if (!options.force) {
        return yield* Effect.fail(new ClusterRefused({
          message:
            `${old.accessory} on ${old.server} cannot be reached, so it cannot be shut out. ` +
            'If it is still running somewhere, two databases would accept writes. ' +
            'When you are sure that server is down, run: shipnode db promote --force',
        }));
      }
      yield* servers.warn(`${old.accessory} could not be shut out. Do not start ${old.server} again without running: shipnode db rejoin`);
    } else {
      yield* servers.say(`Shutting out ${old.accessory} on ${old.server}`);
      yield* servers.run(old.server, `shut out ${old.accessory}`, fenceCommand(old.accessory));
      fenced = true;
    }
    yield* servers.say(`Promoting ${standby.accessory} on ${standby.server}`);
    yield* servers.run(standby.server, `promote ${standby.accessory}`, promoteCommand(standby.accessory));
    yield* pointApps(cluster, standby);
    return { primary: standby, old, fenced, alreadyPrimary: false };
  });

/**
 * Rebuild the node that is not the primary as its replica. Its data is
 * deleted: after a failover it holds writes the new primary never saw, and
 * they cannot be merged.
 */
export const rejoinNode = (config: ShipnodeConfig, cluster: Cluster) =>
  Effect.gen(function* () {
    const servers = yield* Servers;
    const [first, second] = cluster.nodes;
    const plan = planCluster(
      { accessory: first.accessory, state: yield* probe(first) },
      { accessory: second.accessory, state: yield* probe(second) },
    );
    const primary = byAccessory(cluster, plan.primary);
    if (primary === undefined) {
      return yield* Effect.fail(new ClusterRefused({ message: plan.refuse ?? `No primary found for ${cluster.name}.` }));
    }
    const other = primary === first ? second : first;
    yield* servers.say(`Deleting the old data of ${other.accessory} on ${other.server}`);
    yield* servers.run(other.server, `stop ${other.accessory}`, fenceCommand(other.accessory));
    yield* servers.run(other.server, `delete the data of ${other.accessory}`, wipeCommand(other.accessory, other.config));
    yield* openFirewall(config, primary);
    yield* preparePrimary(primary);
    yield* seedNode(config, other);
    return { primary, rejoined: other };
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
