import type { RemoteExecutor } from '../remote/executor.js';
import type { Pm2App, ShipnodeApp, ShipnodeConfig } from '../../shared/types.js';

/** A fixed count, or `'max'`: one copy per CPU core of the server it runs on. */
export type InstanceCount = number | 'max';

/**
 * The most copies `'max'` starts on one server, and the ports reserved for it
 * before the server's core count is known.
 */
export const MAX_INSTANCES = 64;

/**
 * A count as a number. `'max'` that has not been resolved against a server yet
 * counts as one: only a connected command knows the cores. See ADR-0033.
 */
export function instanceCount(instances: InstanceCount | undefined): number {
  return typeof instances === 'number' && Number.isInteger(instances) && instances > 1 ? instances : 1;
}

/** How many consecutive ports a count can take once it is known. */
export function reservedInstances(instances: InstanceCount | undefined): number {
  return instances === 'max' ? MAX_INSTANCES : instanceCount(instances);
}

/**
 * How many copies of the web process run on one server, each on its own port.
 *
 * Only a PM2 backend counts. Under the `watt` runtime `instances` is the
 * worker-thread count behind a single port, and OpenOrange has its own engine.
 * See ADR-0021.
 */
export function webInstances(app: Pick<ShipnodeApp, 'appType' | 'runtime' | 'pm2'>): number {
  if (app.appType !== 'backend' || app.runtime === 'watt' || app.runtime === 'orange') {
    return 1;
  }
  const web = app.pm2?.apps.find((candidate) => candidate.port !== undefined);
  return instanceCount(web?.instances);
}

/** The ports `instances` copies take, counting up from the base port. */
export function instancePorts(basePort: number, instances: number): number[] {
  const count = Number.isInteger(instances) && instances > 1 ? instances : 1;
  return Array.from({ length: count }, (_unused, index) => basePort + index);
}

function usesMax(config: ShipnodeConfig): boolean {
  return config.apps.some((app) => app.pm2?.apps.some((process) => process.instances === 'max') === true);
}

/** Replace every `'max'` with the server's core count, capped at `MAX_INSTANCES`. */
export function withCoreCount(config: ShipnodeConfig, cores: number): ShipnodeConfig {
  const count = Math.min(Math.max(1, Math.floor(cores)), MAX_INSTANCES);
  const resolve = (process: Pm2App): Pm2App =>
    process.instances === 'max' ? { ...process, instances: count } : process;
  return {
    ...config,
    apps: config.apps.map((app) =>
      app.pm2 === undefined ? app : { ...app, pm2: { ...app.pm2, apps: app.pm2.apps.map(resolve) } },
    ),
  };
}

/**
 * Turn `instances('max')` into a number for the server behind `executor`.
 *
 * Everything after this point (ports, Caddy upstreams, health checks, the PM2
 * file) works with numbers. A config without `'max'` costs no round trip.
 */
export async function resolveInstances(executor: RemoteExecutor, config: ShipnodeConfig): Promise<ShipnodeConfig> {
  if (!usesMax(config)) {
    return config;
  }
  const result = await executor.exec('nproc', { quiet: true });
  const cores = Number.parseInt(result.stdout.trim(), 10);
  if (result.exitCode !== 0 || !Number.isInteger(cores) || cores < 1) {
    throw new Error("Could not count the server's CPU cores for instances('max'). Set a number with .instances(n).");
  }
  return withCoreCount(config, cores);
}
