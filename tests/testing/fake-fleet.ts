import type { FleetConnection, FleetHost } from '../../src/cli/observe.js';
import type { AppSnapshot, ServerSnapshot } from '../../src/domain/observe/snapshot.js';
import type { ProcessInfo } from '../../src/domain/observe/types.js';
import type { ExecOptions, RemoteExecutor } from '../../src/domain/remote/executor.js';
import type { ObserveTarget } from '../../src/services/observe/session.js';
import type { ExecResult, ShipnodeApp, ShipnodeConfig } from '../../src/shared/types.js';
import { FakeRemoteExecutor } from './fake-executor.js';

const GB = 1024;

export function fakeProcess(overrides: Partial<ProcessInfo> = {}): ProcessInfo {
  return {
    name: 'web', pm2Name: 'api-web', pid: 4242, status: 'online', cpu: 12, memory: 180,
    uptime: Date.now() - 93_000_000, restarts: 0, execMode: 'cluster', instances: 2,
    unstableRestarts: 0, nodeVersion: '24.4.0', exitCode: null, ...overrides,
  };
}

export function fakeApp(app: string, release: string | null, overrides: Partial<AppSnapshot> = {}): AppSnapshot {
  return {
    app, appType: 'backend', processes: [fakeProcess({ pm2Name: `${app}-web` })],
    currentRelease: release === null ? null : `/var/www/shop/${app}/releases/${release}`,
    releases: [
      { timestamp: '20261229101500', status: 'success', duration: 41, gitCommit: '8760d06aa11' },
      { timestamp: '20261228174210', status: 'failed', duration: 12, gitCommit: 'e63af7d0c1b' },
      { timestamp: '20261227090102', status: 'success', duration: 38 },
    ],
    health: { status: 'ok', httpCode: 200, responseMs: 38 }, ...overrides,
  };
}

export function fakeServer(server: string, apps: AppSnapshot[], overrides: Partial<ServerSnapshot> = {}): ServerSnapshot {
  return {
    server, timestamp: new Date().toISOString(), deployLock: null, apps,
    system: { load1: 0.84, load5: 0.6, load15: 0.5, cores: 2, totalMem: 4 * GB, usedMem: 2.4 * GB, totalDisk: 80, usedDisk: 31, uptime: 3_456_000 },
    ...overrides,
  };
}

/** Answers log follows with `lines`, then stays open until aborted, as `tail -f` does. */
export class FollowingExecutor extends FakeRemoteExecutor {
  constructor(private readonly lines: readonly string[] = [], private readonly everyMs: number = 0) {
    super();
  }

  override async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    const { signal, onData } = options ?? {};
    if (signal === undefined) {
      return super.exec(command, options);
    }
    onData?.(this.lines.map((line) => `${line}\r\n`).join(''), 'stdout');
    let next = 0;
    const timer = this.everyMs === 0 ? undefined : setInterval(() => {
      onData?.(`${this.lines[next % this.lines.length]} #${next}\r\n`, 'stdout');
      next += 1;
    }, this.everyMs);
    await new Promise<void>((resolve) => { signal.addEventListener('abort', () => resolve(), { once: true }); });
    clearInterval(timer);
    return { stdout: '', stderr: '', exitCode: 0 };
  }
}

export interface FakeHost {
  /** Read on every poll, so a test can change what the server says. */
  snapshot: () => ServerSnapshot;
  accessoryNames?: string[];
  executor?: RemoteExecutor | null;
}

/** A connected fleet with no SSH under it. */
export function fakeFleet(entries: readonly FakeHost[]): FleetConnection {
  const connected = entries.map((entry) => {
    const first = entry.snapshot();
    const planned = first.plannedApps ?? first.apps;
    const apps = planned.map(({ app, appType }) => ({
      name: app, appType, healthCheck: { enabled: true }, pm2: { apps: [{ name: app }] },
    }) as unknown as ShipnodeApp);
    const accessoryNames = entry.accessoryNames ?? [];
    const host: FleetHost = {
      name: first.server, ssh: { host: first.server, user: 'deploy', port: 22 }, address: `deploy@${first.server}:22`,
      apps, accessoryNames, executor: entry.executor === undefined ? new FollowingExecutor() : entry.executor,
      config: { remotePath: '/var/www/shop', nodeVersion: 'lts', apps } as unknown as ShipnodeConfig,
    };
    const target: ObserveTarget = {
      apps, accessoryNames,
      observer: { serverName: first.server, collect: () => Promise.resolve(entry.snapshot()) },
    };
    return { host, target };
  });
  return {
    hosts: connected.map(({ host }) => host),
    targets: connected.map(({ target }) => target),
    close() {},
  };
}
