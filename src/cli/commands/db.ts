import chalk from 'chalk';
import { loadResolvedConfig } from '../../services/generated-secrets.js';
import { configForServer } from '../../domain/servers.js';
import { SshConnection, expectDownServers } from '../../infrastructure/ssh/connection.js';
import {
  clusterStatus,
  clustersOf,
  promoteReplica,
  rejoinNode,
  runCluster,
  serversOver,
  type Cluster,
  type Servers,
} from '../../domain/postgres/cluster.js';
import { describe } from '../../domain/postgres/replication.js';
import type { ShipnodeConfig } from '../../shared/types.js';
import { confirm } from '../prompt.js';
import { ui } from '../ui.js';

interface DbOptions {
  config?: string;
  name?: string;
}

/** Load the config, pick the replicated database, and run `command` with SSH to its servers. */
async function withCluster(
  cwd: string,
  options: DbOptions,
  command: (ctx: { config: ShipnodeConfig; cluster: Cluster; servers: Servers['Service'] }) => Promise<void>,
): Promise<void> {
  let close = (): void => undefined;
  // A failover is run because a server is down: do not wait long for it.
  expectDownServers();
  try {
    const config = await loadResolvedConfig(cwd, options.config);
    const clusters = clustersOf(config);
    const cluster = options.name === undefined
      ? clusters[0]
      : clusters.find((candidate) => candidate.name === options.name);
    if (cluster === undefined || (options.name === undefined && clusters.length > 1)) {
      ui.error(
        clusters.length === 0
          ? 'No database has a replica. Add one with: postgres().on(server).replica(otherServer)'
          : `Name the database: ${clusters.map((candidate) => candidate.name).join(', ')}`,
      );
      process.exit(1);
      return;
    }
    const servers = serversOver(
      async (serverName) => {
        const ssh = new SshConnection();
        await ssh.connect(configForServer(config, serverName).ssh, { quick: true });
        return { executor: ssh, close: () => ssh.disconnect() };
      },
      { say: (message) => ui.info(message), warn: (message) => ui.warn(message) },
    );
    close = servers.close;
    await command({ config, cluster, servers: servers.service });
  } catch (error) {
    ui.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  } finally {
    close();
  }
}

export async function cmdDbStatus(cwd: string, options: DbOptions): Promise<void> {
  await withCluster(cwd, options, async ({ cluster, servers }) => {
    const statuses = await runCluster(clusterStatus(cluster), servers);
    ui.heading(`Database ${cluster.name}`);
    for (const status of statuses) {
      const lag = status.state.kind === 'standby' && status.state.lagBytes !== undefined
        ? `, ${status.state.lagBytes} bytes behind`
        : '';
      console.log(`  ${chalk.bold(status.accessory)} on ${status.server}: ${describe(status.state)}${lag}`);
    }
  });
}

export async function cmdDbPromote(cwd: string, options: DbOptions & { force?: boolean; yes?: boolean }): Promise<void> {
  await withCluster(cwd, options, async ({ cluster, servers }) => {
    const statuses = await runCluster(clusterStatus(cluster), servers);
    for (const status of statuses) {
      ui.info(`${status.accessory} on ${status.server}: ${describe(status.state)}`);
    }
    if (options.yes !== true && !(await confirm('Make a replica the primary? The old primary is stopped first.'))) {
      ui.info('Nothing changed.');
      return;
    }
    const started = Date.now();
    const result = await runCluster(promoteReplica(cluster, { force: options.force === true }), servers);
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    if (result.alreadyPrimary) {
      ui.success(`${result.primary.accessory} on ${result.primary.server} is already the primary. Apps point at it.`);
      return;
    }
    ui.success(`${result.primary.accessory} on ${result.primary.server} is now the primary (${seconds}s). Apps point at it.`);
    for (const old of result.old) {
      ui.info(`${old.accessory} on ${old.server} is out. To make it a replica again run: shipnode db rejoin`);
    }
  });
}

export async function cmdDbRejoin(cwd: string, options: DbOptions & { yes?: boolean }): Promise<void> {
  await withCluster(cwd, options, async ({ config, cluster, servers }) => {
    if (options.yes !== true && !(await confirm('Delete the data of every node that does not follow the primary and copy the primary onto it?'))) {
      ui.info('Nothing changed.');
      return;
    }
    const result = await runCluster(rejoinNode(config, cluster), servers);
    if (result.rejoined.length === 0) {
      ui.info(`Nothing to rebuild: every other node already follows ${result.primary.accessory}.`);
    }
    for (const node of result.rejoined) {
      ui.success(`${node.accessory} on ${node.server} is a replica of ${result.primary.accessory} again.`);
    }
  });
}
