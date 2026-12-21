import type { ShipnodeApp } from '../../shared/types.js';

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
  const instances = web?.instances ?? 1;
  return Number.isInteger(instances) && instances > 1 ? instances : 1;
}

/** The ports `instances` copies take, counting up from the base port. */
export function instancePorts(basePort: number, instances: number): number[] {
  const count = Number.isInteger(instances) && instances > 1 ? instances : 1;
  return Array.from({ length: count }, (_unused, index) => basePort + index);
}
