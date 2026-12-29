import type { AppSnapshot, FleetView, ServerSnapshot } from '../../domain/observe/snapshot.js';
import { releaseNameOf } from '../../domain/observe/snapshot.js';
import type { HealthInfo, SystemInfo } from '../../domain/observe/types.js';
import type { ObserveEvent } from '../../services/observe/events.js';

/**
 * One line of the fleet table: one app on one server.
 *
 * Derived from `FleetView`s, so a replica the poll could not reach still gets a
 * row - it is exactly the row the operator needs to see.
 */
export interface FleetRow {
  /** Stable across ticks, so a selection survives a refresh. */
  key: string;
  app: string;
  appType: 'backend' | 'frontend';
  server: string;
  reachable: boolean;
  error?: string;
  release: string | null;
  /** `behind` marks a replica not on the newest release while the fleet is split. */
  releaseState: 'current' | 'behind' | 'none' | 'unknown';
  online: number;
  total: number;
  cpu: number;
  memoryMb: number;
  restarts: number;
  health?: HealthInfo;
  /** Whether the app runs on more than one server, which decides if skew is meaningful. */
  replicated: boolean;
  snapshot?: AppSnapshot;
  system?: SystemInfo;
}

/** A shared release alone cannot establish that a replica is serving traffic. */
export function replicaProblem(snapshot: AppSnapshot): string | undefined {
  if (snapshot.error !== undefined) {
    return snapshot.error;
  }
  if (snapshot.health?.status === 'fail') {
    return `health check failed (${snapshot.health.httpCode || 'no response'})`;
  }
  if (snapshot.appType === 'frontend') {
    return snapshot.caddy?.serviceActive === false ? 'Caddy inactive' : undefined;
  }
  const online = snapshot.processes.filter((process) => process.status === 'online').length;
  if (online === 0) {
    return 'no processes online';
  }
  if (online < snapshot.processes.length) {
    return `${online}/${snapshot.processes.length} processes online`;
  }
  return undefined;
}

export function buildFleetRows(fleets: readonly FleetView[]): FleetRow[] {
  const rows: FleetRow[] = [];
  for (const fleet of fleets) {
    const replicated = fleet.replicas.length + fleet.unreachable.length > 1;
    const newest = fleet.convergence.releases[0];

    for (const replica of fleet.replicas) {
      const snapshot = replica.snapshot;
      const release = releaseNameOf(snapshot);
      const processes = snapshot.processes;
      rows.push({
        key: rowKey(fleet.app, replica.server),
        app: fleet.app,
        appType: fleet.appType,
        server: replica.server,
        reachable: replica.reachable,
        error: snapshot.error,
        release,
        releaseState:
          release === null ? 'none' : fleet.convergence.converged || release === newest ? 'current' : 'behind',
        online: processes.filter((p) => p.status === 'online').length,
        total: processes.length,
        cpu: processes.reduce((sum, p) => sum + p.cpu, 0),
        memoryMb: processes.reduce((sum, p) => sum + p.memory, 0),
        restarts: processes.reduce((sum, p) => sum + p.restarts, 0),
        health: snapshot.health,
        replicated,
        snapshot,
        system: replica.system,
      });
    }

    for (const server of fleet.unreachable) {
      rows.push({
        key: rowKey(fleet.app, server),
        app: fleet.app,
        appType: fleet.appType,
        server,
        reachable: false,
        release: null,
        releaseState: 'unknown',
        online: 0,
        total: 0,
        cpu: 0,
        memoryMb: 0,
        restarts: 0,
        replicated,
      });
    }
  }
  return rows;
}

/** NUL-joined: app and server names are free-form, so a printable separator could collide. */
export function rowKey(app: string, server: string): string {
  return `${app}\u0000${server}`;
}

export interface FleetHeadline {
  tone: 'ok' | 'warn' | 'bad';
  text: string;
}

/**
 * One line per app: is the fleet agreed on a release, and can every replica be
 * seen? Every problem is named, worst first, because an unreachable replica can
 * hide a split roll behind it.
 */
export function describeFleet(fleet: FleetView): FleetHeadline {
  const { convergence, unreachable, replicas } = fleet;
  const total = replicas.length + unreachable.length;
  const bad: string[] = [];
  const warn: string[] = [];
  if (unreachable.length > 0) bad.push(`${unreachable.length}/${total} unreachable: ${unreachable.join(', ')}`);
  if (convergence.releases.length > 1) bad.push(`split across ${convergence.releases.length} releases - a roll stopped partway`);
  for (const replica of replicas) {
    const problem = replicaProblem(replica.snapshot);
    if (problem !== undefined) {
      bad.push(`${replica.server}: ${problem}`);
    }
  }
  if (convergence.undeployed.length > 0) warn.push(`no release on ${convergence.undeployed.join(', ')}`);

  if (bad.length + warn.length > 0) {
    return { tone: bad.length > 0 ? 'bad' : 'warn', text: [...bad, ...warn].join(' · ') };
  }
  return { tone: 'ok', text: total > 1 ? `converged on ${convergence.releases[0] ?? 'no release'}` : 'ok' };
}

export interface ReplicaStatus {
  label: string;
  tone: 'ok' | 'warn' | 'bad';
  /** What is wrong, in a few words; absent when the label says it all. */
  reason?: string;
}

/** One word for a replica, worst thing first. `timedOut` tells a slow poll from a dead host. */
export function replicaStatus(row: FleetRow, timedOut: boolean = false): ReplicaStatus {
  if (!row.reachable) {
    return timedOut
      ? { label: 'Timed out', tone: 'warn', reason: 'poll timed out' }
      : { label: 'Unreachable', tone: 'bad', reason: 'poll failed' };
  }
  const problem = row.snapshot === undefined ? undefined : replicaProblem(row.snapshot);
  if (problem !== undefined) {
    return { label: 'Degraded', tone: 'bad', reason: problem };
  }
  if (row.release === null) {
    return { label: 'No release', tone: 'warn' };
  }
  if (row.releaseState === 'behind') {
    return { label: 'Behind', tone: 'warn', reason: 'not on the newest release' };
  }
  return { label: 'Running', tone: 'ok' };
}

export interface AccessoryState {
  /** `muted` is not known, or not there: an accessory may simply not be deployed yet. */
  tone: 'ok' | 'warn' | 'bad' | 'muted';
  text: string;
}

/** How a configured accessory is doing on a server, going by the last sample. */
export function accessoryState(server: ServerSnapshot, name: string): AccessoryState {
  const found = server.accessories?.find((accessory) => accessory.name === name);
  if (found === undefined) {
    return { tone: 'muted', text: server.accessories === undefined ? 'waiting' : 'not found' };
  }
  const { status, health } = found;
  if (status !== 'running') {
    return { tone: status === 'exited' || status === 'dead' ? 'bad' : 'warn', text: status };
  }
  const text = health === '-' ? status : `${status} · ${health}`;
  if (health === 'unhealthy') {
    return { tone: 'bad', text };
  }
  return { tone: health === 'starting' ? 'warn' : 'ok', text };
}

const TIMEOUT_PREFIX = 'Command timed out';

export function isTimeoutError(error: string | undefined): boolean {
  return error?.startsWith(TIMEOUT_PREFIX) === true;
}

/** Wording for an event; colour is the renderer's business. */
export function describeEvent(event: ObserveEvent): { tone: 'ok' | 'warn' | 'bad' | 'info'; text: string } {
  switch (event.kind) {
    case 'health-failing':
      return { tone: 'bad', text: `${event.app} on ${event.server}: health check failing (${event.streak} consecutive probes)` };
    case 'health-recovered':
      return { tone: 'ok', text: `${event.app} on ${event.server}: health check recovered` };
    case 'server-unreachable':
      if (isTimeoutError(event.message)) {
        return { tone: 'warn', text: `${event.server} poll timed out` };
      }
      return { tone: 'bad', text: `${event.server} unreachable: ${event.message}` };
    case 'server-recovered':
      return { tone: 'ok', text: `${event.server} reachable again` };
    case 'app-recovered':
      return { tone: 'ok', text: `${event.app} on ${event.server} reporting again` };
    case 'app-error':
      return { tone: 'bad', text: `${event.app} on ${event.server}: ${event.message}` };
    case 'notice':
      return { tone: 'info', text: event.message };
  }
}
