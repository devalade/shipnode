import type {
  ShipnodeConfig,
  ShipnodeApp,
  SshConfig,
  ServersInput,
  AccessoryConfig,
  RegistryConfig,
  Pm2App,
  HealthCheckConfig,
  DatabaseConfig,
  RedisConfig,
  BackupConfig,
  CloudflareConfig,
  HookFn,
  HooksConfig,
  PkgManager,
  AppRuntime,
  WattConfig,
  OrangeConfig,
} from '../shared/types.js';
import { assembleConfig } from './assembly.js';
import { composition, type Composition, type CompositionOptions } from '../compose/compile.js';
import type { ResourceInput } from '../compose/graph.js';

type BuilderState = {
  ssh?: SshConfig;
  servers?: ServersInput | Record<string, SshConfig>;
  remotePath?: string;
  nodeVersion?: string;
  environment?: string;
  pkgManager?: PkgManager;
  installCommand?: string;
  database?: DatabaseConfig;
  redis?: RedisConfig;
  backup?: BackupConfig;
  cloudflare?: CloudflareConfig;
  aliases?: Record<string, string>;
  registry?: RegistryConfig;
  accessories?: Record<string, AccessoryConfig>;
  // Legacy per-app input fields (synthesized to apps[0] by z.preprocess)
  app?: string;
  on?: string | string[];
  pm2?: { apps: Pm2App[] };
  runtime?: AppRuntime;
  watt?: WattConfig;
  orange?: Partial<OrangeConfig>;
  domain?: string;
  caddy?: ShipnodeApp['caddy'];
  keepReleases?: number;
  healthCheck?: Partial<HealthCheckConfig>;
  envFile?: string;
  buildDir?: string;
  zeroDowntime?: boolean;
  blueGreenRetention?: ShipnodeApp['blueGreenRetention'];
  altPort?: number;
  sharedDirs?: string[];
  sharedFiles?: string[];
  appRoot?: string;
  prebuilt?: ShipnodeApp['prebuilt'];
  hooks?: HooksConfig;
  dependsOn?: string[];
  apps?: Partial<ShipnodeApp>[];
};

type AppBuilderState = Omit<Partial<ShipnodeApp>, 'pm2'> & {
  pm2?: { apps: Pm2App[] };
};

export type WorkerOptions = Omit<Pm2App, 'port'>;

/**
 * @deprecated Use defineConfig([...resources]) from the composition API. See https://shipnode.dev/docs/composition/
 */
export class ShipnodeBuilder {
  private config: BuilderState = {};

  private firstApp(): Pm2App {
    if (!this.config.pm2) this.config.pm2 = { apps: [] };
    if (this.config.pm2.apps.length === 0) this.config.pm2.apps.push({ name: 'app' });
    return this.config.pm2.apps[0];
  }

  backend(): this {
    this.config.app = 'backend';
    return this;
  }

  frontend(): this {
    this.config.app = 'frontend';
    return this;
  }

  ssh(opts: SshConfig): this {
    this.config.ssh = { ...this.config.ssh, ...opts };
    return this;
  }

  /**
   * Every server shipnode touches, in one object. `hosts` is one host string,
   * or a list of them; every other key — `user`, `port`, `identityFile`,
   * `proxyMode`, `proxyCommand` — is the default for all of them.
   *
   * A host departs from the defaults by being an object instead of a string:
   * `hosts: ['1.1.1.1', { host: '1.1.1.2', port: 2222 }]` keeps the shared user
   * and identity on both boxes and moves the port on one. (`user@host` on a
   * string is the shorthand for overriding just the user.)
   *
   * The host string is the server's identity everywhere else — `on`, `--on`,
   * accessory `on`, status output — and the order of `hosts` is deployment
   * order.
   */
  servers(input: ServersInput | Record<string, SshConfig>): this {
    this.config.servers = input;
    return this;
  }

  on(...targets: Array<string | string[]>): this {
    this.config.on = targets.flat();
    return this;
  }

  cloudflareAccess(proxyCommand?: string): this {
    const existing = this.config.ssh ?? { host: '', user: '', port: 22 };
    this.config.ssh = {
      ...existing,
      proxyMode: 'cloudflare',
      proxyCommand: proxyCommand ?? existing.proxyCommand,
    };
    return this;
  }

  deployTo(path: string): this {
    this.config.remotePath = path;
    return this;
  }

  environment(name: string): this {
    this.config.environment = name;
    return this;
  }

  pm2(name: string, opts?: { instances?: number; maxMemory?: string }): this {
    const app = this.firstApp();
    app.name = name;
    if (opts?.instances !== undefined) app.instances = opts.instances;
    if (opts?.maxMemory !== undefined) app.maxMemory = opts.maxMemory;
    return this;
  }

  /**
   * Opt in to the wattpm runtime: the web app runs as worker threads sharing the
   * port via SO_REUSEPORT (its `instances` becomes the thread count) instead of
   * PM2 cluster/fork processes. `pm2` stays the default.
   */
  runtime(kind: 'watt', opts: WattConfig): this;
  runtime(kind: 'orange', opts?: Partial<OrangeConfig>): this;
  runtime(kind: 'pm2'): this;
  runtime(kind: AppRuntime, opts?: WattConfig | Partial<OrangeConfig>): this {
    this.config.runtime = kind;
    this.config.watt = kind === 'watt' ? opts as WattConfig : undefined;
    this.config.orange = kind === 'orange' ? (opts as Partial<OrangeConfig> | undefined) ?? {} : undefined;
    return this;
  }

  /**
   * An OpenOrange app: a Cloudflare Worker served by `orange serve` under PM2,
   * with its Durable Objects, D1 and KV in a Rivet engine on each server.
   * Shorthand for `.backend().runtime('orange', opts)`. See ADR-0011.
   */
  orange(opts: Partial<OrangeConfig> = {}): this {
    this.config.app = 'backend';
    return this.runtime('orange', opts);
  }

  /**
   * Serve the domain over plain HTTP. Use it when TLS ends in front of the
   * server, such as Cloudflare's Flexible mode, where Caddy's HTTPS redirect
   * would loop.
   */
  plainHttp(): this {
    this.config.caddy = { ...this.config.caddy, http: true };
    return this;
  }

  port(n: number): this {
    this.firstApp().port = n;
    return this;
  }

  worker(opts: WorkerOptions): this {
    if (!this.config.pm2) this.config.pm2 = { apps: [] };
    this.config.pm2.apps.push({ ...opts });
    return this;
  }

  domain(d: string): this {
    this.config.domain = d;
    return this;
  }

  keepReleases(n: number): this {
    this.config.keepReleases = n;
    return this;
  }

  /**
   * Enable zero-downtime (blue-green) releases for the web app. Optional
   * `altPort` sets the green port (defaults to an uncommon port offset by 10,000).
   */
  zeroDowntime(altPort?: number): this {
    this.config.zeroDowntime = true;
    if (altPort !== undefined) this.config.altPort = altPort;
    return this;
  }

  /** Disable the automatic blue-green strategy for a backend served by Caddy. */
  noZeroDowntime(): this {
    this.config.zeroDowntime = false;
    return this;
  }

  /**
   * What happens to the old colour after a successful blue-green switch: `warm`
   * (default) stops it but keeps its release so `rollback` can start it again,
   * `rollback` keeps it running for an instant flip, `none` stops it with no rollback.
   */
  blueGreenRetention(retention: ShipnodeApp['blueGreenRetention']): this {
    this.config.blueGreenRetention = retention;
    return this;
  }

  sharedDirs(dirs: string[]): this {
    this.config.sharedDirs = dirs;
    return this;
  }

  sharedFiles(files: string[]): this {
    this.config.sharedFiles = files;
    return this;
  }

  healthCheck(path: string, opts?: Partial<HealthCheckConfig>): this {
    this.config.healthCheck = {
      ...(this.config.healthCheck ?? {}),
      enabled: true,
      path,
      timeout: opts?.timeout ?? 30,
      retries: opts?.retries ?? 3,
      startupDelay: opts?.startupDelay ?? 3,
    };
    return this;
  }

  noHealthCheck(): this {
    this.config.healthCheck = { enabled: false, path: '/health', timeout: 30, retries: 3, startupDelay: 3 };
    return this;
  }

  envFile(f: string): this {
    this.config.envFile = f;
    return this;
  }

  nodeVersion(v: string): this {
    this.config.nodeVersion = v;
    return this;
  }

  pkgManager(pm: PkgManager, opts?: { installCommand?: string }): this {
    this.config.pkgManager = pm;
    if (opts?.installCommand !== undefined) this.config.installCommand = opts.installCommand;
    return this;
  }

  installCommand(cmd: string): this {
    this.config.installCommand = cmd;
    return this;
  }

  buildDir(dir: string): this {
    this.config.buildDir = dir;
    return this;
  }

  appRoot(dir: string): this {
    this.config.appRoot = dir;
    return this;
  }

  prebuilt(paths?: string[]): this {
    this.config.prebuilt = { paths: paths ?? ['.output', 'package.json'] };
    return this;
  }

  database(opts: DatabaseConfig): this {
    this.config.database = opts;
    return this;
  }

  redis(opts: RedisConfig): this {
    this.config.redis = opts;
    return this;
  }

  backup(opts: BackupConfig): this {
    this.config.backup = opts;
    return this;
  }

  cloudflare(opts: CloudflareConfig): this {
    this.config.cloudflare = opts;
    return this;
  }

  preDeploy(fn: HookFn): this {
    this.config.hooks = { ...(this.config.hooks ?? {}), preDeploy: fn };
    return this;
  }

  postDeploy(fn: HookFn): this {
    this.config.hooks = { ...(this.config.hooks ?? {}), postDeploy: fn };
    return this;
  }

  /** Runs once per roll, on the first replica. Migrations belong here, not in `preDeploy`. */
  beforeFleet(fn: HookFn): this {
    this.config.hooks = { ...(this.config.hooks ?? {}), beforeFleet: fn };
    return this;
  }

  /** Runs once per roll, on the last replica, after the whole fleet is on the new release. */
  afterFleet(fn: HookFn): this {
    this.config.hooks = { ...(this.config.hooks ?? {}), afterFleet: fn };
    return this;
  }

  aliases(map: Record<string, string>): this {
    this.config.aliases = { ...(this.config.aliases ?? {}), ...map };
    return this;
  }

  dependsOn(accessories: string[]): this {
    this.config.dependsOn = accessories;
    return this;
  }

  registry(opts: RegistryConfig): this {
    this.config.registry = opts;
    return this;
  }

  accessories(accessories: Record<string, AccessoryConfig>): this {
    this.config.accessories = accessories;
    return this;
  }

  /**
   * Start a new per-app sub-builder. Pair with `.apps([api, web])` on the workspace
   * builder to declare a multi-app deployment. See docs/adr/0004-workspace-multi-app.md.
   */
  app(): ShipnodeAppBuilder {
    return new ShipnodeAppBuilder();
  }

  /**
   * Declare the apps that compose this workspace. Each app gets its own release
   * directory, PM2 process group, Caddy site, and Cloudflare ingress entry. When
   * `.apps([])` is called, the per-app methods on this root builder (.pm2/.port/
   * .worker/.domain/.healthCheck/.preDeploy/.postDeploy/.appRoot/.envFile/etc.) are
   * ignored — the apps declared here take over. When `.apps([])` is not called, the
   * per-app methods continue to write to an implicit single default app (legacy 2.x
   * behavior). Mixing both is supported but `.apps([])` wins.
   */
  apps(apps: ShipnodeAppBuilder[]): this {
    this.config.apps = apps.map((b) => b.toApp());
    return this;
  }

  build(): ShipnodeConfig {
    return assembleConfig(this.config);
  }
}

/**
 * Per-app builder. Created via `shipnode.app()` or the standalone `app()` factory.
 * Mirrors the per-app subset of the workspace builder. Pass the result to
 * `shipnode.apps([...])` on the workspace builder to compose a multi-app deployment.
 *
 * @deprecated Use defineConfig([...resources]) from the composition API. See https://shipnode.dev/docs/composition/
 */
export class ShipnodeAppBuilder {
  private state: AppBuilderState = {};

  private firstPm2App(): Pm2App {
    if (!this.state.pm2) this.state.pm2 = { apps: [] };
    if (this.state.pm2.apps.length === 0) this.state.pm2.apps.push({ name: this.state.name ?? 'app' });
    return this.state.pm2.apps[0];
  }

  backend(): this {
    this.state.appType = 'backend';
    return this;
  }

  frontend(): this {
    this.state.appType = 'frontend';
    return this;
  }

  name(n: string): this {
    this.state.name = n;
    return this;
  }

  pm2(name: string, opts?: { instances?: number; maxMemory?: string }): this {
    const app = this.firstPm2App();
    app.name = name;
    if (opts?.instances !== undefined) app.instances = opts.instances;
    if (opts?.maxMemory !== undefined) app.maxMemory = opts.maxMemory;
    return this;
  }

  /**
   * Opt in to the wattpm runtime: the web app runs as worker threads sharing the
   * port via SO_REUSEPORT (its `instances` becomes the thread count) instead of
   * PM2 cluster/fork processes. `pm2` stays the default.
   */
  runtime(kind: 'watt', opts: WattConfig): this;
  runtime(kind: 'orange', opts?: Partial<OrangeConfig>): this;
  runtime(kind: 'pm2'): this;
  runtime(kind: AppRuntime, opts?: WattConfig | Partial<OrangeConfig>): this {
    this.state.runtime = kind;
    this.state.watt = kind === 'watt' ? opts as WattConfig : undefined;
    this.state.orange = kind === 'orange' ? (opts ?? {}) as OrangeConfig : undefined;
    return this;
  }

  /** An OpenOrange app. Shorthand for `.backend().runtime('orange', opts)`. See ADR-0011. */
  orange(opts: Partial<OrangeConfig> = {}): this {
    this.state.appType = 'backend';
    return this.runtime('orange', opts);
  }

  /** Serve the domain over plain HTTP; TLS ends in front of the server. */
  plainHttp(): this {
    this.state.caddy = { ...this.state.caddy, http: true };
    return this;
  }

  port(n: number): this {
    this.firstPm2App().port = n;
    return this;
  }

  worker(opts: WorkerOptions): this {
    if (!this.state.pm2) this.state.pm2 = { apps: [] };
    this.state.pm2.apps.push({ ...opts });
    return this;
  }

  domain(d: string): this {
    this.state.domain = d;
    return this;
  }

  /** A host, or a list of hosts. More than one is a fleet. */
  on(...targets: Array<string | string[]>): this {
    this.state.on = targets.flat();
    return this;
  }

  caddy(opts: { append?: string; http?: boolean }): this {
    this.state.caddy = opts;
    return this;
  }

  appRoot(dir: string): this {
    this.state.appRoot = dir;
    return this;
  }

  /** Upload only locally built runtime paths and skip remote install/build. */
  prebuilt(paths?: string[]): this {
    this.state.prebuilt = { paths: paths ?? ['.output', 'package.json'] };
    return this;
  }

  envFile(f: string): this {
    this.state.envFile = f;
    return this;
  }

  keepReleases(n: number): this {
    this.state.keepReleases = n;
    return this;
  }

  /**
   * Enable zero-downtime (blue-green) releases for this web app. Optional
   * `altPort` sets the green port (defaults to an uncommon port offset by 10,000).
   */
  zeroDowntime(altPort?: number): this {
    this.state.zeroDowntime = true;
    if (altPort !== undefined) this.state.altPort = altPort;
    return this;
  }

  /** Disable the automatic blue-green strategy for this backend served by Caddy. */
  noZeroDowntime(): this {
    this.state.zeroDowntime = false;
    return this;
  }

  /**
   * What happens to the old colour after a successful blue-green switch: `warm`
   * (default) stops it but keeps its release so `rollback` can start it again,
   * `rollback` keeps it running for an instant flip, `none` stops it with no rollback.
   */
  blueGreenRetention(retention: ShipnodeApp['blueGreenRetention']): this {
    this.state.blueGreenRetention = retention;
    return this;
  }

  sharedDirs(dirs: string[]): this {
    this.state.sharedDirs = dirs;
    return this;
  }

  sharedFiles(files: string[]): this {
    this.state.sharedFiles = files;
    return this;
  }

  buildDir(dir: string): this {
    this.state.buildDir = dir;
    return this;
  }

  healthCheck(path: string, opts?: Partial<HealthCheckConfig>): this {
    this.state.healthCheck = {
      ...(this.state.healthCheck ?? {}),
      enabled: true,
      path,
      timeout: opts?.timeout ?? 30,
      retries: opts?.retries ?? 3,
      startupDelay: opts?.startupDelay ?? 3,
    };
    return this;
  }

  noHealthCheck(): this {
    this.state.healthCheck = { enabled: false, path: '/health', timeout: 30, retries: 3, startupDelay: 3 };
    return this;
  }

  preDeploy(fn: HookFn): this {
    this.state.hooks = { ...(this.state.hooks ?? {}), preDeploy: fn };
    return this;
  }

  postDeploy(fn: HookFn): this {
    this.state.hooks = { ...(this.state.hooks ?? {}), postDeploy: fn };
    return this;
  }

  /** Runs once per roll, on the first replica. Migrations belong here, not in `preDeploy`. */
  beforeFleet(fn: HookFn): this {
    this.state.hooks = { ...(this.state.hooks ?? {}), beforeFleet: fn };
    return this;
  }

  /** Runs once per roll, on the last replica, after the whole fleet is on the new release. */
  afterFleet(fn: HookFn): this {
    this.state.hooks = { ...(this.state.hooks ?? {}), afterFleet: fn };
    return this;
  }

  dependsOn(accessories: string[]): this {
    this.state.dependsOn = accessories;
    return this;
  }

  /** Internal: hand off the accumulated state to the workspace builder. */
  toApp(): Partial<ShipnodeApp> {
    return this.state as Partial<ShipnodeApp>;
  }
}

/**
 * @deprecated Use defineConfig([...resources]) from the composition API. See https://shipnode.dev/docs/composition/
 */
export const shipnode = new ShipnodeBuilder();

/**
 * Standalone factory for a per-app sub-builder. Equivalent to `shipnode.app()`.
 *
 * @deprecated Use defineConfig([...resources]) from the composition API. See https://shipnode.dev/docs/composition/
 */
export function app(): ShipnodeAppBuilder {
  return new ShipnodeAppBuilder();
}

/**
 * @deprecated Use defineConfig([...resources]) from the composition API. See https://shipnode.dev/docs/composition/
 */
export function defineConfig(builder: ShipnodeBuilder): ShipnodeBuilder;
export function defineConfig(resources: ResourceInput, options?: CompositionOptions): Composition;
export function defineConfig(
  input: ShipnodeBuilder | ResourceInput,
  options?: CompositionOptions,
): ShipnodeBuilder | Composition {
  if (input instanceof ShipnodeBuilder) {
    return input;
  }
  return composition(input, options);
}
