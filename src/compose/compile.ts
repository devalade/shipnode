import { Cause, Effect, Exit } from 'effect';
import { ZodError, type ZodIssue } from 'zod';
import { assembleConfig, type AppInput, type AssembleInput } from '../config/assembly.js';
import { ConfigError } from '../shared/errors.js';
import type {
  AccessoryConfig,
  HooksConfig,
  Pm2App,
  PkgManager,
  ShipnodeConfig,
  SshConfig,
} from '../shared/types.js';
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
  readonly pkgManager?: PkgManager;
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

function compileApp(
  app: AppResource,
  on: string | string[] | undefined,
  dependsOn: ReadonlyArray<string>,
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
      if (def.env !== undefined && Object.keys(def.env).length > 0) {
        process.env = { ...def.env };
      }
      input.pm2 = { apps: [process] };
      if (def.healthCheck !== undefined) {
        input.healthCheck = { path: def.healthCheck };
      }
      if (def.zeroDowntime !== undefined) {
        input.zeroDowntime = def.zeroDowntime;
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
      if (def.env !== undefined && Object.keys(def.env).length > 0) {
        process.env = { ...def.env };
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

function compileAccessory(
  accessory: AccessoryResource,
  on: string | undefined,
  issues: CompositionIssue[],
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
        port: '127.0.0.1:5432:5432',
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
        port: '127.0.0.1:6379:6379',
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
      if (ssh.identityFile !== undefined) {
        entry.identityFile = ssh.identityFile;
      }
      servers[serverResource.name] = entry;
    }

    const apps: AppInput[] = [];
    const appIds: string[] = [];
    for (const resource of graph.resources) {
      if (resource.kind !== 'app') {
        continue;
      }
      const on = resolveAppOn(resource, serverResources, issues);
      const dependsOn: string[] = [];
      for (const target of resource.definition.connect) {
        if (isResource(target) && target.kind === 'accessory') {
          dependsOn.push(target.name);
        }
      }
      apps.push(compileApp(resource, on, dependsOn));
      appIds.push(resource.id);
    }

    const accessories: Record<string, AccessoryConfig> = {};
    const occupied = new Map<string, AccessoryResource>();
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
      accessories[resource.name] = compileAccessory(resource, on, issues);
    }

    if (issues.length > 0) {
      return yield* Effect.fail(new CompositionInvalid({ issues }));
    }

    const input: AssembleInput = { servers, apps };
    if (Object.keys(accessories).length > 0) {
      input.accessories = accessories;
    }
    if (compositionValue.options.remotePath !== undefined) {
      input.remotePath = compositionValue.options.remotePath;
    }
    if (compositionValue.options.nodeVersion !== undefined) {
      input.nodeVersion = compositionValue.options.nodeVersion;
    }
    if (compositionValue.options.pkgManager !== undefined) {
      input.pkgManager = compositionValue.options.pkgManager;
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
