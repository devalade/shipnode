import chalk from 'chalk';
import { loadConfig } from '../../config/loader.js';
import { loadResolvedConfig } from '../../services/generated-secrets.js';
import { DeployService } from '../../services/deploy.service.js';
import { LoggingExecutor } from '../../infrastructure/ssh/logging-executor.js';
import { runRemoteCommandForTargets } from '../runner.js';
import { deployProgress, wantsVerbose } from '../deploy-progress.js';
import { RsyncTransport } from '../../infrastructure/ssh/rsync.js';
import { resolveInstances } from '../../domain/pm2/instances.js';
import { ui } from '../ui.js';
import type { AccessoryConfig, ShipnodeConfig, ShipnodeApp } from '../../shared/types.js';
import { BALANCED_FLEET_PORT, configForAppResult, configForServer, getServerTargets, isFleet } from '../../domain/servers.js';
import { runDeployWatch } from './deploy-watch.js';
import type { BuildLocation } from '../../domain/deploy/hot-sync.js';
import { rollFleet, type FleetEvent } from '../../domain/deploy/fleet.js';
import { guardDecision, probeReplicas } from '../../domain/deploy/min-replicas.js';
import { newReleaseId } from '../../domain/deploy/orchestrator.js';
import { SshConnection } from '../../infrastructure/ssh/connection.js';
import { AccessoryService } from '../../services/accessory.service.js';
import { clustersOf, ensureCluster, runCluster, serversOver } from '../../domain/postgres/cluster.js';
import { applyBalancer } from '../../services/balancer.service.js';
import { fleetFirewallRules } from '../../domain/networking.js';
import { dockerUserRules, ufwAllowIfActiveCommand } from '../../infrastructure/provisioning/security.js';
import {
  buildDeployPlan,
  dependencyWarnings,
  fleetWarnings,
  isFleetHint,
  resolveBuildCommands,
  type DeployPlan,
  type PlanAccessory,
  type PlanApp,
} from '../../domain/plan.js';

export async function cmdDeploy(cwd: string, options: { dryRun?: boolean; skipBuild?: boolean; app?: string; config?: string; watch?: boolean; build?: string; on?: string; json?: boolean; ignoreMinReplicas?: boolean; verbose?: boolean }): Promise<void> {
  const verbose = wantsVerbose(options.verbose);
  if (options.dryRun && options.json) {
    const { cmdPlan } = await import('./plan.js');
    await cmdPlan(cwd, {
      json: true,
      app: options.app,
      skipBuild: options.skipBuild,
      config: options.config,
    });
    return;
  }

  let config: ShipnodeConfig;
  let targetConfig: ShipnodeConfig;
  try {
    config = options.dryRun
      ? await loadConfig(cwd, options.config)
      : await loadResolvedConfig(cwd, options.config);
    if (options.app) {
      const selected = configForAppResult(config, options.app);
      if (selected.isErr()) {
        ui.error(selected.error.message);
        process.exit(1);
        return;
      }
      targetConfig = selected.value;
    } else {
      targetConfig = config;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ui.error(message);
    process.exit(1);
    return;
  }

  if (options.dryRun) {
    if (options.watch) {
      ui.error('--watch and --dry-run are mutually exclusive.');
      process.exit(1);
      return;
    }
    const buildCommands = await resolveBuildCommands(targetConfig, cwd, config);
    printDryRun(targetConfig, options.skipBuild ?? false, config, buildCommands);
    return;
  }

  if (options.watch) {
    await startWatch(cwd, config, options);
    return;
  }

  // Check --on against what was actually asked for, before opening any
  // connection. Otherwise `--app api --on db-1` dials a server api does not run
  // on and fails with an SSH timeout instead of saying so.
  if (options.on) {
    const reachable = getServerTargets(targetConfig).map((target) => target.name);
    if (!reachable.includes(options.on)) {
      ui.error(
        options.app
          ? `App '${options.app}' does not run on '${options.on}'. It runs on: ${reachable.join(', ')}`
          : `Unknown server target '${options.on}'. Known targets: ${reachable.join(', ')}`,
      );
      process.exit(1);
      return;
    }
  }

  // The per-server config the callback receives only carries that server's own
  // accessories, so cross-server dependencies are invisible from inside it.
  // Dependency warnings have to be resolved against the whole workspace.
  const workspaceConfig = config;
  const fleetApps = targetConfig.apps.filter((candidate) => isFleet(targetConfig, candidate));
  const soloApps = targetConfig.apps.filter((candidate) => !isFleet(targetConfig, candidate));

  // Naming a fleet app leaves the fan-out with nothing to do — rolling it is
  // the whole job, and visiting other servers would deploy things not asked for.
  const fanOut = soloApps.length > 0 || !options.app;

  // A database with a replica spans two servers, and its second node needs the
  // first one running. Both are brought up here, before any server's own turn.
  const clusters = clustersOf(workspaceConfig);
  if (clusters.length > 0) {
    const servers = serversOver(
      async (serverName) => {
        const ssh = new SshConnection();
        await ssh.connect(configForServer(workspaceConfig, serverName).ssh, { quick: true });
        return { executor: ssh, close: () => ssh.disconnect() };
      },
      { say: (message) => ui.info(message), warn: (message) => ui.warn(message) },
    );
    try {
      for (const cluster of clusters) {
        ui.step(`Database ${chalk.bold(cluster.name)} on ${cluster.nodes.map((node) => node.server).join(' and ')}`);
        const primary = await runCluster(ensureCluster(workspaceConfig, cluster), servers.service);
        ui.success(`${cluster.name}: primary on ${primary.server}`);
      }
    } catch (error) {
      ui.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
      return;
    } finally {
      servers.close();
    }
  }

  // Accessories and single-server apps go server by server, as they always
  // have. Fleet apps cannot: they appear on several servers at once and must be
  // rolled one batch at a time, so they are held back and handled after — which
  // also means the accessories they depend on are already up.
  if (fanOut) await runRemoteCommandForTargets(
    cwd,
    async ({ config, executor, serverName }) => {
      const serverApps = config.apps.filter((candidate) => !isFleet(config, candidate));
      const app = options.app ? serverApps.find((candidate) => candidate.name === options.app) : undefined;
      const deployConfig = options.app
        ? { ...config, apps: app ? [app] : [] }
        : { ...config, apps: serverApps };
      if (deployConfig.apps.length === 0 && Object.keys(deployConfig.accessories ?? {}).length === 0) return;

      ui.banner();
      const names = deployConfig.apps.map((a) => a.name).join(', ');
      const label = names || Object.keys(deployConfig.accessories ?? {}).join(', ');
      ui.step(`Deploying ${chalk.bold(label)} → ${serverName} (${config.ssh.user}@${config.ssh.host})`);

      for (const deployingApp of deployConfig.apps) {
        const warnings = dependencyWarnings(workspaceConfig, deployingApp);
        if (warnings.isOk()) {
          for (const warning of warnings.value) {
            ui.warn(warning);
          }
        }
      }

      // An accessory another server connects to is published beyond loopback.
      // Deploy limits it to those servers itself rather than leaving it open
      // until someone remembers to run `shipnode harden`.
      const logged = new LoggingExecutor(executor, { verbose });
      const [firewallScript] = dockerUserRules(fleetFirewallRules(workspaceConfig, serverName));
      const deployer = new DeployService(logged, deployConfig, {
        accessories: new AccessoryService(logged, deployConfig, firewallScript),
        ...(verbose ? {} : { onEvent: deployProgress(), transport: new RsyncTransport(config.ssh, { quiet: true }) }),
      });
      await deployer.execute(cwd, options.skipBuild ?? false);

      const lines: string[] = [
        `host     ${config.ssh.user}@${config.ssh.host}`,
      ];
      for (const deployedApp of deployConfig.apps) {
        if (deployedApp.domain) lines.push(`url      https://${deployedApp.domain}`);
      }

      ui.note(lines.join('\n'), 'Done');
    },
    { configPath: options.config, serverName: options.on, appName: options.app, secrets: 'resolve' },
  );

  for (const fleetApp of fleetApps) {
    await rollFleetApp(cwd, workspaceConfig, fleetApp, options);
  }

  ui.outro('Run shipnode status to check your app.');
}

/**
 * Roll one app across its replicas.
 *
 * Each replica gets the workspace narrowed to just this app and just that
 * server, so the deploy that runs on it is exactly the single-server deploy —
 * same orchestrator, same blue-green, same health check. Accessories are
 * stripped because the fan-out above has already ensured them; leaving them in
 * would restart the database once per replica.
 */
async function rollFleetApp(
  cwd: string,
  config: ShipnodeConfig,
  app: ShipnodeApp,
  options: { skipBuild?: boolean; on?: string; ignoreMinReplicas?: boolean; verbose?: boolean },
): Promise<void> {
  const scoped = configForAppResult(config, app.name);
  if (scoped.isErr()) {
    ui.error(scoped.error.message);
    process.exit(1);
    return;
  }

  const appConfig = scoped.value;
  const allReplicas = getServerTargets(appConfig).map((target) => target.name);
  let replicas = allReplicas;
  if (options.on) {
    if (!replicas.includes(options.on)) {
      ui.error(`App '${app.name}' does not run on '${options.on}'. It runs on: ${replicas.join(', ')}`);
      process.exit(1);
      return;
    }
    replicas = [options.on];
  }

  ui.banner();
  ui.step(`Rolling ${chalk.bold(app.name)} across ${replicas.join(', ')}`);

  const minReplicas = app.minReplicas;
  if (minReplicas !== undefined && options.ignoreMinReplicas === true) {
    ui.warn(`${app.name}: minReplicas check skipped (--ignore-min-replicas)`);
  }

  for (const warning of fleetWarnings(app, replicas)) ui.warn(`${app.name}: ${warning}`);
  const dependencyResult = dependencyWarnings(config, app);
  if (dependencyResult.isOk()) {
    for (const warning of dependencyResult.value) ui.warn(warning);
  }

  const openConnection = async (serverName: string) => {
    const ssh = new SshConnection();
    await ssh.connect(configForServer(appConfig, serverName).ssh);
    return { executor: ssh, close: () => ssh.disconnect() };
  };

  const result = await rollFleet({
    replicas,
    // One release id for the whole roll, so `status` can tell a converged fleet
    // from a half-rolled one.
    releaseId: newReleaseId(),
    // From the full list, not the narrowed one: `--on web-b` must not promote
    // web-b to primary and start a second copy of the scheduler alongside web-a's.
    primary: allReplicas[0],
    connect: openConnection,
    applyToReplica: async ({ serverName, executor, releaseId, role }) => {
      if (minReplicas !== undefined && options.ignoreMinReplicas !== true) {
        const health = await probeReplicas(app, allReplicas, openConnection);
        const decision = guardDecision({ target: serverName, minReplicas, health });
        if (!decision.allowed) {
          throw new Error(decision.message);
        }
        const healthyOthers = health.filter(
          (entry) => entry.server !== serverName && entry.healthy,
        ).length;
        ui.info(`${serverName}: ${healthyOthers} other replica(s) healthy, minReplicas ${minReplicas}`);
      }
      const replicaConfig = await resolveInstances(
        executor,
        { ...configForServer(appConfig, serverName), apps: [app], accessories: {} },
      );
      if (app.balancer !== undefined) {
        // The balancer reaches this replica on a port a hardened server keeps
        // closed. Open it to the balancer before the replica starts serving.
        for (const rule of fleetFirewallRules(config, serverName)) {
          if (rule.port !== BALANCED_FLEET_PORT) {
            continue;
          }
          const opened = await executor.exec(ufwAllowIfActiveCommand(rule));
          if (opened.exitCode !== 0) {
            ui.warn(`${serverName}: could not open port ${rule.port} to the balancer. Run: shipnode harden`);
          }
        }
      }
      const verbose = wantsVerbose(options.verbose);
      const deployer = new DeployService(
        new LoggingExecutor(executor, { verbose }),
        replicaConfig,
        verbose ? {} : { onEvent: deployProgress(), transport: new RsyncTransport(replicaConfig.ssh, { quiet: true }) },
      );
      await deployer.execute(cwd, options.skipBuild ?? false, releaseId, role);
    },
    onEvent: (event) => reportFleetEvent(app, event),
  });

  if (app.balancer !== undefined) {
    ui.step(`Balancer for ${app.name} on ${app.balancer.on}`);
    try {
      await applyBalancer(config, app, async (ssh) => {
        const connection = new SshConnection();
        await connection.connect(ssh);
        return { executor: connection, close: () => connection.disconnect() };
      });
      ui.success(`${app.domain} is balanced across ${allReplicas.join(', ')}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ui.error(`${app.name}: balancer on ${app.balancer.on} failed: ${message}`);
      process.exit(1);
      return;
    }
  }

  if (result.failed) {
    ui.error(
      `${app.name}: ${result.failed.server} failed to deploy. ` +
      `${result.applied.length ? `${result.applied.join(', ')} now on ${result.releaseId}; ` : ''}` +
      `${result.skipped.length ? `${result.skipped.join(', ')} still on the previous release. ` : ''}` +
      `The fleet is running mixed versions.`,
    );
    process.exit(1);
    return;
  }

  ui.note(
    [
      `release  ${result.releaseId}`,
      `servers  ${result.applied.join(', ')}`,
      ...(app.domain ? [`url      https://${app.domain}`] : []),
      ...(app.balancer ? [`balancer ${app.balancer.on}`] : []),
    ].join('\n'),
    `${app.name} rolled`,
  );
}

function reportFleetEvent(app: ShipnodeApp, event: FleetEvent): void {
  switch (event.type) {
    case 'applying':
      ui.step(`${app.name} → ${event.server}`);
      break;
    case 'applied':
      ui.success(`${event.server} serving the new release`);
      break;
    case 'failed':
      ui.error(`${event.server}: ${event.message}`);
      break;
    default:
      break;
  }
}

/**
 * Where each watch cycle builds.
 *
 * Explicit `--build` wins. Otherwise `--skip-build` means the developer builds
 * (or their framework's own watch mode does), a frontend always builds locally,
 * and a backend defaults to the server — matching the plain deploy path.
 * Returns undefined for an unrecognised `--build` value.
 */
function resolveBuildLocation(
  options: { skipBuild?: boolean; build?: string },
  app: ShipnodeApp,
): BuildLocation | undefined {
  if (options.build !== undefined) {
    const known: BuildLocation[] = ['remote', 'local', 'none'];
    return known.find((candidate) => candidate === options.build);
  }
  if (options.skipBuild) return 'none';
  return app.appType === 'frontend' ? 'local' : 'remote';
}

/**
 * Watch mode targets exactly one app on one server: it holds a single SSH
 * session open and reloads one process set, so "which app" must be
 * unambiguous rather than inferred.
 */
async function startWatch(
  cwd: string,
  config: ShipnodeConfig,
  options: { skipBuild?: boolean; app?: string; build?: string; on?: string },
): Promise<void> {
  const appName = options.app ?? (config.apps.length === 1 ? config.apps[0]?.name : undefined);

  if (!appName) {
    const known = config.apps.map((app) => app.name).join(', ');
    ui.error(
      config.apps.length === 0
        ? 'No apps configured to watch.'
        : `This workspace has ${config.apps.length} apps — pick one with --app <name>. Known apps: ${known}`,
    );
    process.exit(1);
    return;
  }

  const scoped = configForAppResult(config, appName);
  if (scoped.isErr()) {
    ui.error(scoped.error.message);
    process.exit(1);
    return;
  }

  let watchConfig = scoped.value;
  const app = watchConfig.apps[0];

  // A watch session holds one SSH connection and reloads one process set, so a
  // fleet app has to be narrowed to a single replica. Patching the live release
  // of every replica in lockstep is not something this loop can promise.
  const replicas = getServerTargets(watchConfig).map((target) => target.name);
  if (replicas.length > 1) {
    if (!options.on) {
      ui.error(
        `'${appName}' runs on ${replicas.length} servers (${replicas.join(', ')}). ` +
        `Watch mode patches one live release — pick a replica with --on <server>.`,
      );
      process.exit(1);
      return;
    }
    if (!replicas.includes(options.on)) {
      ui.error(`'${appName}' does not run on '${options.on}'. It runs on: ${replicas.join(', ')}`);
      process.exit(1);
      return;
    }
  }
  if (options.on) {
    watchConfig = configForServer(watchConfig, options.on);
  }

  const buildLocation = resolveBuildLocation(options, app);
  if (!buildLocation) {
    ui.error(`--build must be one of: remote, local, none (got "${options.build}")`);
    process.exit(1);
    return;
  }

  try {
    await runDeployWatch(cwd, watchConfig, app, { buildLocation });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ui.error(message);
    process.exit(1);
  }
}

function renderAppPlan(app: PlanApp): string {
  const serverRows: [string, string][] = [
    ['App type', app.appType],
    [app.servers.length > 1 ? 'Servers' : 'Server', app.servers.join(', ')],
    ['App root', app.appRoot],
    ['Keep releases', String(app.keepReleases)],
  ];

  if (app.minReplicas !== undefined) {
    serverRows.push(['Min replicas', String(app.minReplicas)]);
  }
  if (app.instancesPerCore === true) {
    serverRows.push(['Instances', 'one per CPU core of each server']);
  }
  if (app.instances !== undefined) {
    serverRows.push(['Instances', `${app.instances.count} (ports ${app.instances.firstPort}-${app.instances.lastPort})`]);
  }

  if (app.rolling) {
    serverRows.push(['Rolling', 'one replica at a time, blue-green per replica']);
  }

  if (app.appType === 'backend') {
    const namespace = app.pm2[0]?.name;
    if (app.pm2.length > 0 && namespace !== undefined) {
      serverRows.push(['PM2 deployment', namespace]);
      serverRows.push([
        'PM2 apps',
        app.pm2
          .map((pm2App) => {
            if (pm2App.port !== undefined) return `${pm2App.name}(web:${pm2App.port})`;
            if (pm2App.primaryOnly && app.rolling) return `${pm2App.name}(${app.servers[0]} only)`;
            return pm2App.name;
          })
          .join(', '),
      ]);
    }
    if (app.port !== undefined) {
      serverRows.push(['Port', String(app.port)]);
    }
  }

  if (app.domain) {
    serverRows.push(['Domain', app.domain]);
  }
  if (app.balancerOn !== undefined) {
    serverRows.push(['Balancer on', app.balancerOn]);
  }
  if (app.dependsOn.length > 0) {
    serverRows.push(['Depends on', app.dependsOn.join(', ')]);
  }

  const fleetHints = app.hints.filter((hint) => isFleetHint(hint));
  const dependencyHints = app.hints.filter((hint) => !isFleetHint(hint));

  const buildRows: [string, string][] = [];
  if (app.build.skipped) {
    buildRows.push(['', chalk.dim('skipped (--skip-build)')]);
  } else if (app.appType === 'frontend') {
    buildRows.push(['', app.build.command ?? 'npm run build']);
    buildRows.push(['output', app.build.output ?? 'dist/ (auto-detected)']);
  } else if (app.runtime === 'orange') {
    buildRows.push(['', app.build.command ?? 'build script, locally']);
    buildRows.push(['package', app.build.output ?? 'orange deploy --dry-run -c wrangler.jsonc']);
  } else if (app.build.command !== undefined) {
    buildRows.push(['', `${app.build.command} ${chalk.dim('(runs on remote server)')}`]);
  } else {
    buildRows.push(['', chalk.dim('runs on remote server')]);
  }

  const flowRows: [string, string][] = app.steps.map((step, index) => [`${index + 1}.`, step]);

  return [
    chalk.bold(`App: ${app.name}`),
    ...serverRows.map(([k, v]) => `  ${chalk.dim(k.padEnd(14))} ${v}`),
    '',
    chalk.bold('  Build'),
    ...buildRows.map(([k, v]) => `  ${chalk.dim(k.padEnd(14))} ${v}`),
    '',
    chalk.bold('  Deploy flow'),
    ...flowRows.map(([k, v]) => `    ${chalk.dim(k.padEnd(4))} ${v}`),
    ...(fleetHints.length ? ['', chalk.bold('  Fleet hints'), ...fleetHints.map((line) => `    ${line}`)] : []),
    ...(dependencyHints.length ? ['', chalk.bold('  Dependency hints'), ...dependencyHints.map((line) => `    ${line}`)] : []),
    ...(app.caddy ? ['', chalk.bold('  Caddy'), app.caddy.split('\n').map((line) => `    ${line}`).join('\n')] : []),
    ...(app.balancerCaddy
      ? ['', chalk.bold('  Balancer Caddy'), app.balancerCaddy.split('\n').map((line) => `    ${line}`).join('\n')]
      : []),
  ].join('\n');
}

function renderAccessoryPlan(accessory: PlanAccessory): string {
  const rows: [string, string][] = [
    ['Server', accessory.server],
    ['Image', accessory.image],
  ];

  if (accessory.ports.length > 0) rows.push(['Ports', accessory.ports.join(', ')]);
  if (accessory.volumes.length > 0) rows.push(['Volumes', accessory.volumes.join(', ')]);
  if (accessory.networks.length > 0) rows.push(['Networks', accessory.networks.join(', ')]);
  if (accessory.command !== undefined) rows.push(['Command', accessory.command]);
  if (accessory.labels !== undefined && Object.keys(accessory.labels).length > 0) {
    rows.push(['Labels', Object.entries(accessory.labels).map(([key, value]) => `${key}=${value}`).join(', ')]);
  }
  if (accessory.restart !== undefined) rows.push(['Restart', accessory.restart]);
  if (accessory.resources !== undefined) rows.push(['Resources', renderAccessoryResources(accessory.resources)]);
  if (accessory.stopTimeout !== undefined) rows.push(['Stop timeout', `${accessory.stopTimeout}s`]);
  if (accessory.registry !== undefined) {
    rows.push(['Registry', `${accessory.registry.server} (${accessory.registry.passwordEnv})`]);
  }
  if (accessory.healthCheck !== undefined) rows.push(['Health check', accessory.healthCheck]);

  return [
    chalk.bold(`Accessory: ${accessory.name}`),
    ...rows.map(([key, value]) => `  ${chalk.dim(key.padEnd(14))} ${value}`),
    '',
    chalk.bold('  Docker flow'),
    ...accessory.steps.map((step, index) => `    ${chalk.dim(`${index + 1}.`.padEnd(4))} ${step}`),
  ].join('\n');
}

function renderAccessoriesPlan(plan: DeployPlan): string {
  if (plan.accessories.length === 0) return '';

  const rendered: string[] = [chalk.bold('Accessories')];
  for (const accessory of plan.accessories) {
    rendered.push(renderAccessoryPlan(accessory));
  }

  return rendered.join('\n\n');
}

export function renderDeployPlan(plan: DeployPlan): string {
  const servers = plan.workspace.servers
    .map((server) => `${server.name}=${server.user}@${server.host}:${server.port}`)
    .join(', ');
  const header = [
    chalk.bold('Workspace'),
    `  ${chalk.dim('Servers'.padEnd(14))} ${servers}`,
    `  ${chalk.dim('Remote path'.padEnd(14))} ${plan.workspace.remotePath}`,
    `  ${chalk.dim('Node'.padEnd(14))} ${plan.workspace.nodeVersion}`,
    `  ${chalk.dim('Apps'.padEnd(14))} ${plan.apps.map((app) => app.name).join(', ')}`,
  ].join('\n');

  const perApp = plan.apps.map((app) => renderAppPlan(app)).join('\n\n');
  const accessories = renderAccessoriesPlan(plan);

  const output = [header, ''];
  if (perApp) output.push(perApp);
  if (accessories) output.push(accessories);
  return output.join('\n');
}

export function printDryRunPlan(plan: DeployPlan): void {
  ui.banner();
  ui.note(renderDeployPlan(plan), 'Dry run — no changes will be made');
}

/**
 * `workspace` is the *unscoped* config. `--app api` narrows `config` to that app
 * and the servers it runs on, which drops the server a cross-server accessory
 * lives on — and with it the warning that the app has to reach across the
 * network. The real deploy path already resolves dependencies against the whole
 * workspace; the preview has to as well or it is quietest exactly when it
 * matters most.
 */
export function printDryRun(
  config: ShipnodeConfig,
  skipBuild: boolean,
  workspace: ShipnodeConfig = config,
  buildCommands?: Record<string, string>,
): void {
  const result = buildDeployPlan(config, { skipBuild, workspace, ...(buildCommands ? { buildCommands } : {}) });
  if (result.isErr()) {
    ui.banner();
    ui.error(result.error.message);
    process.exit(1);
    return;
  }
  printDryRunPlan(result.value);
}

function renderAccessoryResources(resources: NonNullable<AccessoryConfig['resources']>): string {
  const parts: string[] = [];
  if (resources.memory) parts.push(`memory=${resources.memory}`);
  if (resources.memoryReservation) parts.push(`memoryReservation=${resources.memoryReservation}`);
  if (resources.cpus) parts.push(`cpus=${resources.cpus}`);
  return parts.join(', ');
}
