import { webInstances } from './pm2/instances.js';
import { resolve } from 'node:path';
import { Result, type Result as ResultType } from 'better-result';
import type { AccessoryConfig, AppRuntime, ShipnodeApp, ShipnodeConfig } from '../shared/types.js';
import type { ServerTargetError } from '../shared/result-errors.js';
import { accessoryMounts } from '../services/accessory.service.js';
import {
  balancerUpstreams,
  generateBackendCaddyfile,
  generateBalancerCaddyfile,
  generateFleetCaddyfile,
  generateFrontendCaddyfile,
} from '../services/caddy.service.js';
import { detectPkgManager, getRunCommand } from './framework/detector.js';
import { resolveFilteredBuildCommand } from './framework/monorepo.js';
import { getPm2Name } from './pm2/apps.js';
import { accessoryHostVar } from './networking.js';
import {
  expandTarget,
  fleetListenPort,
  getServerTargets,
  resolveServerNamesResult,
  resolveSingleServerNameResult,
} from './servers.js';

export interface PlanServer {
  name: string;
  user: string;
  host: string;
  port: number;
}

export interface PlanWorkspace {
  servers: PlanServer[];
  remotePath: string;
  nodeVersion: string;
}

export interface PlanPm2App {
  name: string;
  port?: number;
  primaryOnly: boolean;
  /** Names only: values can hold secrets such as a database password. */
  env: string[];
}

export interface PlanBuild {
  skipped: boolean;
  where: 'local' | 'remote';
  command?: string;
  output?: string;
  /** Names of the variables set for a local frontend build; values stay out. */
  env?: string[];
}

export interface PlanApp {
  name: string;
  appType: ShipnodeApp['appType'];
  runtime: AppRuntime;
  servers: string[];
  rolling: boolean;
  appRoot: string;
  keepReleases: number;
  minReplicas?: number;
  /** Web instances on each server, when more than one, and the ports they take. */
  instances?: { count: number; firstPort: number; lastPort: number };
  /** `instances('max')`: one web instance per CPU core, counted on each server at deploy. */
  instancesPerCore?: boolean;
  domain?: string;
  port?: number;
  dependsOn: string[];
  pm2: PlanPm2App[];
  build: PlanBuild;
  steps: string[];
  hints: string[];
  caddy?: string;
  balancerCaddy?: string;
  balancerOn?: string;
}

export interface PlanAccessory {
  name: string;
  server: string;
  image: string;
  ports: string[];
  volumes: string[];
  networks: string[];
  healthCheck?: string;
  steps: string[];
  command?: string;
  labels?: Record<string, string>;
  restart?: AccessoryConfig['restart'];
  resources?: NonNullable<AccessoryConfig['resources']>;
  stopTimeout?: number;
  registry?: { server: string; passwordEnv: string };
}

export interface DeployPlan {
  workspace: PlanWorkspace;
  apps: PlanApp[];
  accessories: PlanAccessory[];
}

export interface BuildDeployPlanOptions {
  skipBuild: boolean;
  workspace?: ShipnodeConfig;
  buildCommands?: Record<string, string>;
}

export async function resolveBuildCommands(
  config: ShipnodeConfig,
  cwd: string,
  workspace: ShipnodeConfig = config,
): Promise<Record<string, string>> {
  const commands: Record<string, string> = {};
  for (const app of config.apps) {
    if (app.runtime === 'orange') continue;

    if (app.appType === 'frontend') {
      const detectionDir = app.appRoot ? resolve(cwd, app.appRoot) : cwd;
      const pkgManager = workspace.pkgManager ?? await detectPkgManager(detectionDir) ?? 'npm';
      const filtered = await resolveFilteredBuildCommand(cwd, app.appRoot, pkgManager);
      commands[app.name] = filtered ?? `${getRunCommand(pkgManager)} build`;
      continue;
    }

    const pkgManager = workspace.pkgManager ?? await detectPkgManager(cwd) ?? 'npm';
    const filtered = app.prebuilt ? null : await resolveFilteredBuildCommand(cwd, app.appRoot, pkgManager);
    commands[app.name] = filtered ?? `${getRunCommand(pkgManager)} build`;
  }
  return commands;
}

/**
 * Fleet-only caveats have one fixed opening, so the human renderer can keep
 * fleet hints and dependency hints in their separate sections without
 * re-deriving them from config.
 */
export function isFleetHint(hint: string): boolean {
  return hint.startsWith('preDeploy runs once per replica');
}

export function fleetWarnings(app: ShipnodeApp, replicas: string[]): string[] {
  if (replicas.length < 2) {
    return [];
  }
  const warnings: string[] = [];
  if (app.hooks?.preDeploy) {
    warnings.push(
      `preDeploy runs once per replica — ${replicas.length} times for this roll. ` +
      `Move database migrations to .beforeFleet(), which runs once.`,
    );
  }
  return warnings;
}

function wildcardHostPorts(accessory: AccessoryConfig): number[] {
  if (accessory.port === undefined) {
    return [];
  }
  const mappings = Array.isArray(accessory.port) ? accessory.port : [accessory.port];
  const ports: number[] = [];
  for (const mapping of mappings) {
    const parts = String(mapping).split(':');
    if (parts.length < 2) {
      continue;
    }
    const bind = parts.length >= 3
      ? parts.slice(0, -2).join(':').replace(/^\[|\]$/g, '')
      : '';
    if (parts.length >= 3 && bind !== '0.0.0.0') {
      continue;
    }
    const port = Number(parts[parts.length - 2]);
    if (Number.isInteger(port) && port > 0 && !ports.includes(port)) {
      ports.push(port);
    }
  }
  return ports;
}

function accessoryConsumerServers(
  workspace: ShipnodeConfig,
  accessoryName: string,
  accessoryServer: string,
): string[] {
  const consumers: string[] = [];
  for (const candidate of workspace.apps) {
    if (!candidate.dependsOn?.includes(accessoryName)) {
      continue;
    }
    for (const server of expandTarget(workspace, candidate.on)) {
      if (server === accessoryServer || consumers.includes(server)) {
        continue;
      }
      consumers.push(server);
    }
  }
  return consumers;
}

export function dependencyWarnings(
  workspace: ShipnodeConfig,
  app: ShipnodeApp,
): ResultType<string[], ServerTargetError> {
  const dependencies = app.dependsOn ?? [];
  if (dependencies.length === 0) {
    return Result.ok([]);
  }

  const appServersResult = resolveServerNamesResult(workspace, app.on);
  if (appServersResult.isErr()) {
    return Result.err(appServersResult.error);
  }
  const appServers = appServersResult.value;

  const warnings: string[] = [];
  for (const name of dependencies) {
    const accessory = workspace.accessories?.[name];
    if (!accessory) {
      continue;
    }
    const accessoryServerResult = resolveServerNamesResult(workspace, accessory.on);
    if (accessoryServerResult.isErr()) {
      return Result.err(accessoryServerResult.error);
    }
    const [accessoryServer] = accessoryServerResult.value;
    if (accessoryServer === undefined) {
      continue;
    }
    const strangers = appServers.filter((server) => server !== accessoryServer);
    if (strangers.length === 0) {
      continue;
    }

    const serverEntry = workspace.servers[accessoryServer];
    const address = serverEntry?.privateAddress ?? serverEntry?.host ?? accessoryServer;
    warnings.push(
      `${name} runs on ${accessoryServer}; ${app.name} on ${strangers.join(', ')} reaches it through ` +
      `${accessoryHostVar(name)}=${address}.`,
    );
    const hasPrivateAddress =
      serverEntry?.privateAddress !== undefined && serverEntry.privateAddress.length > 0;
    if (!hasPrivateAddress) {
      const consumers = accessoryConsumerServers(workspace, name, accessoryServer);
      for (const port of wildcardHostPorts(accessory)) {
        warnings.push(
          `${name} on ${accessoryServer} listens on 0.0.0.0:${port}; deploy limits it to ` +
          `${consumers.join(', ')} with DOCKER-USER rules. Give ${accessoryServer} a .privateAddress() ` +
          `to keep it off the public interface.`,
        );
      }
    }
  }
  return Result.ok(warnings);
}

function planBuild(app: ShipnodeApp, skipBuild: boolean, command?: string): PlanBuild {
  const where: PlanBuild['where'] =
    app.appType === 'frontend' || app.runtime === 'orange' ? 'local' : 'remote';

  if (skipBuild) {
    return { skipped: true, where };
  }
  if (app.appType === 'frontend') {
    const build: PlanBuild = {
      skipped: false,
      where: 'local',
      command: command ?? 'npm run build',
      output: app.buildDir ?? 'dist/ (auto-detected)',
    };
    if (app.buildEnv !== undefined) {
      build.env = Object.keys(app.buildEnv).sort();
    }
    return build;
  }
  if (app.runtime === 'orange') {
    return {
      skipped: false,
      where: 'local',
      command: app.orange?.build ?? 'build script, locally',
      output: `orange deploy --dry-run -c ${app.orange?.config ?? 'wrangler.jsonc'}`,
    };
  }
  const build: PlanBuild = { skipped: false, where: 'remote' };
  if (command !== undefined) {
    build.command = command;
  }
  return build;
}

function planSteps(app: ShipnodeApp, replicas: string[]): string[] {
  const steps: string[] = [];
  if (replicas.length > 1) {
    steps.push(`Roll replica 1 of ${replicas.length}`);
  }
  if (app.minReplicas !== undefined) {
    steps.push(`Check that ${app.minReplicas} other replicas are healthy`);
  }
  steps.push(
    'Acquire deploy lock',
    'Create release directory',
    'Rsync files',
    'Install dependencies',
  );
  if (app.hooks?.beforeFleet) {
    steps.push('Run beforeFleet hook (first replica only)');
  }
  if (app.hooks?.preDeploy) {
    steps.push('Run preDeploy hook');
  }
  steps.push('Switch symlink (atomic)');
  if (app.appType === 'backend') {
    steps.push('Reload PM2');
  }
  // Only backends are health-checked (see the orchestrator).
  if (app.appType === 'backend' && app.healthCheck.enabled) {
    // Without a port there is nothing to probe over HTTP; the check only
    // confirms the PM2 process stays online.
    const probesHttp = app.pm2?.apps.some((p) => p.port !== undefined) === true;
    steps.push(
      probesHttp
        ? `Health check ${app.healthCheck.path}${app.healthCheck.strict === false ? ' (any response below 500)' : ''}`
        : 'Health check: PM2 process online',
    );
  }
  steps.push('Record release');
  if (app.hooks?.postDeploy) {
    steps.push('Run postDeploy hook');
  }
  if (app.hooks?.afterFleet) {
    steps.push('Run afterFleet hook (last replica only)');
  }
  steps.push('Clean old releases', 'Release lock');
  if (replicas.length > 1) {
    steps.push('Repeat for the next replica');
  }
  if (replicas.length > 1 && app.balancer !== undefined) {
    steps.push(`Configure the load balancer on ${app.balancer.on}`);
  }
  return steps;
}

function caddyPreview(
  config: ShipnodeConfig,
  app: ShipnodeApp,
  replicas: string[],
): string | undefined {
  const servePath = `${config.remotePath}/${app.name}/current`;
  const web = app.pm2?.apps.find((pm2App) => pm2App.port !== undefined);

  if (replicas.length > 1) {
    return generateFleetCaddyfile(app, {
      listen: fleetListenPort(app),
      balanced: app.balancer !== undefined,
      upstream: web?.port,
      servePath: app.appType === 'frontend' ? servePath : undefined,
    });
  }

  if (!app.domain) {
    return undefined;
  }
  if (app.appType === 'frontend') {
    return generateFrontendCaddyfile(app, servePath);
  }
  if (!web?.port) {
    return undefined;
  }
  return generateBackendCaddyfile(app, web.port);
}

function buildAppPlan(
  config: ShipnodeConfig,
  app: ShipnodeApp,
  skipBuild: boolean,
  workspace: ShipnodeConfig,
  buildCommand?: string,
): ResultType<PlanApp, ServerTargetError> {
  const replicasResult = resolveServerNamesResult(config, app.on);
  if (replicasResult.isErr()) {
    return Result.err(replicasResult.error);
  }
  const replicas = replicasResult.value;

  const dependencyResult = dependencyWarnings(workspace, app);
  if (dependencyResult.isErr()) {
    return Result.err(dependencyResult.error);
  }

  const pm2Apps = app.pm2?.apps ?? [];
  const namespace = pm2Apps[0]?.name;
  const pm2: PlanPm2App[] = namespace === undefined
    ? []
    : pm2Apps.map((entry) => {
        const planned: PlanPm2App = {
          name: getPm2Name(namespace, entry.name),
          primaryOnly: entry.placement === 'primary',
          env: Object.keys(entry.env ?? {}).sort(),
        };
        if (entry.port !== undefined) {
          planned.port = entry.port;
        }
        return planned;
      });

  const web = pm2Apps.find((entry) => entry.port !== undefined);
  const hints = [...fleetWarnings(app, replicas), ...dependencyResult.value];
  const caddy = caddyPreview(config, app, replicas);

  const plan: PlanApp = {
    name: app.name,
    appType: app.appType,
    runtime: app.runtime ?? 'pm2',
    servers: replicas,
    rolling: replicas.length > 1,
    appRoot: app.appRoot ?? '(repo root)',
    keepReleases: app.keepReleases,
    dependsOn: [...(app.dependsOn ?? [])],
    pm2,
    build: planBuild(app, skipBuild, buildCommand),
    steps: planSteps(app, replicas),
    hints,
  };
  const instanceCount = webInstances(app);
  const webPort = app.pm2?.apps.find((pm2App) => pm2App.port !== undefined)?.port;
  if (app.pm2?.apps.some((pm2App) => pm2App.port !== undefined && pm2App.instances === 'max') === true) {
    plan.instancesPerCore = true;
  }
  if (instanceCount > 1 && webPort !== undefined) {
    plan.instances = { count: instanceCount, firstPort: webPort, lastPort: webPort + instanceCount - 1 };
  }

  if (app.minReplicas !== undefined) {
    plan.minReplicas = app.minReplicas;
  }
  if (app.domain !== undefined) {
    plan.domain = app.domain;
  }
  if (web?.port !== undefined) {
    plan.port = web.port;
  }
  if (caddy !== undefined) {
    plan.caddy = caddy;
  }
  if (app.balancer !== undefined) {
    plan.balancerCaddy = generateBalancerCaddyfile(app, balancerUpstreams(workspace, app));
    plan.balancerOn = app.balancer.on;
  }
  return Result.ok(plan);
}

function buildAccessoryPlan(
  name: string,
  accessory: AccessoryConfig,
  serverName: string,
  config: ShipnodeConfig,
): PlanAccessory {
  const registry = accessory.registry ?? config.registry;
  const ports = Array.isArray(accessory.port)
    ? accessory.port
    : accessory.port ? [accessory.port] : [];
  const volumes = accessoryMounts(accessory);
  const networks = accessory.networks ?? [];

  const hasVolumeSetup = volumes.some((mount) => {
    const [source] = mount.split(':');
    return source !== undefined && source !== '' && !source.startsWith('/') && !source.startsWith('.') && !source.startsWith('~');
  });
  const hasNetworkSetup = networks.length > 0;
  const steps = [
    ...(registry ? [`Login to ${registry.server} using $${registry.passwordEnv}`] : ['Skip registry login']),
    ...(hasVolumeSetup ? ['Inspect/create named Docker volumes'] : []),
    ...(hasNetworkSetup ? ['Inspect/create Docker networks'] : []),
    `Pull ${accessory.image}`,
    `Recreate container shipnode-${name}`,
    ...(accessory.healthCheck ? ['Run health check'] : []),
  ];

  const plan: PlanAccessory = {
    name,
    server: serverName,
    image: accessory.image,
    ports: [...ports],
    volumes: [...volumes],
    networks: [...networks],
    steps,
  };
  if (accessory.healthCheck) {
    plan.healthCheck = accessory.healthCheck.command;
  }
  if (accessory.command) {
    plan.command = Array.isArray(accessory.command)
      ? accessory.command.join(' ')
      : accessory.command;
  }
  if (accessory.labels && Object.keys(accessory.labels).length > 0) {
    plan.labels = { ...accessory.labels };
  }
  if (accessory.restart !== undefined) {
    plan.restart = accessory.restart;
  }
  if (accessory.resources !== undefined) {
    plan.resources = { ...accessory.resources };
  }
  if (accessory.stopTimeout !== undefined) {
    plan.stopTimeout = accessory.stopTimeout;
  }
  if (registry !== undefined) {
    plan.registry = { server: registry.server, passwordEnv: registry.passwordEnv };
  }
  return plan;
}

export function buildDeployPlan(
  config: ShipnodeConfig,
  options: BuildDeployPlanOptions,
): ResultType<DeployPlan, ServerTargetError> {
  const workspace = options.workspace ?? config;
  const servers: PlanServer[] = getServerTargets(config).map((target) => ({
    name: target.name,
    user: target.ssh.user,
    host: target.ssh.host,
    port: target.ssh.port,
  }));

  const apps: PlanApp[] = [];
  for (const app of config.apps) {
    const appResult = buildAppPlan(config, app, options.skipBuild, workspace, options.buildCommands?.[app.name]);
    if (appResult.isErr()) {
      return Result.err(appResult.error);
    }
    apps.push(appResult.value);
  }

  const accessories: PlanAccessory[] = [];
  for (const [name, accessory] of Object.entries(config.accessories ?? {})) {
    const serverResult = resolveSingleServerNameResult(config, accessory.on, 'This accessory');
    if (serverResult.isErr()) {
      return Result.err(serverResult.error);
    }
    accessories.push(buildAccessoryPlan(name, accessory, serverResult.value, config));
  }

  return Result.ok({
    workspace: {
      servers,
      remotePath: config.remotePath,
      nodeVersion: config.nodeVersion,
    },
    apps,
    accessories,
  });
}
