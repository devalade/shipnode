import { z } from 'zod';
import { isValidIpOrHostname, isValidDomain, isValidPm2Name } from '../domain/validation/ip.js';
import { expandTarget } from '../domain/servers.js';
import { accessoryHostEnv, isLoopbackOnly } from '../domain/networking.js';
import { expandHome } from '../shared/home-path.js';
import type { HookFn } from '../shared/types.js';

export const SshConfigSchema = z.object({
  host: z.string().refine(isValidIpOrHostname, 'Must be a valid IP address or hostname'),
  privateAddress: z.string().refine(isValidIpOrHostname, 'Must be a valid IP address or hostname').optional(),
  user: z.string().min(1, 'SSH user is required'),
  port: z.number().int().min(1).max(65535).default(22),
  identityFile: z.string().transform((path) => expandHome(path)).optional(),
  proxyMode: z.enum(['cloudflare']).optional(),
  proxyCommand: z.string().optional(),
});

/** Where an app runs: a host, or a list of hosts. */
export const ServerTargetSchema = z.union([
  z.string().min(1),
  z.array(z.string().min(1)).min(1),
]);

/**
 * The SSH settings a `.servers()` block can declare once for every host. Each
 * is also accepted on a single host, where it wins — a fleet is usually
 * homogeneous, and the one box on a different port should cost one line rather
 * than turn every other host into an object.
 */
const serverDefaultsShape = {
  user: z.string().min(1).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  identityFile: z.string().transform((path) => expandHome(path)).optional(),
  proxyMode: z.enum(['cloudflare']).optional(),
  proxyCommand: z.string().optional(),
};

/** One `.servers({ hosts: [...] })` entry: a host string, or a per-host override. */
export const ServerHostEntrySchema = z.union([
  z.string().min(1),
  z.object({
    host: z.string().refine(isValidIpOrHostname, 'Must be a valid IP address or hostname'),
    ...serverDefaultsShape,
  }),
]);

/**
 * The `.servers()` input: how to connect, and which boxes. Every key beside
 * `hosts` is a default for each host that does not override it; `hosts` is one
 * entry or a list.
 */
export const ServersInputSchema = z.object({
  ...serverDefaultsShape,
  hosts: z.union([ServerHostEntrySchema, z.array(ServerHostEntrySchema).min(1)]),
});

const SERVERS_INPUT_KEYS = new Set(['hosts', ...Object.keys(serverDefaultsShape)]);

/** Does this `.servers()` argument declare hosts, rather than being a legacy record? */
function isServersInput(input: unknown): input is z.input<typeof ServersInputSchema> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return false;
  const keys = Object.keys(input);

  // A legacy record's keys are server names, so any key that is not one of the
  // settings settles it — without this, `{ hosts: {...}, db: {...} }` parsed as
  // the new form and zod stripped `db`, losing a server silently.
  if (!keys.every((key) => SERVERS_INPUT_KEYS.has(key))) return false;

  const hosts = (input as Record<string, unknown>).hosts;
  if (hosts === undefined) return false;
  return typeof hosts === 'string'
    || Array.isArray(hosts)
    || (typeof hosts === 'object' && hosts !== null && 'host' in hosts);
}

/** Drop absent keys, so spreading an override cannot erase the shared default. */
function defined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/**
 * Collapse the `.servers()` object into the canonical record keyed by host —
 * the host string is the server's identity everywhere else (`on`, `--on`,
 * accessory `on`, status output), and `hosts` order is deployment order.
 * Input is already validated; this only reshapes it.
 */
function normalizeServersInput(
  input: z.infer<typeof ServersInputSchema>,
): Record<string, z.input<typeof SshConfigSchema>> {
  const { hosts, ...shared } = input;
  const defaults = defined(shared);
  const entries = Array.isArray(hosts) ? hosts : [hosts];
  const record: Record<string, z.input<typeof SshConfigSchema>> = {};

  for (const entry of entries) {
    if (typeof entry === 'string') {
      // `user@host` overrides the shared user; `@` cannot appear in a hostname,
      // so the last one separates them.
      const at = entry.lastIndexOf('@');
      const hasUser = at > 0;
      const host = hasUser ? entry.slice(at + 1) : entry;
      const user = hasUser ? entry.slice(0, at) : defaults.user ?? 'root';
      record[host] = { ...defaults, host, user };
      continue;
    }
    const { host, ...overrides } = entry;
    const merged = { ...defaults, ...defined(overrides) };
    record[host] = { ...merged, host, user: merged.user ?? 'root' };
  }

  return record;
}

export const RegistryConfigSchema = z.object({
  server: z.string().min(1, 'Registry server is required'),
  username: z.string().min(1, 'Registry username is required'),
  passwordEnv: z.string().min(1, 'Registry passwordEnv is required'),
});

export const AccessoryConfigSchema = z.preprocess(
  (raw) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
    const obj = { ...(raw as Record<string, unknown>) };
    // Compose-style `volumes` → shipnode `directories` (directories wins if both set).
    if (obj.directories === undefined && obj.volumes !== undefined) {
      obj.directories = obj.volumes;
    }
    delete obj.volumes;
    return obj;
  },
  z.object({
    image: z.string().min(1, 'Accessory image is required'),
    on: z.string().min(1).optional(),
    port: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
    directories: z.array(z.string().min(1)).optional(),
    networks: z.array(z.string().min(1)).optional(),
    command: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
    labels: z.record(z.string().min(1), z.string()).optional(),
    restart: z.enum(['no', 'always', 'unless-stopped', 'on-failure']).optional(),
    resources: z.object({
      memory: z.string().min(1).optional(),
      memoryReservation: z.string().min(1).optional(),
      cpus: z.string().min(1).optional(),
    }).optional(),
    stopTimeout: z.number().int().min(1).optional(),
    env: z.record(z.string(), z.string()).optional(),
    registry: RegistryConfigSchema.optional(),
    healthCheck: z.object({
      command: z.string().min(1, 'Accessory health check command is required'),
    }).optional(),
    init: z.object({
      command: z.string().min(1, 'Accessory init command is required'),
    }).optional(),
    postgresTuning: z.enum(['shared', 'dedicated']).optional(),
    cluster: z.object({
      cluster: z.string().min(1),
      peers: z.array(z.string().min(1)),
      peerAddresses: z.array(z.string().min(1)),
      first: z.boolean(),
      address: z.string().min(1),
      port: z.number().int().positive(),
      synchronous: z.boolean(),
    }).optional(),
  }),
);

export const Pm2AppSchema = z.object({
  name: z.string().refine(isValidPm2Name, 'PM2 app name must be alphanumeric, dash, or underscore (max 64 chars)'),
  command: z.string().min(1).optional(),
  instances: z.union([z.number().int().min(1), z.literal('max')]).optional(),
  maxMemory: z.string().optional(),
  port: z.number().int().min(1).max(65535).optional(),
  env: z.record(z.string(), z.string()).optional(),
  placement: z.enum(['all', 'primary']).optional(),
}).refine(
  // Pinning the web process to one replica would defeat the point of the fleet:
  // the load balancer would send traffic to replicas running nothing.
  (app) => !(app.placement === 'primary' && app.port !== undefined),
  { message: "placement 'primary' is for workers — a pm2 app with a port must run on every replica", path: ['placement'] },
);

export const Pm2ConfigSchema = z.object({
  apps: z.array(Pm2AppSchema).min(1, 'pm2.apps must contain at least one entry'),
}).refine(
  (cfg) => cfg.apps.filter((a) => a.port !== undefined).length <= 1,
  { message: 'at most one pm2.apps entry may declare a port (the web app)' },
).refine(
  (cfg) => new Set(cfg.apps.map((a) => a.name)).size === cfg.apps.length,
  { message: 'pm2.apps entries must have unique names' },
);

export const WattConfigSchema = z.object({
  main: z.string().min(1, 'watt.main is required (the file each worker thread loads)'),
  module: z.string().min(1).optional(),
  maxHeapUsed: z.string().regex(/^\d+[KMG]?$/i, 'maxHeapUsed must look like 512M or 1G').optional(),
});

// A path the user chose is a promise that the route exists, so the probe holds
// it to a 2xx/3xx. A path shipnode picked is only a guess: most apps have no
// `/health` route, and failing their first deploy on a 404 says nothing about
// whether the app is up. Then any answer below 500 means the app is listening.
export const HealthCheckConfigSchema = z.object({
  enabled: z.boolean().default(true),
  path: z.string().optional(),
  timeout: z.number().int().min(1).default(30),
  retries: z.number().int().min(1).default(3),
  startupDelay: z.number().int().min(0).default(3),
  strict: z.boolean().optional(),
}).transform(({ path, strict, ...rest }) => ({
  ...rest,
  path: path ?? '/health',
  strict: strict ?? path !== undefined,
})).default({});

const networkDbFields = {
  on: z.string().min(1).optional(),
  host: z.string().min(1, 'Database host is required'),
  port: z.number().int().min(1).max(65535),
  name: z.string().min(1, 'Database name is required'),
  user: z.string().min(1, 'Database user is required'),
  password: z.string().optional(),
};

export const DatabaseConfigSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('sqlite'),
    on: z.string().min(1).optional(),
    name: z.string().min(1, 'SQLite file path is required'),
  }),
  z.object({ type: z.literal('postgres'), ...networkDbFields }),
  z.object({ type: z.literal('mysql'), ...networkDbFields }),
  z.object({ type: z.literal('mongodb'), ...networkDbFields }),
]).optional();

export const RedisConfigSchema = z.object({
  on: z.string().min(1).optional(),
  host: z.string().default('localhost'),
  port: z.number().int().min(1).max(65535).default(6379),
  password: z.string().optional(),
}).optional();

export const BackupConfigSchema = z.object({
  s3Bucket: z.string().min(1, 'S3 bucket is required'),
  s3Prefix: z.string().optional(),
  s3Endpoint: z.string().optional(),
  schedule: z.enum(['hourly', 'daily', 'weekly']).default('daily'),
  retentionDays: z.number().int().min(1).default(14),
  // 'snapshot' (default) does full pg_dump + tar.gz snapshots each run — cheap
  // to reason about, no client-side state, but full-size every backup.
  // 'restic' uses block-level dedup + encryption via a client-side repository,
  // so daily deltas are typically 1-5% of full size. Works with Cloudflare R2
  // by setting s3Endpoint to https://<account-id>.r2.cloudflarestorage.com.
  strategy: z.enum(['snapshot', 'restic']).default('snapshot'),
  // Restic retention (ignored by snapshot strategy).
  keepDaily: z.number().int().min(1).default(7),
  keepWeekly: z.number().int().min(1).default(4),
  keepMonthly: z.number().int().min(1).default(6),
}).optional();

export const CloudflareConfigSchema = z.object({
  zone: z.string().min(1, 'Cloudflare zone is required'),
  sshHostname: z.string().optional(),
  tunnelName: z.string().optional(),
  lockdownFirewall: z.boolean().default(false),
  accessEmails: z.array(z.string().email()).optional(),
  bootstrapSshHost: z.string().optional(),
}).optional();

// z.custom<HookFn> rather than z.function(): we only need a runtime "is it callable" check;
// z.function() wraps the user's function in a validator-wrapper, breaking reference equality
// and making `hooks.postDeploy === userFn` false after parse. The wrap is deprecated in zod 4
// anyway. We validate callable-ness with a refine.
const HookFnSchema = z
  .custom<HookFn>((fn) => typeof fn === 'function', { message: 'hook must be a function' });

export const HooksConfigSchema = z.object({
  preDeploy: HookFnSchema.optional(),
  postDeploy: HookFnSchema.optional(),
  beforeFleet: HookFnSchema.optional(),
  afterFleet: HookFnSchema.optional(),
}).optional();

// OpenOrange runtime (ADR-0011): a Cloudflare Worker served by `orange serve`
// against a Rivet engine on the same server.
const OrangeConfigSchema = z.object({
  config: z.string().default('wrangler.jsonc'),
  build: z.string().optional(),
  engineImage: z.string().default('rivetdev/engine:3.1.1'),
});

const PrebuiltConfigSchema = z.object({
  paths: z.array(z.string().min(1)).min(1).default(['.output', 'package.json']),
});

function isInsideAppRoot(value: string): boolean {
  const normalized = value.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return false;
  return !normalized.split('/').some((part) => part === '..');
}

// Per-app fields — anything that differs between two apps deployed to the same server.
// Workspace-level fields (ssh, deployTo, nodeVersion, pkgManager, cloudflare, database,
// redis, backup, aliases) live on ShipnodeConfigSchema. See docs/adr/0004-workspace-multi-app.md
// for the rationale of the split.
export const ShipnodeAppSchema = z.object({
  name: z.string().refine(isValidPm2Name, 'app name must be alphanumeric, dash, or underscore (max 64 chars)').default('app'),
  appType: z.enum(['backend', 'frontend']).default('backend'),
  on: ServerTargetSchema.optional(),
  minReplicas: z.number().int().positive().optional(),
  autoscale: z.object({
    min: z.number().int().min(1),
    max: z.number().int().min(1),
    load: z.number().int().min(1).max(100),
    replaceAfter: z.number().int().min(2).optional(),
  }).refine((limits) => limits.max >= limits.min, { message: 'autoscale max must be at least min', path: ['max'] }).optional(),
  appRoot: z.string().optional(),
  prebuilt: PrebuiltConfigSchema.optional(),
  domain: z.string().refine(isValidDomain, 'Must be a valid domain (no protocol)').optional(),
  balancer: z.object({ on: z.string().min(1) }).optional(),
  caddy: z.object({
    append: z.string().optional(),
    http: z.boolean().optional(),
  }).optional(),
  pm2: Pm2ConfigSchema.optional(),
  runtime: z.enum(['pm2', 'watt', 'orange']).optional(),
  watt: WattConfigSchema.optional(),
  orange: OrangeConfigSchema.optional(),
  healthCheck: HealthCheckConfigSchema,
  envFile: z.string().default('.env'),
  keepReleases: z.number().int().min(1).default(5),
  zeroDowntime: z.boolean().optional(),
  blueGreenRetention: z.enum(['warm', 'rollback', 'none']).default('warm'),
  altPort: z.number().int().positive().optional(),
  sharedDirs: z.array(z.string()).optional(),
  sharedFiles: z.array(z.string()).optional(),
  buildDir: z.string().optional(),
  buildEnv: z.record(z.string(), z.string()).optional(),
  hooks: HooksConfigSchema,
  dependsOn: z.array(z.string().min(1)).optional(),
}).refine(
  (cfg) => !(cfg.appType === 'frontend' && cfg.pm2),
  { message: 'frontend apps cannot declare pm2 (frontends are static files served by Caddy)', path: ['pm2'] },
).refine(
  (cfg) => !cfg.prebuilt || cfg.appType === 'backend',
  { message: 'prebuilt applies to backend apps only', path: ['prebuilt'] },
).refine(
  (cfg) => !cfg.prebuilt || cfg.prebuilt.paths.every(isInsideAppRoot),
  { message: 'prebuilt paths must be relative and stay inside the app root', path: ['prebuilt', 'paths'] },
).refine(
  (cfg) => {
    if (!cfg.domain || cfg.appType !== 'backend') return true;
    const hasWebApp = cfg.pm2?.apps.some((a) => a.port !== undefined);
    return hasWebApp ?? false;
  },
  { message: 'domain requires a web app: one pm2.apps entry must declare a port', path: ['domain'] },
).refine(
  (cfg) => {
    if (!cfg.zeroDowntime) return true;
    return cfg.appType === 'backend' &&
      cfg.domain !== undefined &&
      (cfg.pm2?.apps.some((a) => a.port !== undefined) ?? false);
  },
  { message: 'zeroDowntime requires a backend web app behind Caddy: set a domain and one pm2 port', path: ['zeroDowntime'] },
).refine(
  (cfg) => {
    if (!cfg.zeroDowntime || cfg.altPort === undefined) return true;
    const webPort = cfg.pm2?.apps.find((a) => a.port !== undefined)?.port;
    return webPort === undefined || cfg.altPort !== webPort;
  },
  { message: 'altPort must differ from the web app port (blue and green need distinct ports)', path: ['altPort'] },
).superRefine((cfg, ctx) => {
  // Several web instances take consecutive ports from the web port up, and the
  // idle colour takes as many from altPort up (ADR-0021).
  const web = cfg.pm2?.apps.find((a) => a.port !== undefined);
  // 'max' is not known until deploy; leave room for the most it can become.
  const instances = web?.instances === 'max' ? 64 : web?.instances ?? 1;
  if (
    cfg.appType !== 'backend' || cfg.runtime === 'watt' || cfg.runtime === 'orange' ||
    web?.port === undefined || instances <= 1
  ) {
    return;
  }
  if (web.port + instances - 1 > 65_535) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'not enough ports above the web port for its instances',
      path: ['pm2'],
    });
  }
  if (cfg.zeroDowntime && cfg.altPort !== undefined && cfg.altPort !== web.port &&
    Math.abs(cfg.altPort - web.port) < instances) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `altPort must leave room for ${instances} instances: blue and green each use ${web.instances === 'max' ? 'up to ' : ''}${instances} consecutive ports`,
      path: ['altPort'],
    });
  }
}).refine(
  (cfg) => cfg.runtime !== 'watt' || cfg.watt !== undefined,
  { message: "runtime 'watt' requires a watt config: set watt.main (the entry file each worker thread loads)", path: ['watt'] },
).refine(
  (cfg) => cfg.runtime === 'watt' || cfg.watt === undefined,
  { message: "watt settings require runtime 'watt'", path: ['runtime'] },
).refine(
  (cfg) => cfg.runtime !== 'watt' || (cfg.pm2?.apps.some((a) => a.port !== undefined) ?? false),
  { message: "runtime 'watt' requires a web app: one process must declare a port", path: ['runtime'] },
).refine(
  (cfg) => cfg.runtime !== 'watt' || cfg.appType === 'backend',
  { message: "runtime 'watt' is for backend apps", path: ['runtime'] },
).refine(
  (cfg) => cfg.runtime === 'orange' || cfg.orange === undefined,
  { message: "orange settings require runtime 'orange'", path: ['runtime'] },
).refine(
  (cfg) => cfg.runtime !== 'orange' || (cfg.appType === 'backend' && (cfg.pm2?.apps.some((a) => a.port !== undefined) ?? false)),
  { message: "runtime 'orange' requires a backend web app: one process must declare a port", path: ['runtime'] },
);

// A z.preprocess wrapper synthesizes `apps[0]` from the legacy top-level fields when
// the input doesn't carry `apps`. This lets every 2.x config (including the existing
// schema.test.ts cases that call ShipnodeConfigSchema.safeParse directly) parse without
// modification.
const ShipnodeConfigBaseSchema = z.object({
  // workspace-level
  ssh: SshConfigSchema.optional(),
  servers: z.preprocess(
    // The `.servers({ user, hosts })` object collapses to the canonical record
    // keyed by host; the legacy record form (keyed however the user named them)
    // passes through untouched.
    //
    // `hosts` alone does not separate them — a legacy record may name a server
    // anything, `hosts` included — so every key has to be a known setting and
    // `hosts` has to look like host declarations. That leaves one irreducible
    // collision: a legacy record whose *only* server is named `hosts` reads as
    // the new form, since `{ hosts: { host, user } }` is valid in both.
    (input: unknown) =>
      isServersInput(input) ? normalizeServersInput(ServersInputSchema.parse(input)) : input,
    z.record(z.string().min(1), SshConfigSchema).optional(),
  ),
  remotePath: z.string().min(1, 'Remote path is required').default('/var/www/app'),
  nodeVersion: z.string().default('lts'),
  environment: z.string().min(1, 'environment must be a non-empty string').optional(),
  project: z.string().optional(),
  pkgManager: z.enum(['npm', 'yarn', 'pnpm', 'bun']).optional(),
  installCommand: z.string().min(1).optional(),
  database: DatabaseConfigSchema,
  redis: RedisConfigSchema,
  backup: BackupConfigSchema,
  cloudflare: CloudflareConfigSchema,
  aliases: z.record(z.string(), z.string()).optional(),
  registry: RegistryConfigSchema.optional(),
  accessories: z.record(z.string().min(1), AccessoryConfigSchema).optional(),

  // canonical app list (always populated by assembleConfig; .min(1) enforced)
  apps: z.array(ShipnodeAppSchema).min(1, 'workspace must contain at least one app'),
}).superRefine((cfg, ctx) => {
  const servers = cfg.servers ?? (cfg.ssh ? { default: cfg.ssh } : undefined);
  if (!servers) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Either ssh or servers must be configured',
      path: ['ssh'],
    });
    return;
  }

  const serverNames = new Set(Object.keys(servers));
  if (serverNames.size === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'At least one server target must be configured',
      path: ['servers'],
    });
    return;
  }

  const source = { servers };

  /** Expand a target, reporting anything that names no known host. */
  const validateTarget = (
    target: string | string[] | undefined,
    path: (string | number)[],
  ): string[] => {
    if (target === undefined) {
      if (!serverNames.has('default') && serverNames.size !== 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Server target is required when the workspace has more than one server. '
            + `Known targets: ${[...serverNames].join(', ')}`,
          path,
        });
      }
      return expandTarget(source, undefined);
    }

    for (const entry of Array.isArray(target) ? target : [target]) {
      if (serverNames.has(entry)) continue;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Unknown server target '${entry}'`,
        path,
      });
    }

    return expandTarget(source, target);
  };

  /** Things that cannot be replicated: an accessory, a database, a Redis. */
  const validateSingleTarget = (
    target: string | undefined,
    path: (string | number)[],
    subject: string,
  ): void => {
    const resolved = validateTarget(target, path);
    if (resolved.length > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          `${subject} must run on exactly one server, but '${target}' resolves to ` +
          `${resolved.join(', ')}. shipnode does not replicate managed services.`,
        path,
      });
    }
  };

  cfg.apps.forEach((app, index) => {
    validateTarget(app.on, ['apps', index, 'on']);
  });

  cfg.apps.forEach((app, index) => {
    if (app.minReplicas === undefined) return;
    const path = ['apps', index, 'minReplicas'];
    const count = expandTarget(source, app.on).length;
    if (count < 2) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'minReplicas needs a fleet: put the app on two or more servers',
        path,
      });
      return;
    }
    if (app.minReplicas >= count) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          `minReplicas must be lower than the number of replicas (${count}): ` +
          'a roll takes one replica at a time',
        path,
      });
    }
  });

  cfg.apps.forEach((app, index) => {
    if (!app.balancer) return;
    const path = ['apps', index, 'balancer'];
    if (!serverNames.has(app.balancer.on)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'balancer server is not a known server',
        path,
      });
    }
    if (expandTarget(source, app.on).length < 2) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'a balancer needs a fleet: put the app on two or more servers',
        path,
      });
    }
    if (!app.domain) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'a balanced app needs a domain',
        path,
      });
    }
  });

  Object.entries(cfg.accessories ?? {}).forEach(([name, accessory]) => {
    validateSingleTarget(accessory.on, ['accessories', name, 'on'], `Accessory '${name}'`);
  });
  if (cfg.database) validateSingleTarget(cfg.database.on, ['database', 'on'], 'database');
  if (cfg.redis) validateSingleTarget(cfg.redis.on, ['redis', 'on'], 'redis');
  const accessoryNames = new Set(Object.keys(cfg.accessories ?? {}));
  cfg.apps.forEach((app, index) => {
    const appServers = expandTarget(source, app.on);

    for (const name of app.dependsOn ?? []) {
      if (!accessoryNames.has(name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Unknown accessory dependency '${name}'`,
          path: ['apps', index, 'dependsOn'],
        });
        continue;
      }

      const accessory = cfg.accessories![name]!;
      const [host] = expandTarget(source, accessory.on);
      // Only a dependency the app cannot reach over loopback needs an address,
      // and only then does the bind matter.
      if (host === undefined || appServers.every((server) => server === host)) continue;

      const strangers = appServers.filter((server) => server !== host);

      // Only a dependency the app cannot reach over loopback needs an address,
      // and only then does the bind matter.
      if (isLoopbackOnly(accessory)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            `Accessory '${name}' publishes only on loopback, so ${app.name} on ` +
            `${strangers.join(', ')} can never reach it across the network. ` +
            `Bind it to a reachable address on ${host} instead of 127.0.0.1.`,
          path: ['accessories', name, 'port'],
        });
      }
    }
  });
}).transform((cfg) => {
  const servers = cfg.servers ?? (cfg.ssh === undefined ? undefined : { [cfg.ssh.host]: cfg.ssh });
  if (servers === undefined) throw new Error('Either ssh or servers must be configured');

  const firstServer = Object.values(servers)[0];
  if (firstServer === undefined) throw new Error('At least one server target must be configured');

  const ssh = cfg.ssh ?? servers.default ?? firstServer;

  const source = { servers };

  const apps = cfg.apps.map((app) => {
    const replicas = expandTarget(source, app.on);

    // Where this app's accessories actually live. Injected here rather than at
    // deploy time because scoping the config to one app or one server drops the
    // servers the dependencies are on — by then the address is unknowable.
    const hostEnv = accessoryHostEnv(app.dependsOn, replicas, (name) => {
      const accessory = cfg.accessories?.[name];
      if (!accessory) return undefined;
      const [server] = expandTarget(source, accessory.on);
      if (server === undefined) return undefined;
      // In the host-keyed record the key *is* the address; a legacy record
      // carries the address in the value's `host` field. A private address,
      // when declared, is the address apps use across servers.
      const ssh = servers[server];
      return { server, address: ssh?.privateAddress ?? ssh?.host ?? server };
    });

    const withEnv = Object.keys(hostEnv).length === 0 || !app.pm2
      ? app
      : {
          ...app,
          // Declared env wins: an explicit override is the escape hatch for a
          // topology shipnode cannot see, such as a managed database.
          pm2: { ...app.pm2, apps: app.pm2.apps.map((p) => ({ ...p, env: { ...hostEnv, ...p.env } })) },
        };

    // Blue-green is what makes a roll safe: a replica keeps serving the old
    // colour until the new one passes health, and only then does traffic move —
    // so nothing is restarted in place while it is serving. On a fleet that is
    // not optional; the alternative is restarting the app under the load
    // balancer. A single-server app keeps the opt-in (it needs a domain, since
    // its Caddy site is the domain's).
    const hasWebPort = withEnv.pm2?.apps.some((a) => a.port !== undefined) ?? false;
    const zeroDowntime = withEnv.zeroDowntime ?? (
      withEnv.appType === 'backend' &&
      hasWebPort &&
      (withEnv.domain !== undefined || replicas.length > 1)
    );

    return { ...withEnv, zeroDowntime };
  });

  return { ...cfg, ssh, servers, apps };
});

export const ShipnodeConfigSchema = z.preprocess(
  (input: unknown) => {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return input;
    const obj = input as Record<string, unknown>;
    if (obj.apps !== undefined) return obj;

    // Synthesize apps[0] from legacy top-level fields. The name defaults to the first
    // pm2.apps[].name if there is one (so .pm2('biormin') → app.name === 'biormin').
    const pm2 = obj.pm2 as { apps?: Array<{ name?: string }> } | undefined;
    const pm2Name = pm2?.apps?.[0]?.name;
    return {
      ...obj,
      apps: [{
        name: pm2Name ?? 'app',
        appType: obj.app,
        on: obj.on,
        appRoot: obj.appRoot,
        prebuilt: obj.prebuilt,
        domain: obj.domain,
        caddy: obj.caddy,
        pm2: obj.pm2,
        runtime: obj.runtime,
        watt: obj.watt,
        orange: obj.orange,
        healthCheck: obj.healthCheck,
        envFile: obj.envFile,
        keepReleases: obj.keepReleases,
        zeroDowntime: obj.zeroDowntime,
        blueGreenRetention: obj.blueGreenRetention,
        altPort: obj.altPort,
        sharedDirs: obj.sharedDirs,
        sharedFiles: obj.sharedFiles,
        buildDir: obj.buildDir,
        hooks: obj.hooks,
        dependsOn: obj.dependsOn,
      }],
    };
  },
  ShipnodeConfigBaseSchema,
);

export type ShipnodeConfigSchema = z.infer<typeof ShipnodeConfigSchema>;
