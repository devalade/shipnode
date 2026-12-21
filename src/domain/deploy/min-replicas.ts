import type { ShipnodeApp } from '../../shared/types.js';
import { shellQuote } from '../observe/script.js';
import type { RemoteExecutor } from '../remote/executor.js';
import { fleetListenPort } from '../servers.js';

function probePath(app: ShipnodeApp): string {
  if (app.healthCheck.enabled && app.healthCheck.path.length > 0) {
    return app.healthCheck.path;
  }
  return '/';
}

export function replicaProbeCommand(app: ShipnodeApp): string {
  const port = fleetListenPort(app);
  const url = `http://127.0.0.1:${port}${probePath(app)}`;
  const parts = ['curl', '-s', '-o', '/dev/null', '-m', '5', '-w', "'%{http_code}'"];
  if (app.domain !== undefined && app.domain !== '') {
    parts.push('-H', shellQuote(`Host: ${app.domain}`));
  }
  parts.push(shellQuote(url));
  return parts.join(' ');
}

export function isHealthyStatus(output: string): boolean {
  const trimmed = output.trim();
  if (!/^\d{3}$/.test(trimmed)) {
    return false;
  }
  const code = Number(trimmed);
  return code >= 100 && code < 500;
}

export interface ReplicaHealth {
  server: string;
  healthy: boolean;
}

export type GuardDecision = { allowed: true } | { allowed: false; message: string };

export function guardDecision(input: {
  target: string;
  minReplicas: number;
  health: ReplicaHealth[];
}): GuardDecision {
  const targetHealth = input.health.find((entry) => entry.server === input.target);
  if (targetHealth === undefined || !targetHealth.healthy) {
    return { allowed: true };
  }

  const healthyOthers = input.health.filter(
    (entry) => entry.server !== input.target && entry.healthy,
  ).length;
  if (healthyOthers >= input.minReplicas) {
    return { allowed: true };
  }

  const unhealthy = input.health
    .filter((entry) => !entry.healthy)
    .map((entry) => entry.server);
  const unhealthyLabel = unhealthy.length > 0 ? unhealthy.join(', ') : 'none';
  return {
    allowed: false,
    message:
      `refusing to deploy ${input.target}: ${healthyOthers} other healthy replica(s), ` +
      `minReplicas is ${input.minReplicas}. Unhealthy: ${unhealthyLabel}. ` +
      `Fix them first, or pass --ignore-min-replicas.`,
  };
}

export async function probeReplicas(
  app: ShipnodeApp,
  servers: string[],
  connect: (server: string) => Promise<{ executor: RemoteExecutor; close: () => void }>,
): Promise<ReplicaHealth[]> {
  const health: ReplicaHealth[] = [];
  for (const server of servers) {
    let healthy = false;
    let connection: { executor: RemoteExecutor; close: () => void } | undefined;
    try {
      connection = await connect(server);
      const result = await connection.executor.exec(replicaProbeCommand(app));
      healthy = isHealthyStatus(result.stdout);
    } catch {
      healthy = false;
    } finally {
      if (connection !== undefined) {
        connection.close();
      }
    }
    health.push({ server, healthy });
  }
  return health;
}
