import type { ResourceKind } from './resources.js';

export type CatalogFactory =
  | 'server'
  | 'fleet'
  | 'backend'
  | 'frontend'
  | 'worker'
  | 'postgres'
  | 'redis'
  | 'accessory';

export interface CatalogMethod {
  readonly name: string;
  readonly signature: string;
  readonly summary: string;
}

export interface CatalogEntry {
  readonly factory: CatalogFactory;
  readonly kind: ResourceKind;
  readonly summary: string;
  readonly methods: readonly CatalogMethod[];
}

export const RESOURCE_CATALOG: readonly CatalogEntry[] = [
  {
    factory: 'server',
    kind: 'server',
    summary: 'Declare a server reachable over SSH.',
    methods: [
      {
        name: 'ssh',
        signature: 'ssh(host: string, user?: string): ServerResource',
        summary: 'Set the SSH host address and optional login user.',
      },
      {
        name: 'privateAddress',
        signature: 'privateAddress(address: string): ServerResource',
        summary: 'Set the private address apps use to reach this server; SSH still uses ssh(host).',
      },
      {
        name: 'port',
        signature: 'port(port: number): ServerResource',
        summary: 'Set the SSH port.',
      },
      {
        name: 'identityFile',
        signature: 'identityFile(path: string): ServerResource',
        summary: 'Set the SSH private key file path.',
      },
      {
        name: 'cloudflareAccess',
        signature: 'cloudflareAccess(proxyCommand?: string): ServerResource',
        summary: 'Reach this server over SSH through Cloudflare Access.',
      },
    ],
  },
  {
    factory: 'fleet',
    kind: 'fleet',
    summary: 'Group servers into a fleet for an app or replica set.',
    methods: [
      {
        name: 'add',
        signature: 'add(...servers: ServerResource[]): FleetResource',
        summary: 'Add servers as members of the fleet.',
      },
      {
        name: 'minReplicas',
        signature: 'minReplicas(count: number): FleetResource',
        summary: 'Refuse to touch a healthy replica when fewer than this many other replicas are healthy.',
      },
      {
        name: 'balancer',
        signature: 'balancer(target?: ServerResource | boolean): FleetResource',
        summary: 'Put a ShipNode-managed Caddy load balancer in front of the fleet, on the first server or the given one.',
      },
      {
        name: 'provider',
        signature: 'provider(provider: ServerProvider): FleetResource',
        summary: 'Servers for this fleet are created and deleted by this provider when shipnode scale runs, for example hetzner({ type, location, sshKeys }).',
      },
    ],
  },
  {
    factory: 'backend',
    kind: 'app',
    summary: 'Declare a backend app managed by PM2 or watt.',
    methods: [
      {
        name: 'source',
        signature: 'source(dir: string): BackendResource',
        summary: 'Set the app source directory.',
      },
      {
        name: 'on',
        signature: 'on(target: ServerResource | FleetResource): BackendResource',
        summary: 'Place the app on a server or fleet.',
      },
      {
        name: 'replicas',
        signature: 'replicas(count: number): BackendResource',
        summary: 'Run this many copies on the fleet, picked by rendezvous hashing.',
      },
      {
        name: 'autoscale',
        signature: 'autoscale(options: { min: number; max: number; load: number; replaceAfter?: number }): BackendResource',
        summary: 'Let shipnode autoscale move the provider fleet between min and max servers to keep the load per core near load percent.',
      },
      {
        name: 'connect',
        signature: 'connect(...targets: Array<AppResource | AccessoryResource>): BackendResource',
        summary: 'Declare app and accessory dependencies.',
      },
      {
        name: 'domain',
        signature: 'domain(domain: string): BackendResource',
        summary: 'Serve the app on a domain through Caddy.',
      },
      {
        name: 'preDeploy',
        signature: 'preDeploy(fn: HookFn): BackendResource',
        summary: 'Run a hook before deployment.',
      },
      {
        name: 'postDeploy',
        signature: 'postDeploy(fn: HookFn): BackendResource',
        summary: 'Run a hook after deployment.',
      },
      {
        name: 'beforeFleet',
        signature: 'beforeFleet(fn: HookFn): BackendResource',
        summary: 'Run a hook once per roll on the first replica.',
      },
      {
        name: 'afterFleet',
        signature: 'afterFleet(fn: HookFn): BackendResource',
        summary: 'Run a hook once per roll on the last replica, after its postDeploy.',
      },
      {
        name: 'envFile',
        signature: 'envFile(path: string): BackendResource',
        summary: 'Set the dotenv file path read on the server.',
      },
      {
        name: 'sharedDirs',
        signature: 'sharedDirs(dirs: string[]): BackendResource',
        summary: 'Share directories across releases.',
      },
      {
        name: 'sharedFiles',
        signature: 'sharedFiles(files: string[]): BackendResource',
        summary: 'Share files across releases.',
      },
      {
        name: 'keepReleases',
        signature: 'keepReleases(count: number): BackendResource',
        summary: 'Set how many releases to keep on the server.',
      },
      {
        name: 'caddy',
        signature: 'caddy(options: { append?: string; http?: boolean }): BackendResource',
        summary: 'Configure the Caddy site, merging over previous options.',
      },
      {
        name: 'plainHttp',
        signature: 'plainHttp(): BackendResource',
        summary: 'Serve the domain over plain HTTP; TLS terminates upstream.',
      },
      {
        name: 'port',
        signature: 'port(port: number): BackendResource',
        summary: 'Set the web process port.',
      },
      {
        name: 'healthCheck',
        signature: 'healthCheck(path: string | false, options?: { timeout?: number; retries?: number; startupDelay?: number }): BackendResource',
        summary: 'Set the health check endpoint path and options, or false to disable it.',
      },
      {
        name: 'zeroDowntime',
        signature: 'zeroDowntime(on?: boolean | number): BackendResource',
        summary: 'Enable or disable zero-downtime blue-green deploys; a number turns it on with that alternate port.',
      },
      {
        name: 'blueGreenRetention',
        signature: 'blueGreenRetention(mode: BlueGreenRetention): BackendResource',
        summary: 'Set what happens to the old colour after a blue-green switch.',
      },
      {
        name: 'maxMemory',
        signature: 'maxMemory(limit: string): BackendResource',
        summary: 'Set the memory limit of the main PM2 process.',
      },
      {
        name: 'process',
        signature: 'process(options: { name: string; command: string; instances?: number | \'max\'; maxMemory?: string; env?: Record<string, string>; placement?: Pm2Placement }): BackendResource',
        summary: 'Add an extra PM2 process after the main one, replacing one with the same name.',
      },
      {
        name: 'start',
        signature: 'start(cmd: string): BackendResource',
        summary: 'Set the process start command.',
      },
      {
        name: 'instances',
        signature: 'instances(count: number | \'max\'): BackendResource',
        summary: "Set the number of PM2 instances. 'max' is one per CPU core of each server.",
      },
      {
        name: 'env',
        signature: 'env(record: Record<string, string>): BackendResource',
        summary: 'Merge environment variables for the process.',
      },
      {
        name: 'prebuilt',
        signature: 'prebuilt(paths?: string[]): BackendResource',
        summary: 'Upload locally built runtime paths and skip remote install/build.',
      },
      {
        name: 'watt',
        signature: 'watt(config: WattConfig): BackendResource',
        summary: 'Run the backend web app on the watt runtime.',
      },
      {
        name: 'orange',
        signature: 'orange(config?: Partial<OrangeConfig>): BackendResource',
        summary: 'Run the backend app on the orange runtime.',
      },
    ],
  },
  {
    factory: 'frontend',
    kind: 'app',
    summary: 'Declare a static frontend app served by Caddy.',
    methods: [
      {
        name: 'source',
        signature: 'source(dir: string): FrontendResource',
        summary: 'Set the app source directory.',
      },
      {
        name: 'on',
        signature: 'on(target: ServerResource | FleetResource): FrontendResource',
        summary: 'Place the app on a server or fleet.',
      },
      {
        name: 'replicas',
        signature: 'replicas(count: number): FrontendResource',
        summary: 'Run this many copies on the fleet, picked by rendezvous hashing.',
      },
      {
        name: 'autoscale',
        signature: 'autoscale(options: { min: number; max: number; load: number; replaceAfter?: number }): FrontendResource',
        summary: 'Let shipnode autoscale move the provider fleet between min and max servers to keep the load per core near load percent.',
      },
      {
        name: 'connect',
        signature: 'connect(...targets: Array<AppResource | AccessoryResource>): FrontendResource',
        summary: 'Pass connected backends to the build as <NAME>_URL, and API_URL when there is one.',
      },
      {
        name: 'domain',
        signature: 'domain(domain: string): FrontendResource',
        summary: 'Serve the app on a domain through Caddy.',
      },
      {
        name: 'preDeploy',
        signature: 'preDeploy(fn: HookFn): FrontendResource',
        summary: 'Run a hook before deployment.',
      },
      {
        name: 'postDeploy',
        signature: 'postDeploy(fn: HookFn): FrontendResource',
        summary: 'Run a hook after deployment.',
      },
      {
        name: 'beforeFleet',
        signature: 'beforeFleet(fn: HookFn): FrontendResource',
        summary: 'Run a hook once per roll on the first replica.',
      },
      {
        name: 'afterFleet',
        signature: 'afterFleet(fn: HookFn): FrontendResource',
        summary: 'Run a hook once per roll on the last replica, after its postDeploy.',
      },
      {
        name: 'envFile',
        signature: 'envFile(path: string): FrontendResource',
        summary: 'Set the dotenv file path read on the server.',
      },
      {
        name: 'sharedDirs',
        signature: 'sharedDirs(dirs: string[]): FrontendResource',
        summary: 'Share directories across releases.',
      },
      {
        name: 'sharedFiles',
        signature: 'sharedFiles(files: string[]): FrontendResource',
        summary: 'Share files across releases.',
      },
      {
        name: 'keepReleases',
        signature: 'keepReleases(count: number): FrontendResource',
        summary: 'Set how many releases to keep on the server.',
      },
      {
        name: 'caddy',
        signature: 'caddy(options: { append?: string; http?: boolean }): FrontendResource',
        summary: 'Configure the Caddy site, merging over previous options.',
      },
      {
        name: 'plainHttp',
        signature: 'plainHttp(): FrontendResource',
        summary: 'Serve the domain over plain HTTP; TLS terminates upstream.',
      },
      {
        name: 'buildDir',
        signature: 'buildDir(dir: string): FrontendResource',
        summary: 'Set the static build output directory.',
      },
      {
        name: 'env',
        signature: 'env(record: Record<string, string>): FrontendResource',
        summary: 'Set variables for the local build.',
      },
    ],
  },
  {
    factory: 'worker',
    kind: 'app',
    summary: 'Declare a background worker process.',
    methods: [
      {
        name: 'source',
        signature: 'source(dir: string): WorkerResource',
        summary: 'Set the app source directory.',
      },
      {
        name: 'on',
        signature: 'on(target: ServerResource | FleetResource): WorkerResource',
        summary: 'Place the app on a server or fleet.',
      },
      {
        name: 'replicas',
        signature: 'replicas(count: number): WorkerResource',
        summary: 'Run this many copies on the fleet, picked by rendezvous hashing.',
      },
      {
        name: 'autoscale',
        signature: 'autoscale(options: { min: number; max: number; load: number; replaceAfter?: number }): WorkerResource',
        summary: 'Let shipnode autoscale move the provider fleet between min and max servers to keep the load per core near load percent.',
      },
      {
        name: 'connect',
        signature: 'connect(...targets: Array<AppResource | AccessoryResource>): WorkerResource',
        summary: 'Declare app and accessory dependencies.',
      },
      {
        name: 'domain',
        signature: 'domain(domain: string): WorkerResource',
        summary: 'Serve the app on a domain through Caddy.',
      },
      {
        name: 'preDeploy',
        signature: 'preDeploy(fn: HookFn): WorkerResource',
        summary: 'Run a hook before deployment.',
      },
      {
        name: 'postDeploy',
        signature: 'postDeploy(fn: HookFn): WorkerResource',
        summary: 'Run a hook after deployment.',
      },
      {
        name: 'beforeFleet',
        signature: 'beforeFleet(fn: HookFn): WorkerResource',
        summary: 'Run a hook once per roll on the first replica.',
      },
      {
        name: 'afterFleet',
        signature: 'afterFleet(fn: HookFn): WorkerResource',
        summary: 'Run a hook once per roll on the last replica, after its postDeploy.',
      },
      {
        name: 'envFile',
        signature: 'envFile(path: string): WorkerResource',
        summary: 'Set the dotenv file path read on the server.',
      },
      {
        name: 'sharedDirs',
        signature: 'sharedDirs(dirs: string[]): WorkerResource',
        summary: 'Share directories across releases.',
      },
      {
        name: 'sharedFiles',
        signature: 'sharedFiles(files: string[]): WorkerResource',
        summary: 'Share files across releases.',
      },
      {
        name: 'keepReleases',
        signature: 'keepReleases(count: number): WorkerResource',
        summary: 'Set how many releases to keep on the server.',
      },
      {
        name: 'caddy',
        signature: 'caddy(options: { append?: string; http?: boolean }): WorkerResource',
        summary: 'Configure the Caddy site, merging over previous options.',
      },
      {
        name: 'plainHttp',
        signature: 'plainHttp(): WorkerResource',
        summary: 'Serve the domain over plain HTTP; TLS terminates upstream.',
      },
      {
        name: 'start',
        signature: 'start(cmd: string): WorkerResource',
        summary: 'Set the worker start command.',
      },
      {
        name: 'instances',
        signature: 'instances(count: number | \'max\'): WorkerResource',
        summary: "Set the number of PM2 instances. 'max' is one per CPU core of each server.",
      },
      {
        name: 'maxMemory',
        signature: 'maxMemory(limit: string): WorkerResource',
        summary: 'Set the memory limit of the worker PM2 process.',
      },
      {
        name: 'placement',
        signature: 'placement(where: Pm2Placement): WorkerResource',
        summary: 'Set whether the worker runs on all replicas or only the primary.',
      },
      {
        name: 'env',
        signature: 'env(record: Record<string, string>): WorkerResource',
        summary: 'Merge environment variables for the worker.',
      },
    ],
  },
  {
    factory: 'postgres',
    kind: 'accessory',
    summary: 'Declare a managed PostgreSQL accessory.',
    methods: [
      {
        name: 'on',
        signature: 'on(server: ServerResource): PostgresResource',
        summary: 'Run the accessory on a server.',
      },
      {
        name: 'version',
        signature: 'version(version: string): PostgresResource',
        summary: 'Set the PostgreSQL image version.',
      },
      {
        name: 'password',
        signature: 'password(password: string | undefined): PostgresResource',
        summary: 'Set the PostgreSQL password.',
      },
      {
        name: 'port',
        signature: 'port(port: number): PostgresResource',
        summary: 'Set the port published on the server (default 5432).',
      },
      {
        name: 'backup',
        signature: 'backup(options: BackupConfig): PostgresResource',
        summary: 'Back up the workspace database and shared files to S3.',
      },
      {
        name: 'database',
        signature: 'database(name: string): PostgresResource',
        summary: 'Create a non-superuser role and database with this name for connected apps.',
      },
      {
        name: 'databasePerApp',
        signature: 'databasePerApp(): PostgresResource',
        summary: 'Give each connected app its own role and database named after the app.',
      },
      {
        name: 'tune',
        signature: "tune(mode: 'shared' | 'dedicated' | 'off'): PostgresResource",
        summary: 'Size PostgreSQL settings to the server. Default: dedicated when no app shares the server, shared otherwise.',
      },
      {
        name: 'pool',
        signature: 'pool(enabled: boolean): PostgresResource',
        summary: 'PgBouncer next to the database; connected apps get DATABASE_POOL_URL. On by default, pool(false) leaves it out.',
      },
      {
        name: 'replica',
        signature: 'replica(...servers: ServerResource[]): PostgresResource',
        summary: 'Copies of the database on one or two other servers, kept current by streaming. shipnode db promote makes one the primary; apps follow without a change. With two servers a write is confirmed only once one copy has it.',
      },
    ],
  },
  {
    factory: 'redis',
    kind: 'accessory',
    summary: 'Declare a managed Redis accessory.',
    methods: [
      {
        name: 'on',
        signature: 'on(server: ServerResource): RedisResource',
        summary: 'Run the accessory on a server.',
      },
      {
        name: 'version',
        signature: 'version(version: string): RedisResource',
        summary: 'Set the Redis image version.',
      },
      {
        name: 'password',
        signature: 'password(password: string | undefined): RedisResource',
        summary: 'Set the Redis password; without it one is generated on the server.',
      },
      {
        name: 'port',
        signature: 'port(port: number): RedisResource',
        summary: 'Set the port published on the server (default 6379).',
      },
    ],
  },
  {
    factory: 'accessory',
    kind: 'accessory',
    summary: 'Declare a custom Docker container accessory.',
    methods: [
      {
        name: 'on',
        signature: 'on(server: ServerResource): CustomAccessoryResource',
        summary: 'Run the accessory on a server.',
      },
      {
        name: 'version',
        signature: 'version(version: string): CustomAccessoryResource',
        summary: 'Ignored for custom accessories; set the image with .image() instead.',
      },
      {
        name: 'image',
        signature: 'image(image: string): CustomAccessoryResource',
        summary: 'Set the full Docker image reference.',
      },
      {
        name: 'port',
        signature: 'port(port: number): CustomAccessoryResource',
        summary: 'Publish the container port.',
      },
      {
        name: 'env',
        signature: 'env(record: Record<string, string>): CustomAccessoryResource',
        summary: 'Merge environment variables for the container.',
      },
      {
        name: 'volumes',
        signature: 'volumes(mounts: string[]): CustomAccessoryResource',
        summary: 'Set the Docker volume mounts.',
      },
      {
        name: 'command',
        signature: 'command(cmd: string | string[]): CustomAccessoryResource',
        summary: 'Set the container command.',
      },
      {
        name: 'healthCheck',
        signature: 'healthCheck(cmd: string): CustomAccessoryResource',
        summary: 'Set the container health check command.',
      },
    ],
  },
];
