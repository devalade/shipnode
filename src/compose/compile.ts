import { Cause, Effect, Exit } from 'effect';
import { ZodError, type ZodIssue } from 'zod';
import { assembleConfig, type AppInput, type AssembleInput } from '../config/assembly.js';
import { ConfigError } from '../shared/errors.js';
import type {
  AccessoryConfig,
  BackupConfig,
  CloudflareConfig,
  HooksConfig,
  NetworkDatabaseConfig,
  OrangeConfig,
  Pm2App,
  PkgManager,
  ShipnodeConfig,
  SshConfig,
} from '../shared/types.js';
import { LOCAL_ACCESSORY_HOST } from '../domain/networking.js';
import { CompositionInvalid, describeCompositionIssues, type CompositionIssue } from './errors.js';
import { analyzeGraph, type ResourceInput } from './graph.js';
import {
  isResource,
  type AccessoryResource,
  type AppResource,
  type ServerResource,
} from './resources.js';

export const COMPOSITION_BRAND: unique symbol = Symbol.for('shipnode.composition');

export interface CompositionOptions {
  readonly remotePath?: string;
  readonly nodeVersion?: string;
  readonly environment?: string;
  readonly pkgManager?: PkgManager;
  readonly cloudflare?: CloudflareConfig;
}

export interface Composition {
  readonly [COMPOSITION_BRAND]: true;
  readonly resources: ResourceInput;
  readonly options: CompositionOptions;
}

export function composition(resources: ResourceInput, options: CompositionOptions = {}): Composition {
  return { [COMPOSITION_BRAND]: true, resources, options };
}

export function isComposition(value: unknown): value is Composition {
  return typeof value === 'object' && value !== null && Reflect.get(value, COMPOSITION_BRAND) === true;
}

function resolveAppOn(
  app: AppResource,
  servers: ReadonlyArray<ServerResource>,
  issues: CompositionIssue[],
): string | string[] | undefined {
  const target = app.definition.on;
  if (target === undefined) {
    if (servers.length === 1) {
      const only = servers[0];
      if (only !== undefined) {
        return only.name;
      }
    }
    issues.push({
      resource: app.id,
      message: 'does not say where it runs',
      hint: 'call .on(server) or .on(fleet)',
    });
    return undefined;
  }
  if (!isResource(target)) {
    return undefined;
  }
  if (target.kind === 'server') {
    return target.name;
  }
  if (target.kind !== 'fleet') {
    return undefined;
  }
  const members = target.definition.servers;
  if (members.length === 0) {
    issues.push({
      resource: target.id,
      message: 'has no servers',
      hint: 'call .add(server(...))',
    });
    return undefined;
  }
  return members.map((member) => member.name);
}

function resolveAccessoryOn(
  accessory: AccessoryResource,
  servers: ReadonlyArray<ServerResource>,
  issues: CompositionIssue[],
): string | undefined {
  const target = accessory.definition.on;
  if (target === undefined) {
    if (servers.length === 1) {
      const only = servers[0];
      if (only !== undefined) {
        return only.name;
      }
    }
    issues.push({
      resource: accessory.id,
      message: 'does not say where it runs',
      hint: 'call .on(server)',
    });
    return undefined;
  }
  if (!isResource(target) || target.kind !== 'server') {
    return undefined;
  }
  return target.name;
}

function envPrefix(name: string): string {
  return name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

function appServerNames(
  app: AppResource,
  servers: ReadonlyArray<ServerResource>,
): string[] | undefined {
  const target = app.definition.on;
  if (target === undefined) {
    if (servers.length === 1) {
      const only = servers[0];
      return only === undefined ? undefined : [only.name];
    }
    return undefined;
  }
  if (!isResource(target)) {
    return undefined;
  }
  if (target.kind === 'server') {
    return [target.name];
  }
  if (target.kind !== 'fleet') {
    return undefined;
  }
  const members = target.definition.servers;
  if (members.length === 0) {
    return undefined;
  }
  return members.map((member) => member.name);
}

function accessoryServerName(
  accessory: AccessoryResource,
  servers: ReadonlyArray<ServerResource>,
): string | undefined {
  const target = accessory.definition.on;
  if (target === undefined) {
    if (servers.length === 1) {
      const only = servers[0];
      return only?.name;
    }
    return undefined;
  }
  if (!isResource(target) || target.kind !== 'server') {
    return undefined;
  }
  return target.name;
}

function connectHost(
  targetServers: ReadonlyArray<string> | undefined,
  appServers: ReadonlyArray<string> | undefined,
  serversByName: ReadonlyMap<string, ServerResource>,
): string | undefined {
  if (targetServers === undefined || targetServers.length === 0) {
    return undefined;
  }
  const targetServer = targetServers[0];
  if (targetServer === undefined) {
    return undefined;
  }
  if (
    targetServers.length === 1 &&
    appServers !== undefined &&
    appServers.length === 1 &&
    appServers[0] === targetServer
  ) {
    return LOCAL_ACCESSORY_HOST;
  }
  const server = serversByName.get(targetServer);
  const host = server?.definition.ssh.privateAddress ?? server?.definition.ssh.host;
  if (host === undefined || host.length === 0) {
    return undefined;
  }
  return host;
}

function connectEnv(
  app: AppResource,
  servers: ReadonlyArray<ServerResource>,
  serversByName: ReadonlyMap<string, ServerResource>,
  issues: CompositionIssue[],
  conflicted: ReadonlySet<string>,
  reportedUnreachable: Set<string>,
): Record<string, string> {
  const injected: Record<string, string> = {};
  if (app.definition.appKind === 'frontend') {
    return injected;
  }
  const appServers = appServerNames(app, servers);
  const postgresUrls: string[] = [];
  const redisUrls: string[] = [];

  for (const target of app.definition.connect) {
    if (!isResource(target)) {
      continue;
    }
    if (target.kind === 'accessory') {
      const accessoryServer = accessoryServerName(target, servers);
      const host = connectHost(
        accessoryServer === undefined ? undefined : [accessoryServer],
        appServers,
        serversByName,
      );
      if (host === undefined) {
        continue;
      }
      if (target.definition.service === 'postgres') {
        const password = target.definition.password ?? '';
        const value = `postgres://postgres:${encodeURIComponent(password)}@${host}:5432/postgres`;
        injected[`${envPrefix(target.name)}_URL`] = value;
        postgresUrls.push(value);
      } else if (target.definition.service === 'redis') {
        const value = `redis://${host}:6379`;
        injected[`${envPrefix(target.name)}_URL`] = value;
        redisUrls.push(value);
      }
      continue;
    }
    if (target.kind !== 'app' || target.definition.appKind !== 'backend') {
      continue;
    }
    let value: string | undefined;
    if (target.definition.domain !== undefined) {
      value = `https://${target.definition.domain}`;
    } else if (target.definition.port !== undefined) {
      const host = connectHost(appServerNames(target, servers), appServers, serversByName);
      if (host !== undefined) {
        value = `http://${host}:${target.definition.port}`;
      }
    } else if (!conflicted.has(target.id) && !reportedUnreachable.has(target.id)) {
      reportedUnreachable.add(target.id);
      issues.push({
        resource: target.id,
        message: 'is not reachable',
        hint: 'give it a .port() or a .domain()',
      });
    }
    if (value !== undefined) {
      injected[`${envPrefix(target.name)}_URL`] = value;
    }
  }

  if (postgresUrls.length === 1) {
    const only = postgresUrls[0];
    if (only !== undefined) {
      injected.DATABASE_URL = only;
    }
  }
  if (redisUrls.length === 1) {
    const only = redisUrls[0];
    if (only !== undefined) {
      injected.REDIS_URL = only;
    }
  }
  return injected;
}

function resolvedOrange(partial: Partial<OrangeConfig>): OrangeConfig {
  const resolved: OrangeConfig = {
    config: partial.config ?? 'wrangler.jsonc',
    engineImage: partial.engineImage ?? 'rivetdev/engine:3.1.1',
  };
  if (partial.build !== undefined) {
    resolved.build = partial.build;
  }
  return resolved;
}

function compileApp(
  app: AppResource,
  on: string | string[] | undefined,
  dependsOn: ReadonlyArray<string>,
  injectedEnv: Readonly<Record<string, string>>,
): AppInput {
  const def = app.definition;
  const base = (appType: 'backend' | 'frontend'): AppInput => {
    const input: AppInput = { name: app.name, appType };
    if (on !== undefined) {
      input.on = on;
    }
    if (def.source !== undefined) {
      input.appRoot = def.source;
    }
    if (def.domain !== undefined) {
      input.domain = def.domain;
    }
    if (dependsOn.length > 0) {
      input.dependsOn = [...dependsOn];
    }
    const hooks: HooksConfig = {};
    if (def.preDeploy !== undefined) {
      hooks.preDeploy = def.preDeploy;
    }
    if (def.postDeploy !== undefined) {
      hooks.postDeploy = def.postDeploy;
    }
    if (hooks.preDeploy !== undefined || hooks.postDeploy !== undefined) {
      input.hooks = hooks;
    }
    return input;
  };

  switch (def.appKind) {
    case 'backend': {
      const input = base('backend');
      const process: Pm2App = { name: app.name };
      if (def.port !== undefined) {
        process.port = def.port;
      }
      if (def.start !== undefined) {
        process.command = def.start;
      }
      if (def.instances !== undefined) {
        process.instances = def.instances;
      }
      const env = { ...injectedEnv, ...(def.env ?? {}) };
      if (Object.keys(env).length > 0) {
        process.env = env;
      }
      input.pm2 = { apps: [process] };
      if (def.healthCheck !== undefined) {
        input.healthCheck = { path: def.healthCheck };
      }
      if (def.zeroDowntime !== undefined) {
        input.zeroDowntime = def.zeroDowntime;
      }
      if (def.runtime !== undefined) {
        input.runtime = def.runtime;
      }
      if (def.watt !== undefined) {
        input.watt = { ...def.watt };
      }
      if (def.orange !== undefined) {
        input.orange = resolvedOrange(def.orange);
      }
      if (def.prebuilt !== undefined) {
        input.prebuilt = { paths: [...def.prebuilt.paths] };
      }
      return input;
    }
    case 'worker': {
      const input = base('backend');
      const process: Pm2App = { name: app.name };
      if (def.start !== undefined) {
        process.command = def.start;
      }
      if (def.instances !== undefined) {
        process.instances = def.instances;
      }
      const env = { ...injectedEnv, ...(def.env ?? {}) };
      if (Object.keys(env).length > 0) {
        process.env = env;
      }
      input.pm2 = { apps: [process] };
      input.healthCheck = { enabled: false };
      return input;
    }
    case 'frontend': {
      const input = base('frontend');
      if (def.buildDir !== undefined) {
        input.buildDir = def.buildDir;
      }
      return input;
    }
  }
}

function bindAddressFor(
  on: string | undefined,
  servers: Readonly<Record<string, SshConfig>>,
  needsRemoteAccess: boolean,
): string {
  if (!needsRemoteAccess) {
    return LOCAL_ACCESSORY_HOST;
  }
  const privateAddress = on === undefined ? undefined : servers[on]?.privateAddress;
  if (privateAddress !== undefined && privateAddress.length > 0) {
    return privateAddress.includes(':') ? `[${privateAddress}]` : privateAddress;
  }
  return '0.0.0.0';
}

function compileAccessory(
  accessory: AccessoryResource,
  on: string | undefined,
  issues: CompositionIssue[],
  bindAddress: string,
): AccessoryConfig {
  const def = accessory.definition;
  switch (def.service) {
    case 'postgres': {
      const password = def.password;
      if (password === undefined || password.length === 0) {
        issues.push({
          resource: accessory.id,
          message: 'needs a password',
          hint: 'call .password(process.env.DB_PASSWORD)',
        });
      }
      const major = Number.parseInt(def.version, 10);
      const dataDir = !Number.isNaN(major) && major >= 18
        ? '/var/lib/postgresql'
        : '/var/lib/postgresql/data';
      const config: AccessoryConfig = {
        image: `postgres:${def.version}`,
        port: `${bindAddress}:5432:5432`,
        directories: [`shipnode-${accessory.name}-data:${dataDir}`],
        env: { POSTGRES_PASSWORD: password ?? '' },
        healthCheck: { command: 'pg_isready -U postgres' },
      };
      if (on !== undefined) {
        config.on = on;
      }
      return config;
    }
    case 'redis': {
      const config: AccessoryConfig = {
        image: `redis:${def.version}`,
        port: `${bindAddress}:6379:6379`,
        directories: [`shipnode-${accessory.name}-data:/data`],
        healthCheck: { command: 'redis-cli ping' },
      };
      if (on !== undefined) {
        config.on = on;
      }
      return config;
    }
  }
}

function zodIssueToCompositionIssue(issue: ZodIssue, appIds: ReadonlyArray<string>): CompositionIssue {
  const [head, second, ...rest] = issue.path;
  if (head === 'apps' && typeof second === 'number') {
    const resource = appIds[second] ?? 'config';
    return {
      resource,
      message: issue.message,
      hint: `check ${rest.map(String).join('.')}`,
    };
  }
  if (head === 'accessories' && typeof second === 'string') {
    return {
      resource: `accessory:${second}`,
      message: issue.message,
      hint: `check ${rest.map(String).join('.')}`,
    };
  }
  if (head === 'servers' && typeof second === 'string') {
    return {
      resource: `server:${second}`,
      message: issue.message,
      hint: `check ${rest.map(String).join('.')}`,
    };
  }
  return {
    resource: 'config',
    message: issue.message,
    hint: `check ${issue.path.map(String).join('.')}`,
  };
}

function assembleEffect(
  input: AssembleInput,
  appIds: ReadonlyArray<string>,
): Effect.Effect<ShipnodeConfig, CompositionInvalid> {
  return Effect.try({
    try: () => assembleConfig(input),
    catch: (error) => error,
  }).pipe(
    Effect.catch((error) =>
      error instanceof ZodError
        ? Effect.fail(
            new CompositionInvalid({
              issues: error.issues.map((issue) => zodIssueToCompositionIssue(issue, appIds)),
            }),
          )
        : Effect.die(error),
    ),
  );
}

export function compileComposition(
  compositionValue: Composition,
): Effect.Effect<ShipnodeConfig, CompositionInvalid> {
  return Effect.gen(function* () {
    const { graph, issues: graphIssues } = analyzeGraph(compositionValue.resources);
    const issues: CompositionIssue[] = [...graphIssues];

    const serverResources = graph.resources.filter(
      (resource): resource is ServerResource => resource.kind === 'server',
    );

    const servers: Record<string, SshConfig> = {};
    for (const serverResource of serverResources) {
      const ssh = serverResource.definition.ssh;
      if (ssh.host === undefined || ssh.host.length === 0) {
        issues.push({
          resource: serverResource.id,
          message: 'has no address',
          hint: 'call .ssh("203.0.113.10")',
        });
        continue;
      }
      const entry: SshConfig = {
        host: ssh.host,
        user: ssh.user ?? 'deploy',
        port: ssh.port ?? 22,
      };
      if (ssh.privateAddress !== undefined) {
        entry.privateAddress = ssh.privateAddress;
      }
      if (ssh.identityFile !== undefined) {
        entry.identityFile = ssh.identityFile;
      }
      if (ssh.proxyMode !== undefined) {
        entry.proxyMode = ssh.proxyMode;
      }
      if (ssh.proxyCommand !== undefined) {
        entry.proxyCommand = ssh.proxyCommand;
      }
      servers[serverResource.name] = entry;
    }

    const serversByName = new Map(serverResources.map((server) => [server.name, server]));
    const conflicted = new Set(
      graphIssues
        .filter((issue) => issue.message === 'is defined twice with different settings')
        .map((issue) => issue.resource),
    );
    const apps: AppInput[] = [];
    const appIds: string[] = [];
    const reportedUnreachable = new Set<string>();
    const crossServerAccessories = new Set<string>();
    for (const resource of graph.resources) {
      if (resource.kind !== 'app') {
        continue;
      }
      const on = resolveAppOn(resource, serverResources, issues);
      const appServers = appServerNames(resource, serverResources);
      const dependsOn: string[] = [];
      for (const target of resource.definition.connect) {
        if (isResource(target) && target.kind === 'accessory') {
          dependsOn.push(target.name);
          const targetServer = accessoryServerName(target, serverResources);
          const localOnly =
            targetServer !== undefined &&
            appServers !== undefined &&
            appServers.length > 0 &&
            appServers.every((server) => server === targetServer);
          if (!localOnly && targetServer !== undefined && appServers !== undefined) {
            crossServerAccessories.add(target.name);
          }
        }
      }
      const injectedEnv = connectEnv(
        resource,
        serverResources,
        serversByName,
        issues,
        conflicted,
        reportedUnreachable,
      );
      apps.push(compileApp(resource, on, dependsOn, injectedEnv));
      appIds.push(resource.id);
    }

    const accessories: Record<string, AccessoryConfig> = {};
    const occupied = new Map<string, AccessoryResource>();
    let backedUp:
      | {
          readonly backup: BackupConfig;
          readonly on: string | undefined;
          readonly password: string | undefined;
        }
      | undefined;
    for (const resource of graph.resources) {
      if (resource.kind !== 'accessory') {
        continue;
      }
      const on = resolveAccessoryOn(resource, serverResources, issues);
      const port = resource.definition.service === 'postgres' ? 5432 : 6379;
      if (on !== undefined) {
        const key = `${on}:${port}`;
        const existing = occupied.get(key);
        if (existing !== undefined) {
          issues.push({
            resource: resource.id,
            message: `uses port ${port} on server:${on}, already taken by ${existing.id}`,
            hint: 'run it on another server',
          });
        } else {
          occupied.set(key, resource);
        }
      }
      const bindAddress = bindAddressFor(
        on,
        servers,
        crossServerAccessories.has(resource.name),
      );
      accessories[resource.name] = compileAccessory(resource, on, issues, bindAddress);
      if (resource.definition.service === 'postgres' && resource.definition.backup !== undefined) {
        if (backedUp !== undefined) {
          issues.push({
            resource: resource.id,
            message: 'only one database can be backed up per workspace',
            hint: 'remove .backup() from one of them',
          });
        } else {
          backedUp = {
            backup: resource.definition.backup,
            on,
            password: resource.definition.password,
          };
        }
      }
    }

    if (issues.length > 0) {
      return yield* Effect.fail(new CompositionInvalid({ issues }));
    }

    const input: AssembleInput & { environment?: string } = { servers, apps };
    if (Object.keys(accessories).length > 0) {
      input.accessories = accessories;
    }
    if (backedUp !== undefined) {
      input.backup = { ...backedUp.backup };
      const database: NetworkDatabaseConfig = {
        type: 'postgres',
        host: '127.0.0.1',
        port: 5432,
        name: 'postgres',
        user: 'postgres',
        password: backedUp.password ?? '',
      };
      if (backedUp.on !== undefined) {
        database.on = backedUp.on;
      }
      input.database = database;
    }
    if (compositionValue.options.remotePath !== undefined) {
      input.remotePath = compositionValue.options.remotePath;
    }
    if (compositionValue.options.nodeVersion !== undefined) {
      input.nodeVersion = compositionValue.options.nodeVersion;
    }
    if (compositionValue.options.environment !== undefined) {
      input.environment = compositionValue.options.environment;
    }
    if (compositionValue.options.pkgManager !== undefined) {
      input.pkgManager = compositionValue.options.pkgManager;
    }
    if (compositionValue.options.cloudflare !== undefined) {
      input.cloudflare = compositionValue.options.cloudflare;
    }

    return yield* assembleEffect(input, appIds);
  });
}

export function runCompose(compositionValue: Composition): ShipnodeConfig {
  const exit = Effect.runSyncExit(compileComposition(compositionValue));
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  const error = Cause.squash(exit.cause);
  if (error instanceof CompositionInvalid) {
    throw new ConfigError(
      'Invalid shipnode composition:\n' + describeCompositionIssues(error.issues),
    );
  }
  throw error;
}
