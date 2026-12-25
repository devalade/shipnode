import type { ServerProvider } from '../domain/provider/contract.js';
import { expandHome } from '../shared/home-path.js';
import type {
  AppRuntime,
  BackupConfig,
  BlueGreenRetention,
  HookFn,
  OrangeConfig,
  Pm2Placement,
  PrebuiltConfig,
  WattConfig,
} from '../shared/types.js';

export const RESOURCE_BRAND: unique symbol = Symbol.for('shipnode.resource');

export type ResourceKind = 'server' | 'fleet' | 'app' | 'accessory';
export type AppKind = 'backend' | 'frontend' | 'worker';
export type AccessoryService = 'postgres' | 'redis' | 'custom';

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
      ssh: { ...this.definition.ssh, identityFile: expandHome(path) },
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
  readonly balancer?: ServerResource | true;
  readonly minReplicas?: number;
  /** Creates the fleet's servers when `shipnode scale` runs. */
  readonly provider?: ServerProvider;
}

function fleetDefinition(
  servers: readonly ServerResource[],
  balancer: ServerResource | true | undefined,
  minReplicas: number | undefined,
  provider: ServerProvider | undefined,
): FleetDefinition {
  const definition: {
    servers: readonly ServerResource[];
    balancer?: ServerResource | true;
    minReplicas?: number;
    provider?: ServerProvider;
  } = { servers };
  if (balancer !== undefined) {
    definition.balancer = balancer;
  }
  if (minReplicas !== undefined) {
    definition.minReplicas = minReplicas;
  }
  if (provider !== undefined) {
    definition.provider = provider;
  }
  return definition;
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
    // The provider is the user's own object (it may be a class with state): it is
    // kept as it is, never frozen.
    const { provider, ...rest } = definition;
    this.definition = Object.freeze(provider === undefined ? deepFreeze(rest) : { ...deepFreeze(rest), provider });
  }

  add(...servers: ServerResource[]): FleetResource {
    const current = this.definition;
    return new FleetResource(
      this.name,
      fleetDefinition(
        appendById(current.servers, servers),
        current.balancer,
        current.minReplicas,
        current.provider,
      ),
    );
  }

  balancer(target: ServerResource | boolean = true): FleetResource {
    const current = this.definition;
    let balancer: ServerResource | true | undefined;
    if (typeof target === 'boolean') {
      balancer = target ? true : undefined;
    } else {
      balancer = target;
    }
    return new FleetResource(
      this.name,
      fleetDefinition(current.servers, balancer, current.minReplicas, current.provider),
    );
  }

  minReplicas(count: number): FleetResource {
    const current = this.definition;
    return new FleetResource(
      this.name,
      fleetDefinition(current.servers, current.balancer, count, current.provider),
    );
  }

  /**
   * The provider that creates and deletes this fleet's servers when
   * `shipnode scale` runs, for example `.provider(hetzner({ ... }))`.
   */
  provider(provider: ServerProvider): FleetResource {
    const current = this.definition;
    return new FleetResource(
      this.name,
      fleetDefinition(current.servers, current.balancer, current.minReplicas, provider),
    );
  }
}

export interface HealthCheckOptions {
  readonly timeout?: number;
  readonly retries?: number;
  readonly startupDelay?: number;
}

export interface HealthCheckSetting {
  readonly path: string;
  readonly timeout?: number;
  readonly retries?: number;
  readonly startupDelay?: number;
}

export type HealthCheckDefinition = string | false | HealthCheckSetting;

export interface AppCaddyDefinition {
  readonly append?: string;
  readonly http?: boolean;
}

export interface ProcessOptions {
  readonly name: string;
  readonly command: string;
  readonly instances?: number | 'max';
  readonly maxMemory?: string;
  readonly env?: Record<string, string>;
  readonly placement?: Pm2Placement;
}

function copyProcess(options: ProcessOptions): ProcessOptions {
  const process: {
    name: string;
    command: string;
    instances?: number | 'max';
    maxMemory?: string;
    env?: Record<string, string>;
    placement?: Pm2Placement;
  } = { name: options.name, command: options.command };
  if (options.instances !== undefined) {
    process.instances = options.instances;
  }
  if (options.maxMemory !== undefined) {
    process.maxMemory = options.maxMemory;
  }
  if (options.env !== undefined) {
    process.env = { ...options.env };
  }
  if (options.placement !== undefined) {
    process.placement = options.placement;
  }
  return process;
}

/** Limits for `shipnode autoscale`: the server count of the app's provider fleet moves between them. */
export interface AutoscaleOptions {
  readonly min: number;
  readonly max: number;
  /** The load per core, in percent, the count tries to keep. */
  readonly load: number;
  /** Replace a server that was dead this many passes in a row. Off without it. */
  readonly replaceAfter?: number;
}

export interface AppDefinition {
  readonly appKind: AppKind;
  readonly source?: string;
  readonly on?: ServerResource | FleetResource;
  readonly connect: readonly (AppResource | AccessoryResource)[];
  readonly domain?: string;
  readonly preDeploy?: HookFn;
  readonly postDeploy?: HookFn;
  readonly beforeFleet?: HookFn;
  readonly afterFleet?: HookFn;
  readonly port?: number;
  readonly healthCheck?: HealthCheckDefinition;
  readonly zeroDowntime?: boolean;
  readonly altPort?: number;
  readonly blueGreenRetention?: BlueGreenRetention;
  readonly maxMemory?: string;
  readonly processes?: readonly ProcessOptions[];
  readonly placement?: Pm2Placement;
  readonly replicas?: number;
  readonly autoscale?: AutoscaleOptions;
  readonly start?: string;
  readonly instances?: number | 'max';
  readonly env?: Readonly<Record<string, string>>;
  readonly envFile?: string;
  readonly sharedDirs?: readonly string[];
  readonly sharedFiles?: readonly string[];
  readonly keepReleases?: number;
  readonly caddy?: AppCaddyDefinition;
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

  replicas(count: number): Self {
    return this.withDefinition({ ...this.definition, replicas: count });
  }

  /** Let `shipnode autoscale` move the fleet's server count between `min` and `max` to keep `load` percent. */
  autoscale(options: AutoscaleOptions): Self {
    return this.withDefinition({
      ...this.definition,
      autoscale: {
        min: options.min,
        max: options.max,
        load: options.load,
        ...(options.replaceAfter === undefined ? {} : { replaceAfter: options.replaceAfter }),
      },
    });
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

  beforeFleet(fn: HookFn): Self {
    return this.withDefinition({ ...this.definition, beforeFleet: fn });
  }

  afterFleet(fn: HookFn): Self {
    return this.withDefinition({ ...this.definition, afterFleet: fn });
  }

  envFile(path: string): Self {
    return this.withDefinition({ ...this.definition, envFile: path });
  }

  sharedDirs(dirs: string[]): Self {
    return this.withDefinition({ ...this.definition, sharedDirs: [...dirs] });
  }

  sharedFiles(files: string[]): Self {
    return this.withDefinition({ ...this.definition, sharedFiles: [...files] });
  }

  keepReleases(count: number): Self {
    return this.withDefinition({ ...this.definition, keepReleases: count });
  }

  caddy(options: AppCaddyDefinition): Self {
    const next: { append?: string; http?: boolean } = { ...this.definition.caddy };
    if (options.append !== undefined) {
      next.append = options.append;
    }
    if (options.http !== undefined) {
      next.http = options.http;
    }
    return this.withDefinition({ ...this.definition, caddy: next });
  }

  plainHttp(): Self {
    return this.caddy({ http: true });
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

  healthCheck(path: string | false, options?: HealthCheckOptions): BackendResource {
    if (path === false) {
      return this.withDefinition({ ...this.definition, healthCheck: false });
    }
    const timeout = options?.timeout;
    const retries = options?.retries;
    const startupDelay = options?.startupDelay;
    if (timeout === undefined && retries === undefined && startupDelay === undefined) {
      return this.withDefinition({ ...this.definition, healthCheck: path });
    }
    return this.withDefinition({
      ...this.definition,
      healthCheck: {
        path,
        ...(timeout !== undefined ? { timeout } : {}),
        ...(retries !== undefined ? { retries } : {}),
        ...(startupDelay !== undefined ? { startupDelay } : {}),
      },
    });
  }

  blueGreenRetention(mode: BlueGreenRetention): BackendResource {
    return this.withDefinition({ ...this.definition, blueGreenRetention: mode });
  }

  maxMemory(limit: string): BackendResource {
    return this.withDefinition({ ...this.definition, maxMemory: limit });
  }

  process(options: ProcessOptions): BackendResource {
    const next = copyProcess(options);
    const current = this.definition.processes ?? [];
    const index = current.findIndex((item) => item.name === next.name);
    const processes = index === -1
      ? [...current, next]
      : [...current.slice(0, index), next, ...current.slice(index + 1)];
    return this.withDefinition({ ...this.definition, processes });
  }

  zeroDowntime(on: boolean | number = true): BackendResource {
    if (typeof on === 'number') {
      return this.withDefinition({ ...this.definition, zeroDowntime: true, altPort: on });
    }
    return this.withDefinition({ ...this.definition, zeroDowntime: on, altPort: undefined });
  }

  start(cmd: string): BackendResource {
    return this.withDefinition({ ...this.definition, start: cmd });
  }

  /** Copies of the process on each server. `'max'` is one per CPU core of that server. */
  instances(count: number | 'max'): BackendResource {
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

  /** Copies of the process on each server. `'max'` is one per CPU core of that server. */
  instances(count: number | 'max'): WorkerResource {
    return this.withDefinition({ ...this.definition, instances: count });
  }

  env(record: Record<string, string>): WorkerResource {
    return this.withDefinition({
      ...this.definition,
      env: { ...this.definition.env, ...record },
    });
  }

  maxMemory(limit: string): WorkerResource {
    return this.withDefinition({ ...this.definition, maxMemory: limit });
  }

  placement(where: Pm2Placement): WorkerResource {
    return this.withDefinition({ ...this.definition, placement: where });
  }
}

export type AppResource = BackendResource | FrontendResource | WorkerResource;

export interface AccessoryDefinitionBase {
  readonly service: AccessoryService;
  readonly on?: ServerResource;
  readonly version: string;
}

export interface PostgresAccessoryDefinition extends AccessoryDefinitionBase {
  readonly service: 'postgres';
  readonly password?: string;
  readonly passwordDeclared?: boolean;
  readonly backup?: BackupConfig;
  readonly database?: string;
  readonly databasePerApp?: boolean;
  readonly port?: number;
  readonly tune?: PostgresTune;
  /** `false` leaves PgBouncer out. */
  readonly pool?: boolean;
  /** Copies on other servers, kept current by streaming replication. Two make it synchronous. */
  readonly replicas?: readonly ServerResource[];
}

/**
 * How PostgreSQL is sized. Without a choice ShipNode decides: `dedicated` when
 * no app runs on the database's server, `shared` otherwise.
 */
export type PostgresTune = 'shared' | 'dedicated' | 'off';

export interface RedisAccessoryDefinition extends AccessoryDefinitionBase {
  readonly service: 'redis';
  readonly password?: string;
  readonly passwordDeclared?: boolean;
  readonly port?: number;
}

export interface CustomAccessoryDefinition extends AccessoryDefinitionBase {
  readonly service: 'custom';
  readonly image?: string;
  readonly port?: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly directories?: readonly string[];
  readonly command?: string | readonly string[];
  readonly healthCheck?: string;
}

export type AccessoryDefinition =
  | PostgresAccessoryDefinition
  | RedisAccessoryDefinition
  | CustomAccessoryDefinition;

abstract class AccessoryBase<Self, Definition extends AccessoryDefinitionBase> {
  readonly kind = 'accessory' as const;
  readonly name: string;
  readonly id: string;
  readonly definition: Definition;
  readonly [RESOURCE_BRAND] = true;

  protected constructor(name: string, definition: Definition) {
    this.name = name;
    this.id = `accessory:${name}`;
    this.definition = deepFreeze(definition);
  }

  protected abstract withDefinition(definition: Definition): Self;

  on(server: ServerResource): Self {
    return this.withDefinition({ ...this.definition, on: server });
  }

  version(version: string): Self {
    return this.withDefinition({ ...this.definition, version });
  }
}

export class PostgresResource extends AccessoryBase<PostgresResource, PostgresAccessoryDefinition> {
  constructor(
    name: string,
    definition: PostgresAccessoryDefinition = { service: 'postgres', version: '17' },
  ) {
    super(name, definition);
  }

  protected withDefinition(definition: PostgresAccessoryDefinition): PostgresResource {
    return new PostgresResource(this.name, definition);
  }

  password(password: string | undefined): PostgresResource {
    return this.withDefinition({ ...this.definition, password, passwordDeclared: true });
  }

  /** The port published on the server; the container still listens on 5432. */
  port(port: number): PostgresResource {
    return this.withDefinition({ ...this.definition, port });
  }

  backup(options: BackupConfig): PostgresResource {
    return this.withDefinition({ ...this.definition, backup: { ...options } });
  }

  database(name: string): PostgresResource {
    return this.withDefinition({ ...this.definition, database: name, databasePerApp: undefined });
  }

  databasePerApp(): PostgresResource {
    return this.withDefinition({ ...this.definition, databasePerApp: true, database: undefined });
  }

  /**
   * PostgreSQL is started with settings sized to its server. `shared` plans
   * for half the server's memory, `dedicated` for all of it, `off` keeps
   * PostgreSQL's own defaults. Without this call ShipNode picks `dedicated`
   * when no app runs on the same server, and `shared` otherwise.
   */
  tune(mode: PostgresTune): PostgresResource {
    return this.withDefinition({ ...this.definition, tune: mode });
  }

  /**
   * PgBouncer runs next to the database and connected apps get
   * `DATABASE_POOL_URL` beside `DATABASE_URL`. `.pool(false)` leaves it out.
   */
  pool(enabled: boolean): PostgresResource {
    return this.withDefinition({ ...this.definition, pool: enabled });
  }

  /**
   * Keeps a copy of the database on another server. If the first server is
   * lost, `shipnode db promote` makes a copy the database apps write to. Apps
   * connect through a name that follows the primary, so they need no change
   * (ADR-0040).
   *
   * With one server the copy is current to within moments. With two, a write
   * is confirmed only once one of the copies has it, so a failover loses no
   * confirmed write, and one copy can be down (ADR-0041).
   */
  replica(...servers: ServerResource[]): PostgresResource {
    return this.withDefinition({ ...this.definition, replicas: [...servers] });
  }
}

export class RedisResource extends AccessoryBase<RedisResource, RedisAccessoryDefinition> {
  constructor(
    name: string,
    definition: RedisAccessoryDefinition = { service: 'redis', version: '7' },
  ) {
    super(name, definition);
  }

  protected withDefinition(definition: RedisAccessoryDefinition): RedisResource {
    return new RedisResource(this.name, definition);
  }

  password(password: string | undefined): RedisResource {
    return this.withDefinition({ ...this.definition, password, passwordDeclared: true });
  }

  /** The port published on the server; the container still listens on 6379. */
  port(port: number): RedisResource {
    return this.withDefinition({ ...this.definition, port });
  }
}

export class CustomAccessoryResource extends AccessoryBase<
  CustomAccessoryResource,
  CustomAccessoryDefinition
> {
  constructor(
    name: string,
    definition: CustomAccessoryDefinition = { service: 'custom', version: 'latest' },
  ) {
    super(name, definition);
  }

  protected withDefinition(definition: CustomAccessoryDefinition): CustomAccessoryResource {
    return new CustomAccessoryResource(this.name, definition);
  }

  image(image: string): CustomAccessoryResource {
    return this.withDefinition({ ...this.definition, image });
  }

  port(port: number): CustomAccessoryResource {
    return this.withDefinition({ ...this.definition, port });
  }

  env(record: Record<string, string>): CustomAccessoryResource {
    return this.withDefinition({
      ...this.definition,
      env: { ...this.definition.env, ...record },
    });
  }

  volumes(mounts: string[]): CustomAccessoryResource {
    return this.withDefinition({ ...this.definition, directories: [...mounts] });
  }

  command(cmd: string | string[]): CustomAccessoryResource {
    return this.withDefinition({
      ...this.definition,
      command: typeof cmd === 'string' ? cmd : [...cmd],
    });
  }

  healthCheck(cmd: string): CustomAccessoryResource {
    return this.withDefinition({ ...this.definition, healthCheck: cmd });
  }
}

export type AccessoryResource = PostgresResource | RedisResource | CustomAccessoryResource;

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

export function postgres(name = 'database'): PostgresResource {
  return new PostgresResource(name);
}

export function redis(name = 'cache'): RedisResource {
  return new RedisResource(name);
}

export function accessory(name: string): CustomAccessoryResource {
  return new CustomAccessoryResource(name);
}

export function isResource(value: unknown): value is Resource {
  return typeof value === 'object' && value !== null && Reflect.get(value, RESOURCE_BRAND) === true;
}
