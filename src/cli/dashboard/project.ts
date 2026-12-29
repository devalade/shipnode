import { otherColor, releaseFor, type DeployState } from '../../domain/deploy/blue-green.js';
import type { ServerSnapshot } from '../../domain/observe/snapshot.js';
import type { ReleaseRecord } from '../../domain/observe/types.js';
import type { ShipnodeApp } from '../../shared/types.js';
import type { FleetHost } from '../observe.js';
import { isTimeoutError, replicaStatus, type FleetRow } from '../monitor/fleet-model.js';
import type { Tone } from '../monitor/theme.js';

/** One app wherever it runs: what a card and a project page show. */
export interface Project {
  name: string;
  app: ShipnodeApp;
  servers: readonly string[];
  /** One per server that has been polled, reachable or not. */
  rows: readonly FleetRow[];
  status: { label: string; tone: Tone; reason?: string };
  /** The release serving traffic; null when nothing is deployed or the servers disagree. */
  live: string | null;
  deployments: readonly Deployment[];
  /** Seconds the oldest deploy lock on its servers has been held; null when none is. */
  lockedFor: number | null;
}

export interface Deployment {
  release: string;
  ok: boolean;
  seconds: number;
  commit?: string;
  /** Servers serving it now. */
  liveOn: readonly string[];
  /** Servers that recorded it. */
  servers: readonly string[];
}

/** Blue-green state per server, for the apps that have it. `null` is a server without any. */
export type DeployStates = ReadonlyMap<string, DeployState | null>;

/** A blue-green switch does not always move `current`, so its own state says what is live. */
function liveRelease(row: FleetRow, states: DeployStates): string | null {
  const state = states.get(row.server);
  return (state === null || state === undefined ? undefined : releaseFor(state, state.activeColor)) ?? row.release;
}

export function buildProjects(
  hosts: readonly FleetHost[],
  rows: readonly FleetRow[],
  servers: readonly ServerSnapshot[],
  statesOf: (app: string) => DeployStates,
): Project[] {
  const placed = new Map<string, { app: ShipnodeApp; servers: string[] }>();
  for (const host of hosts) {
    for (const app of host.apps) {
      const known = placed.get(app.name) ?? { app, servers: [] };
      known.servers.push(host.name);
      placed.set(app.name, known);
    }
  }
  return [...placed.values()].map(({ app, servers: names }) => {
    const own = rows.filter((row) => row.app === app.name);
    const snapshots = servers.filter((server) => names.includes(server.server));
    const locks = snapshots.flatMap((server) => (server.deployLock == null ? [] : [server.deployLock.ageSeconds]));
    const states = statesOf(app.name);
    const live = new Set(own.filter((row) => row.reachable).map((row) => liveRelease(row, states)));
    return {
      name: app.name,
      app,
      servers: names,
      rows: own,
      status: statusOf(own, snapshots, locks.length > 0),
      live: live.size === 1 ? [...live][0] : null,
      deployments: deploymentsOf(own, states),
      lockedFor: locks.length === 0 ? null : Math.max(...locks),
    };
  });
}

function statusOf(rows: readonly FleetRow[], servers: readonly ServerSnapshot[], locked: boolean): Project['status'] {
  if (locked) {
    return { label: 'Deploying', tone: 'info' };
  }
  if (rows.length === 0) {
    return { label: 'Connecting', tone: 'muted' };
  }
  if (rows.every((row) => row.reachable && row.release === null)) {
    return { label: 'Not deployed', tone: 'muted' };
  }
  const states = rows.map((row) => {
    const error = servers.find((server) => server.server === row.server)?.error;
    return { row, ...replicaStatus(row, isTimeoutError(error)) };
  });
  const worst = states.find((state) => state.tone === 'bad') ?? states.find((state) => state.tone === 'warn');
  if (worst === undefined) {
    return { label: 'Ready', tone: 'ok' };
  }
  const reason = worst.reason ?? worst.label.toLowerCase();
  return { label: worst.label, tone: worst.tone, reason: rows.length > 1 ? `${worst.row.server}: ${reason}` : reason };
}

/** Every recorded deploy, newest first. A roll writes one release on each server, so they are merged. */
function deploymentsOf(rows: readonly FleetRow[], states: DeployStates): Deployment[] {
  const merged = new Map<string, Deployment & { servers: string[]; liveOn: string[] }>();
  for (const row of rows) {
    for (const record of row.snapshot?.releases ?? []) {
      const known = merged.get(record.timestamp);
      const entry = known ?? { ...fromRecord(record), servers: [], liveOn: [] };
      entry.ok &&= record.status === 'success';
      entry.seconds = Math.max(entry.seconds, record.duration);
      entry.servers.push(row.server);
      if (liveRelease(row, states) === record.timestamp) {
        entry.liveOn.push(row.server);
      }
      merged.set(record.timestamp, entry);
    }
  }
  return [...merged.values()].sort((a, b) => b.release.localeCompare(a.release));
}

function fromRecord(record: ReleaseRecord): Omit<Deployment, 'servers' | 'liveOn'> {
  return { release: record.timestamp, ok: record.status === 'success', seconds: record.duration, commit: record.gitCommit };
}

export function isBlueGreen(app: ShipnodeApp): boolean {
  return app.appType === 'backend' && app.zeroDowntime;
}

/** Why a deployment cannot be rolled back to, or null when it can. The same rules `shipnode rollback --to` applies. */
export function rollbackRefusal(project: Project, deployment: Deployment, states: DeployStates): string | null {
  const { app, rows } = project;
  if (deployment.liveOn.length === project.servers.length) {
    return 'This one is live';
  }
  if (!deployment.ok) {
    return 'It failed to deploy';
  }
  if (rows.length < project.servers.length || rows.some((row) => !row.reachable)) {
    return 'Not every server can be reached';
  }
  if (deployment.servers.length < project.servers.length) {
    return `Only on ${deployment.servers.join(', ')}`;
  }
  if (!isBlueGreen(app)) {
    // Failed deploys count too: they also leave a folder that takes one of the kept places.
    const kept = rows.every((row) => {
      const age = row.snapshot?.releases.findIndex((record) => record.timestamp === deployment.release) ?? -1;
      return age >= 0 && age < app.keepReleases;
    });
    return kept ? null : 'No longer on the server';
  }
  if (app.blueGreenRetention === 'none') {
    return 'This app keeps no previous release (blueGreenRetention is none)';
  }
  if (project.servers.some((server) => !states.has(server))) {
    return 'Checking what the servers kept…';
  }
  const kept = project.servers.every((server) => {
    const state = states.get(server);
    return (
      state !== null && state !== undefined &&
      (releaseFor(state, state.activeColor) === deployment.release ||
        releaseFor(state, otherColor(state.activeColor)) === deployment.release)
    );
  });
  return kept ? null : 'Zero-downtime apps keep only the release before the live one';
}

/** `20261229101500` as a time, or null when a release is not named by one. */
export function releaseTime(release: string): number | null {
  const match = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)/.exec(release.replace(/[-_:T.]/g, ''));
  if (match === null) {
    return null;
  }
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

export function timeAgo(from: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - from) / 1000));
  if (seconds < 60) {
    return 'just now';
  }
  const steps: ReadonlyArray<[size: number, unit: string]> = [[86_400, 'd'], [3600, 'h'], [60, 'm']];
  const [size, unit] = steps.find(([length]) => seconds >= length) ?? [60, 'm'];
  return `${Math.floor(seconds / size)}${unit} ago`;
}
