import type { ResourceKind } from './resources.js';

export type CatalogFactory =
  | 'server'
  | 'fleet'
  | 'backend'
  | 'frontend'
  | 'worker'
  | 'postgres'
  | 'redis';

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
        name: 'port',
        signature: 'port(port: number): BackendResource',
        summary: 'Set the web process port.',
      },
      {
        name: 'healthCheck',
        signature: 'healthCheck(path: string): BackendResource',
        summary: 'Set the health check endpoint path.',
      },
      {
        name: 'zeroDowntime',
        signature: 'zeroDowntime(on?: boolean): BackendResource',
        summary: 'Enable or disable zero-downtime blue-green deploys.',
      },
      {
        name: 'start',
        signature: 'start(cmd: string): BackendResource',
        summary: 'Set the process start command.',
      },
      {
        name: 'instances',
        signature: 'instances(count: number): BackendResource',
        summary: 'Set the number of PM2 instances.',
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
        name: 'start',
        signature: 'start(cmd: string): WorkerResource',
        summary: 'Set the worker start command.',
      },
      {
        name: 'instances',
        signature: 'instances(count: number): WorkerResource',
        summary: 'Set the number of PM2 instances.',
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
        name: 'backup',
        signature: 'backup(options: BackupConfig): PostgresResource',
        summary: 'Back up the workspace database and shared files to S3.',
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
    ],
  },
];
