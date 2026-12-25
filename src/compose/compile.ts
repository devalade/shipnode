import { primaryHostName, replicaAccessoryName } from '../domain/postgres/replication.js';
import { poolerAccessory, poolerName, poolerNetwork, poolerPort, type PoolerUser } from './pgbouncer.js';
import { instancePorts, reservedInstances } from '../domain/pm2/instances.js';
import { isIP } from 'node:net';
import { Cause, Effect, Exit } from 'effect';
import { ZodError, type ZodIssue } from 'zod';
import { assembleConfig, type AppInput, type AssembleInput } from '../config/assembly.js';
import { ConfigError } from '../shared/errors.js';
import { UNRESOLVED_SECRET, type SecretsMode } from '../shared/secrets.js';
import type {
  AccessoryConfig,
  BackupConfig,
  CloudflareConfig,
  HooksConfig,
  NetworkDatabaseConfig,
  OrangeConfig,
  Pm2App,
  PkgManager,
  RegistryConfig,
  ShipnodeConfig,
  SshConfig,
} from '../shared/types.js';
import { LOCAL_ACCESSORY_HOST } from '../domain/networking.js';
import { hostForUrl, isIPv6, isValidPort } from '../domain/validation/ip.js';
import type { ProviderServer } from '../config/provider-state.js';
import { CompositionInvalid, describeCompositionIssues, type CompositionIssue } from './errors.js';
import { analyzeGraph, type ResourceInput } from './graph.js';
import { pickReplicas } from './placement.js';
import {
  isValidPgName,
  pgNameFor,
  postgresInitCommand,
  rolePassword,
} from './postgres-init.js';
import {
  isResource,
  ServerResource,
  type AccessoryResource,
  type AppResource,
  type AutoscaleOptions,
  type FleetResource,
  type PostgresAccessoryDefinition,
  type RedisAccessoryDefinition,
} from './resources.js';

/** The servers of each fleet by fleet id: `.add()` members, then provider servers. */
type FleetMembers = ReadonlyMap<string, ReadonlyArray<ServerResource>>;

function membersOf(fleet: FleetResource, fleets: FleetMembers): ReadonlyArray<ServerResource> {
  return fleets.get(fleet.id) ?? fleet.definition.servers;
}

function scaleHint(fleet: FleetResource): string {
  return `run: shipnode scale ${fleet.name}`;
}

export const COMPOSITION_BRAND: unique symbol = Symbol.for('shipnode.composition');

export interface CompositionOptions {
  readonly remotePath?: string;
  readonly nodeVersion?: string;
  readonly installCommand?: string;
  readonly registry?: RegistryConfig;
  readonly environment?: string;
  readonly pkgManager?: PkgManager;
  readonly cloudflare?: CloudflareConfig;
  /** Short names for `shipnode run`, e.g. `{ migrate: 'pnpm prisma migrate deploy' }`. */
  readonly aliases?: Readonly<Record<string, string>>;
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

/** `appServerNames`, keeping a fleet as an array and reporting why it has none. */
function resolveAppOn(
  app: AppResource,
  servers: ReadonlyArray<ServerResource>,
  fleets: FleetMembers,
  issues: CompositionIssue[],
): string | string[] | undefined {
  const target = app.definition.on;
  const isFleet = isResource(target) && target.kind === 'fleet';
  const names = appServerNames(app, servers, fleets);
  if (names === undefined) {
    if (target === undefined) {
      issues.push({
        resource: app.id,
        message: 'does not say where it runs',
        hint: 'call .on(server) or .on(fleet)',
      });
    } else if (isFleet && target.definition.provider === undefined) {
      issues.push({ resource: target.id, message: 'has no servers', hint: 'call .add(server(...))' });
    }
    return undefined;
  }
  return isFleet ? names : names[0];
}

function resolveBalancer(
  app: AppResource,
  issues: CompositionIssue[],
  reportedFleets: Set<string>,
  placed: ReadonlyArray<string> | undefined,
  fleets: FleetMembers,
): string | undefined {
  const target = app.definition.on;
  if (!isResource(target) || target.kind !== 'fleet') {
    return undefined;
  }
  const balancer = target.definition.balancer;
  if (balancer === undefined) {
    return undefined;
  }
  const members = membersOf(target, fleets);
  if (members.length < 2 && target.definition.provider === undefined) {
    if (!reportedFleets.has(target.id)) {
      reportedFleets.add(target.id);
      issues.push({
        resource: target.id,
        message: 'needs two or more servers to balance',
        hint: 'call .add(server(...)) or remove .balancer()',
      });
    }
  }
  // `replicas === 1` is checked on its own: a provider fleet with no servers yet places nothing.
  if (app.definition.replicas !== undefined && ((placed?.length ?? 0) === 1 || app.definition.replicas === 1)) {
    issues.push({
      resource: app.id,
      message: 'a balanced app needs two or more replicas',
      hint: 'raise .replicas() or remove .balancer()',
    });
  }
  // Checked against the limit, not the servers there are now: with min 1 the
  // config compiled at two servers and stopped compiling the moment autoscale
  // shrank the fleet to one, which left every later command failing.
  const autoscale = app.definition.autoscale;
  if (autoscale !== undefined && autoscale.min === 1) {
    issues.push({
      resource: app.id,
      message: `a balanced app needs two or more servers, but autoscale min is ${autoscale.min}`,
      hint: 'raise min to 2 or remove .balancer()',
    });
  }
  if (app.definition.domain === undefined) {
    issues.push({
      resource: app.id,
      message: 'needs a domain to be load balanced',
      hint: 'call .domain("app.example.com")',
    });
  }
  if (balancer === true) {
    const first = members[0];
    return first === undefined ? undefined : first.name;
  }
  return balancer.name;
}

/** `accessoryServerName`, reporting an accessory that cannot be placed. */
function resolveAccessoryOn(
  accessory: AccessoryResource,
  servers: ReadonlyArray<ServerResource>,
  issues: CompositionIssue[],
): string | undefined {
  const name = accessoryServerName(accessory, servers);
  if (name === undefined && accessory.definition.on === undefined) {
    issues.push({
      resource: accessory.id,
      message: 'does not say where it runs',
      hint: 'call .on(server)',
    });
  }
  return name;
}

function envPrefix(name: string): string {
  return name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

function appServerNames(
  app: AppResource,
  servers: ReadonlyArray<ServerResource>,
  fleets: FleetMembers,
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
  const members = membersOf(target, fleets);
  if (members.length === 0) {
    return undefined;
  }
  const names = members.map((member) => member.name);
  const replicas = app.definition.replicas;
  if (replicas === undefined) {
    return names;
  }
  if (!Number.isInteger(replicas) || replicas < 1 || replicas > names.length) {
    return names;
  }
  return pickReplicas(app.name, names, replicas);
}

function validateReplicas(
  app: AppResource,
  fleets: FleetMembers,
  issues: CompositionIssue[],
): void {
  const replicas = app.definition.replicas;
  const on = app.definition.on;
  const autoscale = app.definition.autoscale;
  if (autoscale !== undefined) {
    validateAutoscale(app, autoscale, fleets, issues);
    return;
  }
  if (replicas === undefined) {
    if (isResource(on) && on.kind === 'fleet' && on.definition.provider !== undefined) {
      issues.push({
        resource: app.id,
        message: `runs on fleet:${on.name}, whose servers a provider creates, and must say how many replicas it wants`,
        hint: 'call .replicas(n)',
      });
    }
    return;
  }
  const target = on;
  if (!isResource(target) || target.kind !== 'fleet') {
    issues.push({
      resource: app.id,
      message: 'replicas() needs a fleet',
      hint: 'call .on(fleet(...))',
    });
    return;
  }
  if (!Number.isInteger(replicas) || replicas < 1) {
    issues.push({
      resource: app.id,
      message: 'replicas must be a whole number, 1 or more',
      hint: 'call .replicas(n) with a whole number',
    });
    return;
  }
  const size = membersOf(target, fleets).length;
  const provided = target.definition.provider !== undefined;
  if (provided && size === 0) {
    issues.push({
      resource: app.id,
      message: `runs on fleet:${target.name} which has no servers yet`,
      hint: scaleHint(target),
    });
    return;
  }
  if (replicas > size) {
    issues.push({
      resource: app.id,
      message: `asks for ${replicas} replicas but the fleet has ${size} servers`,
      hint: provided ? scaleHint(target) : 'add servers to the fleet or lower .replicas()',
    });
  }
}

function isWhole(value: number): boolean {
  return Number.isInteger(value);
}

/** The rules for `.autoscale()`: it needs a fleet with a provider, sane limits, and room above minReplicas. */
function validateAutoscale(
  app: AppResource,
  autoscale: AutoscaleOptions,
  fleets: FleetMembers,
  issues: CompositionIssue[],
): void {
  const { min, max, load } = autoscale;
  const target = app.definition.on;
  if (app.definition.replicas !== undefined) {
    issues.push({
      resource: app.id,
      message: 'has both replicas() and autoscale()',
      hint: 'keep one: a fixed count or limits',
    });
  }
  if (!isResource(target) || target.kind !== 'fleet' || target.definition.provider === undefined) {
    issues.push({
      resource: app.id,
      message: 'autoscale() needs a fleet with a provider',
      hint: 'call .on(fleet(...).provider(hetzner({...})))',
    });
    return;
  }
  if (!isWhole(min) || !isWhole(max) || !isWhole(load) || min < 1 || max < min || load < 1 || load > 100) {
    issues.push({
      resource: app.id,
      message: 'autoscale needs whole numbers with 1 <= min <= max and 1 <= load <= 100',
      hint: 'call .autoscale({ min: 2, max: 6, load: 70 })',
    });
    return;
  }
  const { replaceAfter } = autoscale;
  if (replaceAfter !== undefined && (!isWhole(replaceAfter) || replaceAfter < 2)) {
    issues.push({
      resource: app.id,
      message: 'autoscale replaceAfter needs a whole number of 2 or more',
      hint: 'call .autoscale({ min: 2, max: 6, load: 70, replaceAfter: 3 })',
    });
  }
  const fleetMin = target.definition.minReplicas;
  if (fleetMin !== undefined && min <= fleetMin) {
    issues.push({
      resource: app.id,
      message: `autoscale min (${min}) must be above the fleet's minReplicas (${fleetMin})`,
      hint: 'a roll takes one replica at a time',
    });
  }
  const size = membersOf(target, fleets).length;
  if (size === 0) {
    issues.push({
      resource: app.id,
      message: `runs on fleet:${target.name} which has no servers yet`,
      hint: scaleHint(target),
    });
    return;
  }
  if (size < min) {
    issues.push({
      resource: app.id,
      message: `has ${size} server(s) but autoscale min is ${min}`,
      hint: scaleHint(target),
    });
  }
}

function resolveMinReplicas(
  app: AppResource,
  replicaCount: number,
  issues: CompositionIssue[],
): number | undefined {
  const target = app.definition.on;
  if (!isResource(target) || target.kind !== 'fleet') {
    return undefined;
  }
  const minReplicas = target.definition.minReplicas;
  if (minReplicas === undefined) {
    return undefined;
  }
  if (!Number.isInteger(minReplicas) || minReplicas < 1) {
    issues.push({
      resource: app.id,
      message: 'minReplicas must be a whole number, 1 or more',
      hint: 'call .minReplicas(n) with a whole number',
    });
    return undefined;
  }
  if (minReplicas >= replicaCount) {
    issues.push({
      resource: app.id,
      message: `minReplicas(${minReplicas}) must be lower than its ${replicaCount} replicas`,
      hint: 'a roll takes one replica at a time: lower minReplicas or add replicas',
    });
    return undefined;
  }
  return minReplicas;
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

function isSshAddress(name: string): boolean {
  return isIPv6(name) || isIP(name) === 4 || name.includes('.');
}

/** The SSH host a server resolves to, falling back to an address-looking name. */
function effectiveSshHost(server: ServerResource | undefined): string | undefined {
  if (server === undefined) {
    return undefined;
  }
  const ssh = server.definition.ssh;
  if (ssh.host !== undefined && ssh.host.length > 0) {
    return ssh.host;
  }
  return isSshAddress(server.name) ? server.name : undefined;
}

function effectiveAddress(server: ServerResource | undefined): string | undefined {
  if (server === undefined) {
    return undefined;
  }
  const ssh = server.definition.ssh;
  if (ssh.privateAddress !== undefined) {
    return ssh.privateAddress;
  }
  return effectiveSshHost(server);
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
  const host = server?.definition.ssh.privateAddress ?? effectiveSshHost(server);
  if (host === undefined || host.length === 0) {
    return undefined;
  }
  return host;
}

/**
 * A frontend is built on this machine and runs in the browser, so it only gets
 * public addresses: `<NAME>_URL` for each backend it connects to, and `API_URL`
 * when there is exactly one.
 */
function frontendBuildEnv(app: AppResource, issues: CompositionIssue[]): Record<string, string> {
  const base: Record<string, string> = {};
  const urls: string[] = [];
  for (const target of app.definition.connect) {
    if (!isResource(target)) {
      continue;
    }
    if (target.kind === 'accessory') {
      issues.push({
        resource: app.id,
        message: `cannot connect to ${target.id}: a browser cannot reach a database`,
        hint: 'connect a backend to it instead',
      });
      continue;
    }
    if (target.definition.appKind !== 'backend') {
      continue;
    }
    // Without a domain the browser has no address for it; the edge still
    // orders the deploy.
    if (target.definition.domain === undefined) {
      continue;
    }
    const value = `https://${target.definition.domain}`;
    base[`${envPrefix(target.name)}_URL`] = value;
    urls.push(value);
  }
  const only = urls.length === 1 ? urls[0] : undefined;
  if (only !== undefined) {
    base.API_URL = only;
  }
  const injected: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    injected[key] = value;
    injected[`VITE_${key}`] = value;
    injected[`NEXT_PUBLIC_${key}`] = value;
    injected[`PUBLIC_${key}`] = value;
  }
  return injected;
}

interface ResolvedPostgresAccessory {
  readonly password: string;
  readonly unresolved: boolean;
  readonly database: string | undefined;
  readonly databasePerApp: boolean;
}

function generatedDefaultDatabase(accessoryName: string): string {
  const candidate = pgNameFor(accessoryName);
  return isValidPgName(candidate) ? candidate : 'app';
}

function resolvePostgresAccessory(
  name: string,
  def: PostgresAccessoryDefinition,
  passwords: Readonly<Record<string, string>> | undefined,
): ResolvedPostgresAccessory {
  if (def.passwordDeclared === true) {
    return {
      password: def.password ?? '',
      unresolved: false,
      database: def.database,
      databasePerApp: def.databasePerApp === true,
    };
  }
  const supplied = passwords?.[name];
  const password = supplied !== undefined && supplied.length > 0 ? supplied : UNRESOLVED_SECRET;
  const unresolved = password === UNRESOLVED_SECRET;
  const perApp = def.databasePerApp === true;
  return {
    password,
    unresolved,
    database: def.database ?? (perApp ? undefined : generatedDefaultDatabase(name)),
    databasePerApp: perApp,
  };
}

function resolveRedisPassword(
  name: string,
  def: RedisAccessoryDefinition,
  passwords: Readonly<Record<string, string>> | undefined,
): string {
  if (def.passwordDeclared === true) {
    return def.password ?? '';
  }
  const supplied = passwords?.[name];
  return supplied !== undefined && supplied.length > 0 ? supplied : UNRESOLVED_SECRET;
}

function postgresRolePassword(password: string, role: string, unresolved: boolean): string {
  return unresolved ? password : rolePassword(password, role);
}

function connectEnv(
  app: AppResource,
  servers: ReadonlyArray<ServerResource>,
  fleets: FleetMembers,
  serversByName: ReadonlyMap<string, ServerResource>,
  issues: CompositionIssue[],
  ports: ReadonlyMap<string, number>,
  passwords: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const injected: Record<string, string> = {};
  if (app.definition.appKind === 'frontend') {
    return frontendBuildEnv(app, issues);
  }
  const appServers = appServerNames(app, servers, fleets);
  const postgresUrls: string[] = [];
  const postgresPoolUrls: string[] = [];
  const redisUrls: string[] = [];

  for (const target of app.definition.connect) {
    if (!isResource(target)) {
      continue;
    }
    if (target.kind === 'accessory') {
      const accessoryServer = accessoryServerName(target, servers);
      // A database with a replica is reached by a name that follows the primary.
      const host = target.definition.service === 'postgres' && (target.definition.replicas?.length ?? 0) > 0
        ? primaryHostName(target.name)
        : connectHost(
            accessoryServer === undefined ? undefined : [accessoryServer],
            appServers,
            serversByName,
          );
      if (host === undefined) {
        continue;
      }
      if (target.definition.service === 'postgres') {
        const resolved = resolvePostgresAccessory(target.name, target.definition, passwords);
        const hostPort = target.definition.port ?? 5432;
        let value: string;
        if (resolved.database !== undefined) {
          const name = resolved.database;
          value = `postgres://${name}:${postgresRolePassword(resolved.password, name, resolved.unresolved)}@${hostForUrl(host)}:${hostPort}/${name}`;
        } else if (resolved.databasePerApp) {
          const role = pgNameFor(app.name);
          value = `postgres://${role}:${postgresRolePassword(resolved.password, role, resolved.unresolved)}@${hostForUrl(host)}:${hostPort}/${role}`;
        } else {
          value = `postgres://postgres:${encodeURIComponent(resolved.password)}@${hostForUrl(host)}:${hostPort}/postgres`;
        }
        injected[`${envPrefix(target.name)}_URL`] = value;
        postgresUrls.push(value);
        if (target.definition.pool !== false) {
          // Same address and password; only the port differs (ADR-0035).
          const pooled = value.replace(`:${hostPort}/`, `:${poolerPort(hostPort)}/`);
          injected[`${envPrefix(target.name)}_POOL_URL`] = pooled;
          postgresPoolUrls.push(pooled);
        }
      } else if (target.definition.service === 'redis') {
        const password = resolveRedisPassword(target.name, target.definition, passwords);
        const value = `redis://:${encodeURIComponent(password)}@${hostForUrl(host)}:${target.definition.port ?? 6379}`;
        injected[`${envPrefix(target.name)}_URL`] = value;
        redisUrls.push(value);
      } else if (target.definition.service === 'custom' && target.definition.port !== undefined) {
        injected[`${envPrefix(target.name)}_HOST`] = host;
        injected[`${envPrefix(target.name)}_PORT`] = String(target.definition.port);
      }
      continue;
    }
    if (target.kind !== 'app' || target.definition.appKind !== 'backend') {
      continue;
    }
    let value: string | undefined;
    const port = ports.get(target.id);
    if (target.definition.domain !== undefined) {
      value = `https://${target.definition.domain}`;
    } else if (port !== undefined) {
      const host = connectHost(appServerNames(target, servers, fleets), appServers, serversByName);
      if (host !== undefined) {
        value = `http://${hostForUrl(host)}:${port}`;
      }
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
    const [pooled] = postgresPoolUrls;
    if (pooled !== undefined) {
      injected.DATABASE_POOL_URL = pooled;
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

const AUTO_PORT_BASE = 4000;
const AUTO_PORT_RANGE = 1000;

/** A stable starting point per name, so adding an app never moves another. */
/**
 * The ports a backend occupies on a server: one, or one per web instance
 * counting up from its port. Under watt and orange `instances` does not mean
 * separate ports. See ADR-0021.
 */
function instancePortRange(app: AppResource, basePort: number): number[] {
  const definition = app.definition;
  if (definition.appKind !== 'backend' || definition.runtime === 'watt' || definition.runtime === 'orange') {
    return [basePort];
  }
  return instancePorts(basePort, reservedInstances(definition.instances));
}

function preferredPort(name: string): number {
  let hash = 0;
  for (const char of name) {
    hash = (hash * 31 + (char.codePointAt(0) ?? 0)) % AUTO_PORT_RANGE;
  }
  return AUTO_PORT_BASE + hash;
}

/**
 * Give every backend a port and every app a domain no other app uses.
 *
 * Declared ports are checked first, per server. A backend without `.port()`
 * gets one derived from its name, moved up until it is free on all of its
 * servers. Two apps on one domain would write conflicting Caddy sites.
 */
function allocatePorts(
  apps: ReadonlyArray<AppResource>,
  servers: ReadonlyArray<ServerResource>,
  fleets: FleetMembers,
  issues: CompositionIssue[],
): Map<string, number> {
  const ports = new Map<string, number>();
  const taken = new Map<string, AppResource>();
  const domains = new Map<string, AppResource>();
  const placed = apps.map((app) => ({ app, on: appServerNames(app, servers, fleets) ?? [] }));

  for (const { app } of placed) {
    const domain = app.definition.domain;
    if (domain === undefined) {
      continue;
    }
    const owner = domains.get(domain);
    if (owner !== undefined && owner.id !== app.id) {
      issues.push({
        resource: app.id,
        message: `uses domain ${domain}, already taken by ${owner.id}`,
        hint: 'give one of them another .domain()',
      });
    } else {
      domains.set(domain, app);
    }
  }

  for (const { app, on } of placed) {
    const port = app.definition.port;
    if (app.definition.appKind !== 'backend' || port === undefined) {
      continue;
    }
    ports.set(app.id, port);
    for (const server of on) {
      const range = instancePortRange(app, port);
      const clash = range.find((candidate) => {
        const owner = taken.get(`${server}:${candidate}`);
        return owner !== undefined && owner.id !== app.id;
      });
      const owner = clash === undefined ? undefined : taken.get(`${server}:${clash}`);
      if (clash !== undefined && owner !== undefined) {
        issues.push({
          resource: app.id,
          message: `uses port ${clash} on server:${server}, already taken by ${owner.id}`,
          hint: 'give one of them another .port(), or leave .port() out to get a free one',
        });
      } else {
        for (const reserved of range) {
          taken.set(`${server}:${reserved}`, app);
        }
      }
    }
  }

  for (const { app, on } of placed) {
    if (app.definition.appKind !== 'backend' || ports.has(app.id)) {
      continue;
    }
    let port = preferredPort(app.name);
    const rangeTaken = (base: number): boolean =>
      instancePortRange(app, base).some((candidate) =>
        on.some((server) => taken.has(`${server}:${candidate}`)),
      );
    while (rangeTaken(port)) {
      port += 1;
    }
    ports.set(app.id, port);
    for (const server of on) {
      for (const reserved of instancePortRange(app, port)) {
        taken.set(`${server}:${reserved}`, app);
      }
    }
  }
  return ports;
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
  port: number | undefined,
  balancer: string | undefined,
  minReplicas: number | undefined,
): AppInput {
  const def = app.definition;
  const base = (appType: 'backend' | 'frontend'): AppInput => {
    const input: AppInput = { name: app.name, appType };
    if (on !== undefined) {
      input.on = on;
    }
    if (minReplicas !== undefined) {
      input.minReplicas = minReplicas;
    }
    if (def.autoscale !== undefined) {
      const { min, max, load, replaceAfter } = def.autoscale;
      input.autoscale = { min, max, load, ...(replaceAfter === undefined ? {} : { replaceAfter }) };
    }
    if (def.source !== undefined) {
      input.appRoot = def.source;
    }
    if (def.domain !== undefined) {
      input.domain = def.domain;
    }
    if (balancer !== undefined) {
      input.balancer = { on: balancer };
    }
    if (def.envFile !== undefined) {
      input.envFile = def.envFile;
    }
    if (def.sharedDirs !== undefined) {
      input.sharedDirs = [...def.sharedDirs];
    }
    if (def.sharedFiles !== undefined) {
      input.sharedFiles = [...def.sharedFiles];
    }
    if (def.keepReleases !== undefined) {
      input.keepReleases = def.keepReleases;
    }
    if (def.caddy !== undefined) {
      input.caddy = { ...def.caddy };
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
    if (def.beforeFleet !== undefined) {
      hooks.beforeFleet = def.beforeFleet;
    }
    if (def.afterFleet !== undefined) {
      hooks.afterFleet = def.afterFleet;
    }
    if (
      hooks.preDeploy !== undefined ||
      hooks.postDeploy !== undefined ||
      hooks.beforeFleet !== undefined ||
      hooks.afterFleet !== undefined
    ) {
      input.hooks = hooks;
    }
    return input;
  };

  switch (def.appKind) {
    case 'backend': {
      const input = base('backend');
      const process: Pm2App = { name: app.name };
      if (port !== undefined) {
        process.port = port;
      }
      if (def.start !== undefined) {
        process.command = def.start;
      }
      if (def.instances !== undefined) {
        process.instances = def.instances;
      }
      if (def.maxMemory !== undefined) {
        process.maxMemory = def.maxMemory;
      }
      const env = { ...injectedEnv, ...(def.env ?? {}) };
      if (Object.keys(env).length > 0) {
        process.env = env;
      }
      const extraProcesses: Pm2App[] = (def.processes ?? []).map((item) => {
        const extra: Pm2App = { name: item.name, command: item.command };
        if (item.instances !== undefined) {
          extra.instances = item.instances;
        }
        if (item.maxMemory !== undefined) {
          extra.maxMemory = item.maxMemory;
        }
        const extraEnv = { ...injectedEnv, ...(item.env ?? {}) };
        if (Object.keys(extraEnv).length > 0) {
          extra.env = extraEnv;
        }
        if (item.placement !== undefined) {
          extra.placement = item.placement;
        }
        return extra;
      });
      input.pm2 = { apps: [process, ...extraProcesses] };
      if (def.healthCheck !== undefined) {
        if (def.healthCheck === false) {
          input.healthCheck = { enabled: false };
        } else if (typeof def.healthCheck === 'string') {
          input.healthCheck = { path: def.healthCheck };
        } else {
          const healthCheck: {
            path: string;
            timeout?: number;
            retries?: number;
            startupDelay?: number;
          } = { path: def.healthCheck.path };
          if (def.healthCheck.timeout !== undefined) {
            healthCheck.timeout = def.healthCheck.timeout;
          }
          if (def.healthCheck.retries !== undefined) {
            healthCheck.retries = def.healthCheck.retries;
          }
          if (def.healthCheck.startupDelay !== undefined) {
            healthCheck.startupDelay = def.healthCheck.startupDelay;
          }
          input.healthCheck = healthCheck;
        }
      }
      if (def.zeroDowntime !== undefined) {
        input.zeroDowntime = def.zeroDowntime;
      }
      if (def.altPort !== undefined) {
        input.altPort = def.altPort;
      }
      if (def.blueGreenRetention !== undefined) {
        input.blueGreenRetention = def.blueGreenRetention;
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
      if (def.maxMemory !== undefined) {
        process.maxMemory = def.maxMemory;
      }
      if (def.placement !== undefined) {
        process.placement = def.placement;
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
      const buildEnv = { ...injectedEnv, ...(def.env ?? {}) };
      if (Object.keys(buildEnv).length > 0) {
        input.buildEnv = buildEnv;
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
    return hostForUrl(privateAddress);
  }
  return '0.0.0.0';
}

function connectedAppNames(
  accessoryName: string,
  apps: ReadonlyArray<AppResource>,
): string[] {
  const names: string[] = [];
  for (const app of apps) {
    if (app.definition.appKind === 'frontend') {
      continue;
    }
    const connects = app.definition.connect.some(
      (target) =>
        isResource(target) &&
        target.kind === 'accessory' &&
        target.name === accessoryName,
    );
    if (connects && !names.includes(app.name)) {
      names.push(app.name);
    }
  }
  return names;
}

function compileAccessory(
  accessory: AccessoryResource,
  on: string | undefined,
  issues: CompositionIssue[],
  bindAddress: string,
  secrets: SecretsMode,
  apps: ReadonlyArray<AppResource>,
  passwords: Readonly<Record<string, string>> | undefined,
  sharesServer: boolean,
): AccessoryConfig {
  const def = accessory.definition;
  switch (def.service) {
    case 'postgres': {
      const passwordDeclared = def.passwordDeclared === true;
      const resolved = resolvePostgresAccessory(accessory.name, def, passwords);
      if (passwordDeclared && secrets === 'required' && resolved.password.length === 0) {
        issues.push({
          resource: accessory.id,
          message: 'needs a password',
          hint: 'call .password(process.env.DB_PASSWORD)',
        });
      }
      if (resolved.database !== undefined && !isValidPgName(resolved.database)) {
        issues.push({
          resource: accessory.id,
          message: 'database name must be lowercase letters, digits and underscores',
          hint: 'use a name like shop or shop_db',
        });
      }
      if (def.databasePerApp === true && def.backup !== undefined) {
        issues.push({
          resource: accessory.id,
          message: 'cannot back up with databasePerApp()',
          hint: 'use .database(name), or back up each database yourself',
        });
      }
      const major = Number.parseInt(def.version, 10);
      const dataDir = !Number.isNaN(major) && major >= 18
        ? '/var/lib/postgresql'
        : '/var/lib/postgresql/data';
      const config: AccessoryConfig = {
        image: `postgres:${def.version}`,
        port: `${bindAddress}:${def.port ?? 5432}:5432`,
        directories: [`shipnode-${accessory.name}-data:${dataDir}`],
        env: { POSTGRES_PASSWORD: resolved.password },
        healthCheck: { command: 'pg_isready -U postgres' },
      };
      const tune = def.tune ?? (sharesServer ? 'shared' : 'dedicated');
      if (tune !== 'off') {
        config.postgresTuning = tune;
      }
      if (!resolved.unresolved && resolved.password.length > 0) {
        const roles = resolved.database !== undefined
          ? [resolved.database]
          : resolved.databasePerApp
            ? [...new Set(connectedAppNames(accessory.name, apps).map((name) => pgNameFor(name)))].sort()
            : [];
        config.init = {
          command: postgresInitCommand(`shipnode-${accessory.name}`, resolved.password, roles),
        };
      }
      if (on !== undefined) {
        config.on = on;
      }
      return config;
    }
    case 'redis': {
      const password = resolveRedisPassword(accessory.name, def, passwords);
      if (def.passwordDeclared === true && secrets === 'required' && password.length === 0) {
        issues.push({
          resource: accessory.id,
          message: 'needs a password',
          hint: 'call .password(process.env.REDIS_PASSWORD)',
        });
      }
      const config: AccessoryConfig = {
        image: `redis:${def.version}`,
        port: `${bindAddress}:${def.port ?? 6379}:6379`,
        directories: [`shipnode-${accessory.name}-data:/data`],
        // redis-cli reads REDISCLI_AUTH, so the health check authenticates.
        env: { REDISCLI_AUTH: password },
        command: ['sh', '-c', 'exec docker-entrypoint.sh redis-server --requirepass "$REDISCLI_AUTH"'],
        healthCheck: { command: 'redis-cli ping' },
      };
      if (on !== undefined) {
        config.on = on;
      }
      return config;
    }
    case 'custom': {
      if (def.image === undefined || def.image.length === 0) {
        issues.push({
          resource: accessory.id,
          message: 'needs an image',
          hint: 'call .image("mysql:8")',
        });
      }
      const config: AccessoryConfig = { image: def.image ?? '' };
      if (on !== undefined) {
        config.on = on;
      }
      if (def.port !== undefined) {
        config.port = `${bindAddress}:${def.port}:${def.port}`;
      }
      if (def.env !== undefined) {
        config.env = { ...def.env };
      }
      if (def.directories !== undefined) {
        config.directories = [...def.directories];
      }
      if (def.command !== undefined) {
        config.command = typeof def.command === 'string' ? def.command : [...def.command];
      }
      if (def.healthCheck !== undefined) {
        config.healthCheck = { command: def.healthCheck };
      }
      return config;
    }
  }
}

/** Every login the pooler accepts: the superuser and each database's role. */
function poolerUsers(
  accessory: AccessoryResource,
  apps: ReadonlyArray<AppResource>,
  passwords: Readonly<Record<string, string>> | undefined,
): PoolerUser[] {
  if (accessory.definition.service !== 'postgres') {
    return [];
  }
  const resolved = resolvePostgresAccessory(accessory.name, accessory.definition, passwords);
  if (resolved.unresolved || resolved.password.length === 0) {
    return [];
  }
  const roles = resolved.database !== undefined
    ? [resolved.database]
    : resolved.databasePerApp
      ? [...new Set(connectedAppNames(accessory.name, apps).map((name) => pgNameFor(name)))].sort()
      : [];
  return [
    { name: 'postgres', password: resolved.password },
    ...roles.map((role) => ({ name: role, password: rolePassword(resolved.password, role) })),
  ];
}

function accessoryPort(accessory: AccessoryResource): number | undefined {
  switch (accessory.definition.service) {
    case 'postgres':
      return accessory.definition.port ?? 5432;
    case 'redis':
      return accessory.definition.port ?? 6379;
    case 'custom':
      return accessory.definition.port;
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

export interface CompileCompositionOptions {
  readonly secrets?: SecretsMode;
  readonly passwords?: Readonly<Record<string, string>>;
  readonly defaultRemotePath?: string;
  /** Servers a provider created, by fleet name. Only fleets with `.provider()` use them. */
  readonly providerServers?: Readonly<Record<string, ReadonlyArray<ProviderServer>>>;
}

/** The fleets of a composition with their servers, and the issues with provider fleets. */
function resolveFleets(
  fleetResources: ReadonlyArray<FleetResource>,
  serverResources: ServerResource[],
  providerServers: Readonly<Record<string, ReadonlyArray<ProviderServer>>>,
  issues: CompositionIssue[],
): FleetMembers {
  const members = new Map<string, ReadonlyArray<ServerResource>>();
  const taken = new Set(serverResources.map((server) => server.name));
  for (const fleet of fleetResources) {
    const provider = fleet.definition.provider;
    if (provider === undefined) {
      continue;
    }
    for (const problem of provider.problems()) {
      issues.push({ resource: fleet.id, message: problem, hint: '' });
    }
    const list: ServerResource[] = [...fleet.definition.servers];
    for (const entry of providerServers[fleet.name] ?? []) {
      if (taken.has(entry.name)) {
        issues.push({
          resource: fleet.id,
          message: `server ${entry.name} from .shipnode/servers.json clashes with a server in the config`,
          hint: 'remove it from .shipnode/servers.json or rename the server in the config',
        });
        continue;
      }
      taken.add(entry.name);
      let created = new ServerResource(entry.name).ssh(entry.host, provider.ssh.user).port(22);
      if (entry.privateAddress !== undefined) {
        created = created.privateAddress(entry.privateAddress);
      }
      if (provider.ssh.identityFile !== undefined) {
        created = created.identityFile(provider.ssh.identityFile);
      }
      list.push(created);
      serverResources.push(created);
    }
    members.set(fleet.id, list);
  }
  return members;
}

export function compileComposition(
  compositionValue: Composition,
  options: CompileCompositionOptions = {},
): Effect.Effect<ShipnodeConfig, CompositionInvalid> {
  const secrets = options.secrets ?? 'required';
  const passwords = options.passwords;
  const defaultRemotePath = options.defaultRemotePath;
  return Effect.gen(function* () {
    const { graph, issues: graphIssues } = analyzeGraph(compositionValue.resources);
    const issues: CompositionIssue[] = [...graphIssues];

    const serverResources = graph.resources.filter(
      (resource): resource is ServerResource => resource.kind === 'server',
    );

    const fleetResources = graph.resources.filter(
      (resource): resource is FleetResource => resource.kind === 'fleet',
    );
    const fleets = resolveFleets(
      fleetResources,
      serverResources,
      options.providerServers ?? {},
      issues,
    );

    const servers: Record<string, SshConfig> = {};
    for (const serverResource of serverResources) {
      const ssh = serverResource.definition.ssh;
      const host = effectiveSshHost(serverResource);
      if (host === undefined) {
        issues.push({
          resource: serverResource.id,
          message: 'has no address',
          hint: 'call .ssh("203.0.113.10")',
        });
        continue;
      }
      const entry: SshConfig = {
        host,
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
    const appResources = graph.resources.filter(
      (resource): resource is AppResource => resource.kind === 'app',
    );
    const ports = allocatePorts(appResources, serverResources, fleets, issues);
    const apps: AppInput[] = [];
    const appIds: string[] = [];
    const reportedBalancers = new Set<string>();
    const crossServerConsumers = new Map<string, Set<string>>();
    /** Servers that run at least one app; a database there shares its memory. */
    const busyServers = new Set<string>();
    let appServersKnown = true;
    for (const resource of graph.resources) {
      if (resource.kind !== 'app') {
        continue;
      }
      validateReplicas(resource, fleets, issues);
      const on = resolveAppOn(resource, serverResources, fleets, issues);
      const appServers = appServerNames(resource, serverResources, fleets);
      if (appServers === undefined) {
        // A fleet with no servers yet cannot hold the database's server either.
        const target = resource.definition.on;
        if (!(isResource(target) && target.kind === 'fleet')) {
          appServersKnown = false;
        }
      } else {
        for (const server of appServers) {
          busyServers.add(server);
        }
      }
      const onFleet = resource.definition.on;
      const skipMinReplicas =
        appServers === undefined &&
        isResource(onFleet) &&
        onFleet.kind === 'fleet' &&
        onFleet.definition.provider !== undefined;
      const minReplicas = skipMinReplicas
        ? undefined
        : resolveMinReplicas(resource, appServers === undefined ? 0 : appServers.length, issues);
      const dependsOn: string[] = [];
      for (const target of resource.definition.connect) {
        if (isResource(target) && target.kind === 'accessory') {
          dependsOn.push(target.name);
          if (target.definition.service === 'postgres' && target.definition.pool !== false) {
            // So the firewall opens the pooler's port to this app's servers too.
            dependsOn.push(poolerName(target.name));
          }
          if (
            target.definition.service === 'postgres' &&
            (target.definition.replicas?.length ?? 0) > 0 &&
            appServers !== undefined &&
            appServers.some((name) => serversByName.get(name)?.definition.ssh.privateAddress === undefined)
          ) {
            issues.push({
              resource: resource.id,
              message: `connects to ${target.id}, which has replicas, over a public address`,
              hint: 'give each of its servers a .privateAddress() on the same private network as the database',
            });
          }
          if (target.definition.service === 'postgres') {
            // After a failover the app talks to another node: open those too.
            for (let index = 0; index < (target.definition.replicas?.length ?? 0); index += 1) {
              dependsOn.push(replicaAccessoryName(target.name, index));
              if (target.definition.pool !== false) {
                dependsOn.push(poolerName(replicaAccessoryName(target.name, index)));
              }
            }
          }
          const targetServer = accessoryServerName(target, serverResources);
          const localOnly =
            targetServer !== undefined &&
            appServers !== undefined &&
            appServers.length > 0 &&
            appServers.every((server) => server === targetServer);
          if (!localOnly && targetServer !== undefined && appServers !== undefined) {
            const existing = crossServerConsumers.get(target.name);
            const consumers = existing === undefined ? new Set<string>() : existing;
            for (const consumer of appServers) {
              if (consumer !== targetServer) {
                consumers.add(consumer);
              }
            }
            crossServerConsumers.set(target.name, consumers);
          }
        }
      }
      const injectedEnv = connectEnv(
        resource,
        serverResources,
        fleets,
        serversByName,
        issues,
        ports,
        passwords,
      );
      const balancer = resolveBalancer(resource, issues, reportedBalancers, appServers, fleets);
      apps.push(
        compileApp(resource, on, dependsOn, injectedEnv, ports.get(resource.id), balancer, minReplicas),
      );
      appIds.push(resource.id);
    }

    const accessories: Record<string, AccessoryConfig> = {};
    const occupied = new Map<string, AccessoryResource>();
    let backedUp:
      | {
          readonly backup: BackupConfig;
          readonly on: string | undefined;
          readonly password: string | undefined;
          readonly database: string | undefined;
          readonly port: number;
        }
      | undefined;
    for (const resource of graph.resources) {
      if (resource.kind !== 'accessory') {
        continue;
      }
      const on = resolveAccessoryOn(resource, serverResources, issues);
      const port = accessoryPort(resource);
      if (resource.definition.service !== 'custom' && port !== undefined && !isValidPort(port)) {
        issues.push({
          resource: resource.id,
          message: 'port must be a whole number from 1 to 65535',
          hint: 'call .port(n) with a port from 1 to 65535',
        });
      }
      if (on !== undefined && port !== undefined) {
        const key = `${on}:${port}`;
        const existing = occupied.get(key);
        if (existing !== undefined) {
          issues.push({
            resource: resource.id,
            message: `uses port ${port} on server:${on}, already taken by ${existing.id}`,
            hint: resource.definition.service === 'custom'
              ? 'run it on another server'
              : 'give it another port with .port(n), or run it on another server',
          });
        } else {
          occupied.set(key, resource);
        }
      }
      const consumers = crossServerConsumers.get(resource.name);
      const replicaServers = resource.definition.service === 'postgres' ? resource.definition.replicas ?? [] : [];
      const bindAddress = bindAddressFor(
        on,
        servers,
        consumers !== undefined || replicaServers.length > 0,
      );
      if (consumers !== undefined) {
        const accessoryServer = on === undefined ? undefined : serversByName.get(on);
        const accessoryAddress = effectiveAddress(accessoryServer);
        let needsIpv4 = accessoryAddress !== undefined && isIPv6(accessoryAddress);
        for (const consumer of consumers) {
          const consumerAddress = effectiveAddress(serversByName.get(consumer));
          if (consumerAddress !== undefined && isIPv6(consumerAddress)) {
            needsIpv4 = true;
          }
        }
        if (needsIpv4) {
          issues.push({
            resource: resource.id,
            message: 'cross-server access needs an IPv4 address',
            hint: 'give the servers an IPv4 .privateAddress()',
          });
        }
      }
      accessories[resource.name] = compileAccessory(
        resource,
        on,
        issues,
        bindAddress,
        secrets,
        appResources,
        passwords,
        // Alone on its server only when every app's servers are known and none is this one.
        on === undefined || !appServersKnown || busyServers.has(on),
      );
      if (resource.definition.service === 'postgres' && resource.definition.pool !== false) {
        const database = accessories[resource.name];
        const databasePort = resource.definition.port ?? 5432;
        if (database !== undefined) {
          database.networks = [...(database.networks ?? []), poolerNetwork(resource.name)];
        }
        // A database that lost its own port to another resource already has an issue.
        if (on !== undefined && occupied.get(`${on}:${databasePort}`)?.id === resource.id) {
          const key = `${on}:${poolerPort(databasePort)}`;
          const existing = occupied.get(key);
          if (existing !== undefined && existing.id !== resource.id) {
            issues.push({
              resource: resource.id,
              message: `its pooler uses port ${poolerPort(databasePort)} on server:${on}, already taken by ${existing.id}`,
              hint: 'give one of them another .port(n), or call .pool(false)',
            });
          } else {
            occupied.set(key, resource);
          }
        }
        accessories[poolerName(resource.name)] = poolerAccessory({
          database: resource.name,
          bindAddress,
          databasePort,
          users: poolerUsers(resource, appResources, passwords),
          on,
        });
      }
      if (resource.definition.service === 'postgres' && replicaServers.length > 0) {
        const definition = resource.definition;
        const primary = accessories[resource.name];
        const databasePort = definition.port ?? 5432;
        const replicaOns = replicaServers.map((replica) => (serversByName.has(replica.name) ? replica.name : undefined));
        const servers_ = [on, ...replicaOns];
        const addresses = servers_.map((name) => effectiveAddress(name === undefined ? undefined : serversByName.get(name)));
        if (replicaServers.length > 2) {
          issues.push({
            resource: resource.id,
            message: 'can have one or two replicas',
            hint: 'call .replica(server) or .replica(server, otherServer)',
          });
        } else if (replicaOns.includes(undefined) || new Set(servers_).size !== servers_.length) {
          issues.push({
            resource: resource.id,
            message: replicaOns.includes(undefined)
              ? 'a replica is on a server that is not in the config'
              : 'every replica needs its own server, different from the database\'s',
            hint: 'call .replica(server) with other servers from the config',
          });
        } else if (servers_.some((name) => name !== undefined && serversByName.get(name)?.definition.ssh.privateAddress === undefined)) {
          // Security first: replication and app traffic never cross a public address.
          issues.push({
            resource: resource.id,
            message: 'a database with replicas needs a private network between its servers',
            hint: 'give each of its servers a .privateAddress()',
          });
        } else if (definition.backup !== undefined) {
          issues.push({
            resource: resource.id,
            message: 'cannot use .backup() together with .replica() yet',
            hint: 'remove one of them',
          });
        } else if (primary !== undefined && !addresses.includes(undefined)) {
          const names = servers_.map((_unused, index) => (index === 0 ? resource.name : replicaAccessoryName(resource.name, index - 1)));
          const synchronous = replicaServers.length >= 2;
          const clusterOf = (index: number) => ({
            cluster: resource.name,
            peers: names.filter((_unused, other) => other !== index),
            peerAddresses: addresses.flatMap((address, other) => (other === index || address === undefined ? [] : [address])),
            first: index === 0,
            address: addresses[index] ?? '',
            port: databasePort,
            synchronous,
          });
          const template = { ...primary };
          primary.cluster = clusterOf(0);
          replicaOns.forEach((replicaOn, replicaIndex) => {
            if (replicaOn === undefined) {
              return;
            }
            const replicaName = replicaAccessoryName(resource.name, replicaIndex);
            const replicaBind = bindAddressFor(replicaOn, servers, true);
            for (const taken of [databasePort, ...(definition.pool === false ? [] : [poolerPort(databasePort)])]) {
              const existing = occupied.get(`${replicaOn}:${taken}`);
              if (existing !== undefined) {
                issues.push({
                  resource: resource.id,
                  message: `its replica uses port ${taken} on server:${replicaOn}, already taken by ${existing.id}`,
                  hint: 'give one of them another .port(n), or put the replica on another server',
                });
              } else {
                occupied.set(`${replicaOn}:${taken}`, resource);
              }
            }
            const replica: AccessoryConfig = {
              ...template,
              on: replicaOn,
              port: `${replicaBind}:${databasePort}:5432`,
              directories: (template.directories ?? []).map((mount) => mount.replace(`shipnode-${resource.name}-data:`, `shipnode-${replicaName}-data:`)),
              cluster: clusterOf(replicaIndex + 1),
            };
            if (template.init !== undefined) {
              replica.init = { command: template.init.command.replaceAll(`'shipnode-${resource.name}'`, `'shipnode-${replicaName}'`) };
            }
            const tune = definition.tune ?? (!appServersKnown || busyServers.has(replicaOn) ? 'shared' : 'dedicated');
            if (tune === 'off') {
              delete replica.postgresTuning;
            } else {
              replica.postgresTuning = tune;
            }
            if (definition.pool !== false) {
              replica.networks = [poolerNetwork(replicaName)];
              accessories[poolerName(replicaName)] = poolerAccessory({
                database: replicaName,
                bindAddress: replicaBind,
                databasePort,
                users: poolerUsers(resource, appResources, passwords),
                on: replicaOn,
              });
            }
            accessories[replicaName] = replica;
          });
        }
      }
      if (resource.definition.service === 'postgres' && resource.definition.backup !== undefined) {
        if (backedUp !== undefined) {
          issues.push({
            resource: resource.id,
            message: 'only one database can be backed up per workspace',
            hint: 'remove .backup() from one of them',
          });
        } else {
          const resolved = resolvePostgresAccessory(resource.name, resource.definition, passwords);
          backedUp = {
            backup: resource.definition.backup,
            on,
            password: resolved.password,
            database: resolved.database,
            port: resource.definition.port ?? 5432,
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
        port: backedUp.port,
        name: backedUp.database ?? 'postgres',
        user: 'postgres',
        password: backedUp.password ?? '',
      };
      if (backedUp.on !== undefined) {
        database.on = backedUp.on;
      }
      input.database = database;
    }
    const remotePath = compositionValue.options.remotePath ?? defaultRemotePath;
    if (remotePath !== undefined) {
      input.remotePath = remotePath;
    }
    if (compositionValue.options.nodeVersion !== undefined) {
      input.nodeVersion = compositionValue.options.nodeVersion;
    }
    if (compositionValue.options.installCommand !== undefined) {
      input.installCommand = compositionValue.options.installCommand;
    }
    if (compositionValue.options.registry !== undefined) {
      input.registry = compositionValue.options.registry;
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
    if (compositionValue.options.aliases !== undefined) {
      input.aliases = { ...compositionValue.options.aliases };
    }

    return yield* assembleEffect(input, appIds);
  });
}

export function runCompose(
  compositionValue: Composition,
  options: CompileCompositionOptions = {},
): ShipnodeConfig {
  const exit = Effect.runSyncExit(compileComposition(compositionValue, options));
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
