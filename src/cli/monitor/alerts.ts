import type { ServerSnapshot } from '../../domain/observe/snapshot.js';
import { HEALTH_ALERT_THRESHOLD } from '../../services/observe/session.js';
import { accessoryState, isTimeoutError, replicaProblem, type FleetRow } from './fleet-model.js';

export interface AlertSources {
  servers: readonly ServerSnapshot[];
  rows: readonly FleetRow[];
  /** Accessories the config puts on a server. */
  accessoryNames: (server: string) => readonly string[];
  healthFailStreak: (server: string, app: string) => number;
}

/** What is wrong anywhere, in a few words each. */
export function collectAlerts(sources: AlertSources): string[] {
  const alerts: string[] = [];
  // A lock is only a deploy at work, so it comes after what is broken.
  const locks: string[] = [];
  for (const server of sources.servers) {
    if (server.error !== undefined) {
      alerts.push(`${server.server} ${isTimeoutError(server.error) ? 'poll timed out' : 'unreachable'}`);
      continue;
    }
    if (server.deployLock !== null) {
      locks.push(`${server.server} deploy lock ${server.deployLock.ageSeconds}s`);
    }
    // A server that runs only a database has no app row, so this is where it shows.
    for (const name of sources.accessoryNames(server.server)) {
      const { tone, text } = accessoryState(server, name);
      if (tone === 'bad') {
        alerts.push(`${name} on ${server.server} ${text}`);
      }
    }
  }
  for (const row of sources.rows) {
    if (row.snapshot === undefined) {
      continue;
    }
    const streak = sources.healthFailStreak(row.server, row.app);
    const problem = replicaProblem(row.snapshot);
    if (streak >= HEALTH_ALERT_THRESHOLD && row.health?.status === 'fail') {
      alerts.push(`${row.app} on ${row.server} health failing ×${streak}`);
    } else if (problem !== undefined) {
      alerts.push(`${row.app} on ${row.server} ${problem}`);
    }
  }
  return [...alerts, ...locks];
}
