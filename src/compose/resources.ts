import type {
  AppRuntime,
  BackupConfig,
  HookFn,
  OrangeConfig,
  PrebuiltConfig,
  WattConfig,
} from '../shared/types.js';

export const RESOURCE_BRAND: unique symbol = Symbol.for('shipnode.resource');

export type ResourceKind = 'server' | 'fleet' | 'app' | 'accessory';
export type AppKind = 'backend' | 'frontend' | 'worker';
export type AccessoryService = 'postgres' | 'redis';

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value)) {
      deepFreeze(nested);
    }
  }
  return value;
}

function appendById<T extends { readonly id: string }>(current: readonly T[], additions: readonly T[]): T[] {
  const next = [...current];
  const ids = new Set(next.map((item) => item.id));
  for (const addition of additions) {
    if (!ids.has(addition.id)) {
      next.push(addition);
      ids.add(addition.id);
    }
  }
  return next;
}

export interface ServerSshDefinition {
  readonly host?: string;
  readonly privateAddress?: string;
  readonly user?: string;
  readonly port?: number;
  readonly identityFile?: string;
  readonly proxyMode?: 'cloudflare';
  readonly proxyCommand?: string;
}

export interface ServerDefinition {
  readonly ssh: ServerSshDefinition;
}

export class ServerResource {
  readonly kind = 'server' as const;
  readonly name: string;
  readonly id: string;
  readonly definition: ServerDefinition;
  readonly [RESOURCE_BRAND] = true;

  constructor(name: string, definition: ServerDefinition = { ssh: {} }) {
    this.name = name;
    this.id = `server:${name}`;
    this.definition = deepFreeze(definition);
  }

  ssh(host: string, user = 'deploy'): ServerResource {
    return new ServerResource(this.name, {
      ssh: { ...this.definition.ssh, host, user },
    });
  }

  privateAddress(address: string): ServerResource {
    return new ServerResource(this.name, {
      ssh: { ...this.definition.ssh, privateAddress: address },
    });
  }

  port(port: number): ServerResource {
    return new ServerResource(this.name, {
      ssh: { ...this.definition.ssh, port },
    });
  }

  identityFile(path: string): ServerResource {
    return new ServerResource(this.name, {
      ssh: { ...this.definition.ssh, identityFile: path },
    });
  }

  cloudflareAccess(proxyCommand?: string): ServerResource {
    const command = proxyCommand ?? this.definition.ssh.proxyCommand;
    return new ServerResource(this.name, {
      ssh: {
        ...this.definition.ssh,
        proxyMode: 'cloudflare',
        ...(command !== undefined ? { proxyCommand: command } : {}),
      },
    });
  }
}

export interface FleetDefinition {
  readonly servers: readonly ServerResource[];
}

export class FleetResource {
  readonly kind = 'fleet' as const;
  readonly name: string;
  readonly id: string;
  readonly definition: FleetDefinition;
  readonly [RESOURCE_BRAND] = true;

  constructor(name: string, definition: FleetDefinition = { servers: [] }) {
    this.name = name;
    this.id = `fleet:${name}`;
    this.definition = deepFreeze(definition);
  }

  add(...servers: ServerResource[]): FleetResource {
    return new FleetResource(this.name, {
      servers: appendById(this.definition.servers, servers),
    });
  }
}

export interface AppDefinition {
  readonly appKind: AppKind;
  readonly source?: string;
  readonly on?: ServerResource | FleetResource;
  readonly connect: readonly (AppResource | AccessoryResource)[];
  readonly domain?: string;
  readonly preDeploy?: HookFn;
  readonly postDeploy?: HookFn;
  readonly port?: number;
  readonly healthCheck?: string;
  readonly zeroDowntime?: boolean;
  readonly start?: string;
  readonly instances?: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly buildDir?: string;
  readonly runtime?: AppRuntime;
  readonly watt?: WattConfig;
  readonly orange?: Partial<OrangeConfig>;
  readonly prebuilt?: PrebuiltConfig;
}

abstract class AppBase<Self> {
  readonly kind = 'app' as const;
  readonly name: string;
  readonly id: string;
  readonly definition: AppDefinition;
  readonly [RESOURCE_BRAND] = true;

  protected constructor(name: string, definition: AppDefinition) {
    this.name = name;
    this.id = `app:${name}`;
    this.definition = deepFreeze(definition);
  }

  protected abstract withDefinition(definition: AppDefinition): Self;

  source(dir: string): Self {
    return this.withDefinition({ ...this.definition, source: dir });
  }

  on(target: ServerResource | FleetResource): Self {
    return this.withDefinition({ ...this.definition, on: target });
  }

  connect(...targets: Array<AppResource | AccessoryResource>): Self {
    return this.withDefinition({
      ...this.definition,
      connect: appendById(this.definition.connect, targets),
    });
  }

  domain(domain: string): Self {
    return this.withDefinition({ ...this.definition, domain });
  }

  preDeploy(fn: HookFn): Self {
    return this.withDefinition({ ...this.definition, preDeploy: fn });
  }

  postDeploy(fn: HookFn): Self {
    return this.withDefinition({ ...this.definition, postDeploy: fn });
  }
}

export class BackendResource extends AppBase<BackendResource> {
  constructor(name: string, definition: AppDefinition = { appKind: 'backend', connect: [], env: {} }) {
    super(name, definition);
  }

  protected withDefinition(definition: AppDefinition): BackendResource {
    return new BackendResource(this.name, definition);
  }

  port(port: number): BackendResource {
    return this.withDefinition({ ...this.definition, port });
  }

  healthCheck(path: string): BackendResource {
    return this.withDefinition({ ...this.definition, healthCheck: path });
  }

  zeroDowntime(on = true): BackendResource {
    return this.withDefinition({ ...this.definition, zeroDowntime: on });
  }

  start(cmd: string): BackendResource {
    return this.withDefinition({ ...this.definition, start: cmd });
  }

  instances(count: number): BackendResource {
    return this.withDefinition({ ...this.definition, instances: count });
  }

  env(record: Record<string, string>): BackendResource {
    return this.withDefinition({
      ...this.definition,
      env: { ...this.definition.env, ...record },
    });
  }

  prebuilt(paths?: string[]): BackendResource {
    return this.withDefinition({
      ...this.definition,
      prebuilt: { paths: paths === undefined ? ['.output', 'package.json'] : [...paths] },
    });
  }

  watt(config: WattConfig): BackendResource {
    return this.withDefinition({
      ...this.definition,
      runtime: 'watt',
      watt: { ...config },
      orange: undefined,
    });
  }

  orange(config: Partial<OrangeConfig> = {}): BackendResource {
    return this.withDefinition({
      ...this.definition,
      runtime: 'orange',
      orange: { ...config },
      watt: undefined,
    });
  }
}

export class FrontendResource extends AppBase<FrontendResource> {
  constructor(name: string, definition: AppDefinition = { appKind: 'frontend', connect: [] }) {
    super(name, definition);
  }

  protected withDefinition(definition: AppDefinition): FrontendResource {
    return new FrontendResource(this.name, definition);
  }

  buildDir(dir: string): FrontendResource {
    return this.withDefinition({ ...this.definition, buildDir: dir });
  }

  /** Variables for the local build, e.g. `{ VITE_API_URL: '...' }`. */
  env(record: Record<string, string>): FrontendResource {
    return this.withDefinition({
      ...this.definition,
      env: { ...this.definition.env, ...record },
    });
  }
}

export class WorkerResource extends AppBase<WorkerResource> {
  constructor(name: string, definition: AppDefinition = { appKind: 'worker', connect: [], env: {} }) {
    super(name, definition);
  }

  protected withDefinition(definition: AppDefinition): WorkerResource {
    return new WorkerResource(this.name, definition);
  }

  start(cmd: string): WorkerResource {
    return this.withDefinition({ ...this.definition, start: cmd });
  }

  instances(count: number): WorkerResource {
    return this.withDefinition({ ...this.definition, instances: count });
  }

  env(record: Record<string, string>): WorkerResource {
    return this.withDefinition({
      ...this.definition,
      env: { ...this.definition.env, ...record },
    });
  }
}

export type AppResource = BackendResource | FrontendResource | WorkerResource;

export interface AccessoryDefinition {
  readonly service: AccessoryService;
  readonly on?: ServerResource;
  readonly version: string;
  readonly password?: string;
  readonly backup?: BackupConfig;
}

abstract class AccessoryBase<Self> {
  readonly kind = 'accessory' as const;
  readonly name: string;
  readonly id: string;
  readonly definition: AccessoryDefinition;
  readonly [RESOURCE_BRAND] = true;

  protected constructor(name: string, definition: AccessoryDefinition) {
    this.name = name;
    this.id = `accessory:${name}`;
    this.definition = deepFreeze(definition);
  }

  protected abstract withDefinition(definition: AccessoryDefinition): Self;

  on(server: ServerResource): Self {
    return this.withDefinition({ ...this.definition, on: server });
  }

  version(version: string): Self {
    return this.withDefinition({ ...this.definition, version });
  }
}

export class PostgresResource extends AccessoryBase<PostgresResource> {
  constructor(name: string, definition: AccessoryDefinition = { service: 'postgres', version: '17' }) {
    super(name, definition);
  }

  protected withDefinition(definition: AccessoryDefinition): PostgresResource {
    return new PostgresResource(this.name, definition);
  }

  password(password: string | undefined): PostgresResource {
    return this.withDefinition({ ...this.definition, password });
  }

  backup(options: BackupConfig): PostgresResource {
    return this.withDefinition({ ...this.definition, backup: { ...options } });
  }
}

export class RedisResource extends AccessoryBase<RedisResource> {
  constructor(name: string, definition: AccessoryDefinition = { service: 'redis', version: '7' }) {
    super(name, definition);
  }

  protected withDefinition(definition: AccessoryDefinition): RedisResource {
    return new RedisResource(this.name, definition);
  }
}

export type AccessoryResource = PostgresResource | RedisResource;

export type Resource = ServerResource | FleetResource | AppResource | AccessoryResource;

export function server(name: string): ServerResource {
  return new ServerResource(name);
}

export function fleet(name: string): FleetResource {
  return new FleetResource(name);
}

export function backend(name: string): BackendResource {
  return new BackendResource(name);
}

export function frontend(name: string): FrontendResource {
  return new FrontendResource(name);
}

export function worker(name: string): WorkerResource {
  return new WorkerResource(name);
}

export function postgres(name: string): PostgresResource {
  return new PostgresResource(name);
}

export function redis(name: string): RedisResource {
  return new RedisResource(name);
}

export function isResource(value: unknown): value is Resource {
  return typeof value === 'object' && value !== null && Reflect.get(value, RESOURCE_BRAND) === true;
}
