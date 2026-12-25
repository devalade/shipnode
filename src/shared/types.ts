export type AppType = 'backend' | 'frontend';
export type BlueGreenRetention = 'warm' | 'rollback' | 'none';

export type PkgManager = 'npm' | 'yarn' | 'pnpm' | 'bun';

export type DatabaseType = 'postgres' | 'mysql' | 'sqlite' | 'mongodb';

export interface SqliteDatabaseConfig {
  type: 'sqlite';
  /**
   * Which server hosts this database. Provisioning (`shipnode setup`) only runs
   * on that server; every other server's scoped config drops the field. Omitted,
   * it resolves the same way an app's `on` does — `default`, or the sole server.
   */
  on?: string;
  name: string;
}

export interface NetworkDatabaseConfig {
  type: 'postgres' | 'mysql' | 'mongodb';
  /** Which server hosts this database. See {@link SqliteDatabaseConfig.on}. */
  on?: string;
  host: string;
  port: number;
  name: string;
  user: string;
  password?: string;
}

export interface SshConfig {
  host: string;
  /** Address apps use to reach this server privately; SSH still uses `host`. */
  privateAddress?: string;
  user: string;
  port: number;
  identityFile?: string;
  /**
   * An extra `known_hosts` file the uploads trust, next to the user's own. Set
   * for servers a provider created: `.shipnode/known_hosts` (ADR 0025).
   */
  knownHostsFile?: string;
  proxyMode?: 'cloudflare';
  proxyCommand?: string;
}

/**
 * How to connect. Declared on the servers object it applies to every host;
 * declared on one host it applies to that host only, and wins.
 */
export interface ServerDefaults {
  /** SSH user. On the servers object, `user@host` on a host overrides it. Defaults to `root`. */
  user?: string;
  /** SSH port. Defaults to 22. */
  port?: number;
  identityFile?: string;
  proxyMode?: 'cloudflare';
  proxyCommand?: string;
}

/**
 * One entry of `.servers({ hosts: [...] })`. A bare string is the host, taking
 * every setting from the servers object (`user@host` overrides the user); the
 * object form is how one host departs from the shared settings.
 */
export type ServerHostEntry = string | (ServerDefaults & { host: string });

/**
 * The whole servers declaration: how to connect, and which boxes. The host
 * string is the server's identity everywhere else — `on`, `--on`, accessory
 * `on`, status output — and declaration order is deployment order.
 */
export interface ServersInput extends ServerDefaults {
  hosts: ServerHostEntry | ServerHostEntry[];
}

export interface Pm2App {
  name: string;
  command?: string;
  /** A count, or `'max'` for one per CPU core of the server. Resolved when a command connects. */
  instances?: number | 'max';
  maxMemory?: string;
  port?: number;
  env?: Record<string, string>;
  /**
   * Where this process runs across a fleet. `all` (the default) starts it on
   * every replica, which is what you want for a web process and for a queue
   * worker that competes for jobs. `primary` starts it only on the first server
   * the app is declared on — the cron/scheduler case, where N copies means every
   * scheduled job fires N times.
   *
   * Ignored outside a fleet: a single server is always the primary.
   */
  placement?: Pm2Placement;
}

export type Pm2Placement = 'all' | 'primary';

export interface Pm2Config {
  apps: Pm2App[];
}

/** Process supervisor for a backend app. `pm2` is the default. */
export type AppRuntime = 'pm2' | 'watt' | 'orange';

/**
 * Settings for the `orange` runtime: a Cloudflare Worker run by OpenOrange's
 * `orange serve`, with Durable Objects, D1 and KV stored in a Rivet engine on
 * the same server. See ADR-0011.
 */
export interface OrangeConfig {
  /** Wrangler config OpenOrange packages. Defaults to `wrangler.jsonc`. */
  config: string;
  /** Local build command run before packaging. Defaults to the `build` script. */
  build?: string;
  /** Rivet engine image started on each server. */
  engineImage: string;
}

/**
 * Settings for the opt-in `watt` runtime (wattpm — worker threads sharing the
 * web port via SO_REUSEPORT). The web app runs under wattpm; every other
 * declared process (workers) runs as its own systemd unit. `instances` on the
 * web app becomes the worker-thread count.
 */
export interface WattConfig {
  /** Entry file the web app loads inside each worker thread, e.g. `dist/server.js`. It must listen on `process.env.PORT`. */
  main: string;
  /** wattpm capability module. Defaults to `@platformatic/node`. */
  module?: string;
  /** Recycle a worker whose heap exceeds this (`512M`, `1G`). Defaults to the web app's `maxMemory`. */
  maxHeapUsed?: string;
}

export interface DockerConfig {
  image?: string;
  dockerfile: string;
  context: string;
  port: number;
  containerPort: number;
  buildArgs?: Record<string, string>;
  runArgs?: string[];
}

export interface RegistryConfig {
  server: string;
  username: string;
  passwordEnv: string;
}

export interface AccessoryConfig {
  image: string;
  on?: string;
  port?: string | string[];
  /** Docker `-v` mounts (`named:/path` or `/host:/container`). */
  directories?: string[];
  /**
   * Alias for `directories` (Compose-style name). Prefer `directories`.
   * If both are set, `directories` wins.
   */
  volumes?: string[];
  networks?: string[];
  command?: string | string[];
  labels?: Record<string, string>;
  restart?: 'no' | 'always' | 'unless-stopped' | 'on-failure';
  resources?: {
    memory?: string;
    memoryReservation?: string;
    cpus?: string;
  };
  stopTimeout?: number;
  env?: Record<string, string>;
  registry?: RegistryConfig;
  healthCheck?: {
    command: string;
  };
  /**
   * A shell command run on the server after the accessory is started and healthy,
   * on every deploy; must be idempotent.
   */
  init?: {
    command: string;
  };
  /**
   * Start PostgreSQL with settings sized to the server's memory and cores.
   * `shared`: apps run on the same server. `dedicated`: nothing else does.
   */
  postgresTuning?: 'shared' | 'dedicated';
  /** Set on every node of a `postgres()` with replicas. Deploy starts them together (ADR-0040). */
  cluster?: PostgresClusterNode;
}

/** One node of a `postgres()` with replicas. */
export interface PostgresClusterNode {
  /** The name of the `postgres()` resource the nodes belong to. */
  cluster: string;
  /** The accessory names of the other nodes. */
  peers: string[];
  /** Their addresses, in the same order. */
  peerAddresses: string[];
  /** True for the node that is created when none holds data yet. */
  first: boolean;
  /** The address apps and the other nodes reach this node at. */
  address: string;
  /** The published port, the same on every node. */
  port: number;
  /** True when a write waits for one replica before it is confirmed (two replicas, ADR-0041). */
  synchronous: boolean;
}

export interface HealthCheckConfig {
  enabled: boolean;
  path: string;
  timeout: number;
  retries: number;
  startupDelay: number;
  /**
   * Whether the probe needs a 2xx/3xx. When false, any answer below 500 counts
   * as up. The config schema sets it to false when no path was configured, so an
   * app without a `/health` route still deploys. Omitted means strict.
   */
  strict?: boolean;
}

export type DatabaseConfig = SqliteDatabaseConfig | NetworkDatabaseConfig;

export interface RedisConfig {
  /** Which server hosts Redis. See {@link SqliteDatabaseConfig.on}. */
  on?: string;
  host: string;
  port: number;
  password?: string;
}

export interface BackupConfig {
  s3Bucket: string;
  s3Prefix?: string;
  s3Endpoint?: string;
  schedule?: 'hourly' | 'daily' | 'weekly';
  retentionDays?: number;
  strategy?: 'snapshot' | 'restic';
  keepDaily?: number;
  keepWeekly?: number;
  keepMonthly?: number;
}

export interface CloudflareConfig {
  zone: string;
  sshHostname?: string;
  tunnelName?: string;
  lockdownFirewall?: boolean;
  accessEmails?: string[];
  bootstrapSshHost?: string;
}

export interface HookContext {
  config: ShipnodeConfig;
  app: ShipnodeApp;
  release: string;
  releasePath: string;
  env: string;
  exec(cmd: string, options?: ExecOptions): Promise<ExecResult>;
}

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeout?: number;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type HookFn = (ctx: HookContext) => Promise<void> | void;

export interface HooksConfig {
  preDeploy?: HookFn;
  postDeploy?: HookFn;
  /**
   * Runs **once per roll**, on the first replica, at the same point as
   * `preDeploy` — the new release is staged but not yet live anywhere. This is
   * where database migrations belong: `preDeploy` runs once per replica, so on a
   * three-server fleet it would run your migration three times.
   */
  beforeFleet?: HookFn;
  /**
   * Runs **once per roll**, on the last replica, after its `postDeploy`. Every
   * replica is on the new release by then, so this is the place for the
   * contract half of an expand/contract migration, or for announcing the
   * release. A roll that fails partway never reaches it.
   */
  afterFleet?: HookFn;
}

/**
 * A single deployment unit (a "deploy unit" in ADR 0004 terminology). A workspace
 * declares one or more of these; each has its own release directory, PM2 process
 * group, Caddy site, and Cloudflare ingress entry.
 */
export interface PrebuiltConfig {
  /**
   * Files or directories to upload to the release, relative to `appRoot` (or
   * the repo root without one). Defaults to the Nitro/TanStack Start runtime:
   * `.output` and `package.json`.
   */
  paths: string[];
}

export interface ShipnodeApp {
  name: string;
  appType: AppType;
  /**
   * Where this app runs: a host, or a list of hosts — the same strings the
   * servers object is keyed by. Resolving to more than one host makes it a
   * fleet: deployed by rolling through the replicas one at a time, blue-green
   * per replica.
   */
  on?: string | string[];
  /**
   * Deploy refuses to touch a healthy replica when fewer than this many other
   * replicas are healthy.
   */
  minReplicas?: number;
  /**
   * Limits for shipnode autoscale: the server count of this app's provider fleet
   * moves between min and max to keep the load per core near `load` percent.
   */
  autoscale?: { min: number; max: number; load: number; replaceAfter?: number };
  appRoot?: string;
  /**
   * Upload only the listed runtime paths built on the developer's machine and
   * skip remote install/build and package relinking. Use for self-contained
   * server bundles such as Nitro's `.output`.
   */
  prebuilt?: PrebuiltConfig;
  domain?: string;
  /**
   * A Caddy load balancer ShipNode manages for this fleet app, on the named server.
   */
  balancer?: { on: string };
  caddy?: {
    append?: string;
    /** Serve plain HTTP on the domain; TLS terminates upstream (e.g. Cloudflare Flexible). */
    http?: boolean;
  };
  pm2?: Pm2Config;
  /** Process supervisor. Defaults to `pm2`; `watt` is opt-in and needs `watt`. */
  runtime?: AppRuntime;
  watt?: WattConfig;
  orange?: OrangeConfig;
  docker?: DockerConfig;
  healthCheck: HealthCheckConfig;
  envFile: string;
  keepReleases: number;
  /**
   * Zero-downtime (blue-green) releases for a backend web app. Defaults to true
   * when the backend has a domain and a PM2 web port. When true the
   * new release boots on the idle colour's port while the old colour keeps
   * serving; Caddy's upstream is flipped only after the health check passes.
   * Requires one pm2 app with a port. See docs/adr and blue-green.ts.
   */
  zeroDowntime: boolean;
  /**
   * What to do with the previously active web process after a successful
   * blue-green switch. `rollback` keeps it available for an instant rollback;
   * `none` stops it immediately to reclaim its memory.
   */
  blueGreenRetention: BlueGreenRetention;
  /**
   * The second port used by blue-green. Blue = the web app's port, green =
   * `altPort` (defaults to an uncommon port offset by 10,000). Both colours may
   * be resident at once, so this port must be free on the host.
   */
  altPort?: number;
  sharedDirs?: string[];
  sharedFiles?: string[];
  buildDir?: string;
  /**
   * Variables set for a frontend's local build, added to the current
   * environment. The composition fills it from `.connect()` and `.env()`.
   */
  buildEnv?: Record<string, string>;
  hooks?: HooksConfig;
  dependsOn?: string[];
}

export interface ShipnodeConfig {
  // workspace-level
  ssh: SshConfig;
  /** Every server, keyed by host — the same strings `on` and `--on` accept. */
  servers: Record<string, SshConfig>;
  remotePath: string;
  nodeVersion: string;
  /** Named environment exposed to hook contexts. Defaults to `production`. */
  environment?: string;
  /** The project this config belongs to: the package.json name. Deploy marks what it creates with it so `shipnode prune` never touches another project's apps. */
  project?: string;
  pkgManager?: PkgManager;
  /** Override the install command run on the server. Defaults to the package manager's standard install (e.g. `npm ci`). Use to add flags like `--legacy-peer-deps`, switch to a frozen-lockfile variant, etc. */
  installCommand?: string;
  database?: DatabaseConfig;
  redis?: RedisConfig;
  backup?: BackupConfig;
  cloudflare?: CloudflareConfig;
  aliases?: Record<string, string>;
  registry?: RegistryConfig;
  accessories?: Record<string, AccessoryConfig>;

  /** Canonical app list. Always populated by assembleConfig (length >= 1). */
  apps: ShipnodeApp[];
}

export interface ReleaseRecord {
  timestamp: string;
  status: 'success' | 'failed';
  duration: number;
  gitCommit?: string;
  healthAttempts?: number;
  healthResponseMs?: number;
  previousRelease?: string;
}

export interface FrameworkDetectionResult {
  name: string;
  appType: AppType | 'unknown';
  port?: number;
  orm?: string;
}

export interface DeployContext {
  config: ShipnodeConfig;
  ssh: import('../infrastructure/ssh/connection.js').SshConnection;
  releasePath: string;
  previousRelease?: string;
  gitCommit?: string;
  deployStart: number;
}
