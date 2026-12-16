import { renderToString } from 'ink';
import { createElement } from 'react';
import { AppsPanel, ServersPanel } from '../../src/cli/monitor/panels/FleetPanel.js';
import { describe, it, expect } from 'vitest';
import { buildFleetRows, describeEvent, describeFleet, toMetricsSnapshot } from '../../src/cli/monitor/fleet-model.js';
import { INITIAL_LOG_VIEW, logViewReducer, type LogViewState } from '../../src/cli/monitor/log-view-state.js';
import { pivotByApp } from '../../src/domain/observe/pivot.js';
import type { AppSnapshot, ServerSnapshot } from '../../src/domain/observe/snapshot.js';
import type { ProcessInfo } from '../../src/domain/observe/types.js';
import { parseSystemStats } from '../../src/domain/observe/parse.js';
import type { LogLine } from '../../src/domain/observe/log-line.js';
import { sourceLabel } from '../../src/cli/monitor/panels/LogViewer.js';
import { fitColumns, type Column } from '../../src/cli/monitor/components/Table.js';

function proc(overrides: Partial<ProcessInfo> = {}): ProcessInfo {
  return {
    name: 'web', pm2Name: 'api-web', pid: 1, status: 'online', cpu: 10, memory: 100, uptime: 60,
    restarts: 0, execMode: 'cluster', instances: 2, unstableRestarts: 0, exitCode: null,
    ...overrides,
  };
}

function app(release: string | null, overrides: Partial<AppSnapshot> = {}): AppSnapshot {
  return {
    app: 'api', appType: 'backend', processes: [proc()],
    currentRelease: release === null ? null : `/var/www/api/releases/${release}`,
    releases: [], ...overrides,
  };
}

function server(name: string, apps: AppSnapshot[], extra: Partial<ServerSnapshot> = {}): ServerSnapshot {
  return {
    server: name, timestamp: '2026-10-02T10:00:00Z', system: parseSystemStats(''),
    deployLock: null, apps, ...extra,
  };
}

describe('buildFleetRows', () => {
  it('gives one row per app per server, in fleet order', () => {
    const fleets = pivotByApp([server('a', [app('r2')]), server('b', [app('r2')])]);
    const rows = buildFleetRows(fleets);
    expect(rows.map((r) => [r.app, r.server, r.release])).toEqual([['api', 'a', 'r2'], ['api', 'b', 'r2']]);
    expect(rows.every((r) => r.replicated)).toBe(true);
  });

  it('marks the replica that is not on the newest release as behind while the fleet is split', () => {
    const rows = buildFleetRows(pivotByApp([server('a', [app('r2')]), server('b', [app('r1')])]));
    expect(rows.map((r) => r.releaseState)).toEqual(['current', 'behind']);
  });

  it('reads converged replicas as current', () => {
    const rows = buildFleetRows(pivotByApp([server('a', [app('r1')]), server('b', [app('r1')])]));
    expect(rows.map((r) => r.releaseState)).toEqual(['current', 'current']);
  });

  it('keeps a row for a replica that could not be reached', () => {
    const down = server('b', [], { error: 'timeout', plannedApps: [{ app: 'api', appType: 'backend' }] });
    const rows = buildFleetRows(pivotByApp([server('a', [app('r1')]), down]));
    expect(rows.map((r) => [r.server, r.reachable])).toEqual([['a', true], ['b', false]]);
    expect(rows[1].releaseState).toBe('unknown');
  });

  it('sums process counts, memory and restarts per replica', () => {
    const snapshot = app('r1', { processes: [proc({ restarts: 2 }), proc({ status: 'errored', restarts: 1, memory: 50 })] });
    const [row] = buildFleetRows(pivotByApp([server('a', [snapshot])]));
    expect([row.online, row.total, row.memoryMb, row.restarts]).toEqual([1, 2, 150, 3]);
    expect(row.replicated).toBe(false);
  });

  it('keeps a stable key per app and server', () => {
    const rows = buildFleetRows(pivotByApp([server('a', [app('r1')])]));
    expect(rows[0].key).toBe(buildFleetRows(pivotByApp([server('a', [app('r9')])]))[0].key);
  });
});

describe('describeFleet', () => {
  it('flags unhealthy replicas even when every release matches', () => {
    const failures: Partial<AppSnapshot>[] = [
      { health: { status: 'fail', httpCode: 503, responseMs: 30 } },
      { error: 'PM2 unavailable' },
      { processes: [] },
      { processes: [proc(), proc({ status: 'errored' })] },
    ];
    for (const failure of failures) {
      const [fleet] = pivotByApp([server('a', [app('r1')]), server('b', [app('r1', failure)])]);
      expect(describeFleet(fleet).tone).toBe('bad');
      expect(describeFleet(fleet).text).toContain('b:');
    }
  });

  it('checks Caddy instead of expecting processes for a static site', () => {
    const site = app('r1', { appType: 'frontend', processes: [] });
    expect(describeFleet(pivotByApp([server('a', [site])])[0]).tone).toBe('ok');
    site.caddy = { serviceActive: false, total: 0, ok2xx: 0, err4xx: 0, err5xx: 0, recent: [] };
    expect(describeFleet(pivotByApp([server('a', [site])])[0]).text).toContain('Caddy inactive');
  });

  it('names unreachable replicas first, then a split roll, then a converged fleet', () => {
    const down = server('b', [], { error: 'x', plannedApps: [{ app: 'api', appType: 'backend' }] });
    expect(describeFleet(pivotByApp([server('a', [app('r1')]), down])[0]).tone).toBe('bad');
    expect(describeFleet(pivotByApp([server('a', [app('r2')]), server('b', [app('r1')])])[0]).text).toMatch(/split across 2 releases/);
    expect(describeFleet(pivotByApp([server('a', [app('r1')]), server('b', [app('r1')])])[0])).toEqual({
      tone: 'ok', text: 'converged on r1',
    });
  });

  it('names every problem, not just the worst', () => {
    const down = server('c', [], { error: 'x', plannedApps: [{ app: 'api', appType: 'backend' }] });
    const verdict = describeFleet(pivotByApp([server('a', [app('r2')]), server('b', [app('r1')]), down])[0]);
    expect(verdict.tone).toBe('bad');
    expect(verdict.text).toMatch(/unreachable: c · split across 2 releases/);
  });

  it('warns about a replica with no release', () => {
    expect(describeFleet(pivotByApp([server('a', [app('r1')]), server('b', [app(null)])])[0]).tone).toBe('warn');
  });
});

describe('toMetricsSnapshot', () => {
  it('flattens host facts and app facts into the shape the panels take', () => {
    const s = server('a', [app('r1')], { deployLock: { lockedAt: 'now', ageSeconds: 5 } });
    const flat = toMetricsSnapshot(s, s.apps[0]);
    expect(flat.deployLock?.ageSeconds).toBe(5);
    expect(flat.processes).toHaveLength(1);
    expect(flat.currentRelease).toContain('r1');
  });
});

describe('describeEvent', () => {
  it('names the server so a fleet event is attributable', () => {
    expect(describeEvent({ kind: 'health-failing', at: '', server: 'b', app: 'api', streak: 3 }).text).toContain('api on b');
    expect(describeEvent({ kind: 'server-unreachable', at: '', server: 'b', message: 'timeout' }).tone).toBe('bad');
    expect(describeEvent({ kind: 'notice', at: '', message: 'hi' })).toEqual({ tone: 'info', text: 'hi' });
  });
});

// ── Log view reducer ──────────────────────────────────────────────

const facets = { servers: ['a', 'b'], apps: ['api', 'site'], processes: ['api-web', 'api-worker'] };
const liveLines = [{ id: 1 }, { id: 2 }] as LogLine[];

describe('logViewReducer', () => {
  const reduce = (state: LogViewState, ...actions: Parameters<typeof logViewReducer>[1][]) =>
    actions.reduce(logViewReducer, state);

  it('resets app and process when the server changes, and process when the app changes', () => {
    let state = reduce(INITIAL_LOG_VIEW, { type: 'cycle', dimension: 'app', direction: 1, facets });
    state = reduce(state, { type: 'cycle', dimension: 'process', direction: 1, facets });
    expect(state.filter).toMatchObject({ app: 'api', process: 'api-web' });

    const app = reduce(state, { type: 'cycle', dimension: 'app', direction: 1, facets });
    expect(app.filter).toMatchObject({ app: 'site', process: null });

    const srv = reduce(state, { type: 'cycle', dimension: 'server', direction: 1, facets });
    expect(srv.filter).toMatchObject({ server: 'a', app: null, process: null });
  });

  it('builds a query while typing and drops it on cancel but keeps it on commit', () => {
    let state = reduce(INITIAL_LOG_VIEW, { type: 'start-search' }, { type: 'type', text: 'ti' }, { type: 'type', text: 'me' });
    expect(state).toMatchObject({ typing: true, filter: { query: 'time' } });
    state = reduce(state, { type: 'backspace' });
    expect(state.filter.query).toBe('tim');
    expect(reduce(state, { type: 'commit-search' })).toMatchObject({ typing: false, filter: { query: 'tim' } });
    expect(reduce(state, { type: 'cancel-search' })).toMatchObject({ typing: false, filter: { query: '' } });
  });

  it('clears filters but keeps the chosen mode', () => {
    const state = reduce(INITIAL_LOG_VIEW, { type: 'toggle-mode' }, { type: 'cycle-level' }, { type: 'cycle', dimension: 'server', direction: 1, facets });
    const cleared = reduce(state, { type: 'clear-filters' });
    expect(cleared.filter).toMatchObject({ server: null, minLevel: null, mode: 'dim' });
  });

  it('freezes on the first scroll up and clamps the offset', () => {
    let state = reduce(INITIAL_LOG_VIEW, { type: 'scroll', delta: 1, live: liveLines, max: 3 });
    expect(state.frozen).toBe(liveLines);
    expect(state.offset).toBe(1);
    state = reduce(state, { type: 'scroll', delta: 10, live: liveLines, max: 3 });
    expect(state.offset).toBe(3);
    state = reduce(state, { type: 'scroll', delta: -10, live: liveLines, max: 3 });
    expect(state.offset).toBe(0);
    expect(state.frozen).toBe(liveLines);
  });

  it('ignores scrolling down while following', () => {
    expect(reduce(INITIAL_LOG_VIEW, { type: 'scroll', delta: -1, live: liveLines, max: 3 })).toBe(INITIAL_LOG_VIEW);
  });

  it('toggles pause and resumes at the tail', () => {
    const paused = reduce(INITIAL_LOG_VIEW, { type: 'toggle-pause', live: liveLines });
    expect(paused.frozen).toBe(liveLines);
    expect(reduce(paused, { type: 'toggle-pause', live: liveLines }).frozen).toBeNull();
    expect(reduce({ ...paused, offset: 2 }, { type: 'resume' })).toMatchObject({ frozen: null, offset: 0 });
  });

  it('enters scoped to what was being looked at', () => {
    const state = reduce(INITIAL_LOG_VIEW, { type: 'start-search' }, { type: 'type', text: 'x' }, { type: 'enter', server: 'b', app: 'api' });
    expect(state).toMatchObject({ typing: false, frozen: null, filter: { server: 'b', app: 'api', query: '' } });
  });
});

describe('sourceLabel', () => {
  const line = { server: 'b', app: 'api', process: 'api-web' } as LogLine;

  it('shows only the parts that vary on screen', () => {
    expect(sourceLabel(line, true, true)).toBe('b api:web');
    expect(sourceLabel(line, true, false)).toBe('b:web');
    expect(sourceLabel(line, false, false)).toBe('web');
  });

  it('omits a process that is just the app, or unknown', () => {
    expect(sourceLabel({ ...line, process: 'api' } as LogLine, true, true)).toBe('b api');
    expect(sourceLabel({ ...line, process: null } as LogLine, true, true)).toBe('b api');
    expect(sourceLabel({ ...line, process: null } as LogLine, false, false)).toBe('');
  });
});

describe('fitColumns', () => {
  const columns: Column[] = [
    { key: 'name', header: 'NAME', width: 20 },
    { key: 'status', header: 'STATUS', width: 10 },
    { key: 'mem', header: 'MEM', width: 10, drop: 1 },
    { key: 'restarts', header: '↻', width: 5, drop: 2 },
  ];
  const keys = (cols: Column[]) => cols.map((c) => c.key);

  it('keeps everything when it fits', () => {
    expect(keys(fitColumns(columns, 45))).toEqual(['name', 'status', 'mem', 'restarts']);
  });

  it('drops the highest priority number first, only as far as needed', () => {
    expect(keys(fitColumns(columns, 44))).toEqual(['name', 'status', 'mem']);
    expect(keys(fitColumns(columns, 39))).toEqual(['name', 'status']);
  });

  it('counts the reserved gutter', () => {
    expect(keys(fitColumns(columns, 45, 4))).toEqual(['name', 'status', 'mem']);
  });

  it('narrows the first column when even the essentials do not fit, down to a floor', () => {
    expect(fitColumns(columns, 24)[0].width).toBe(14);
    expect(fitColumns(columns, 5)[0].width).toBe(8);
  });
});

describe('fleet presentation', () => {
  it('keeps identity and condition visible when columns and rows are limited', () => {
    const fleets = pivotByApp([server('east', [app('r1')]), server('west', [app('r2', { processes: [] })])]);
    const rows = buildFleetRows(fleets);
    for (const width of [40, 80, 125]) {
      const output = renderToString(createElement(AppsPanel, {
        width, fleets, rows, selectedKey: rows[1].key, height: 1, serverCount: 2,
      }), { columns: width });
      expect(output).toMatch(/api\s+west\s+Degraded/);
      expect(output).not.toContain('east');
      expect(output.split('\n')).toHaveLength(4);
      if (width >= 80) {
        expect(output).toContain('1 split');
      }
    }
  });

  it('shows the final server page with its range and the overall outage count', () => {
    const servers = [server('east', [], { error: 'timeout' }), server('west', []), server('north', [])];
    const output = renderToString(createElement(ServersPanel, { width: 80, servers, expected: 3, offset: 2, limit: 2 }));
    expect(output).toContain('3–3 of 3');
    expect(output).toContain('1 down');
    expect(output).toContain('north');
    expect(output).not.toContain('west');
  });

  it('separates poll timeouts from genuinely unreachable apps on every affected row', () => {
    const healthy = server('ok', [app('r1')]);
    const timedOut = server('timed', [], {
      error: 'Command timed out after 15000ms',
      plannedApps: [{ app: 'api', appType: 'backend' }, { app: 'web', appType: 'frontend' }],
    });
    const refused = server('down', [], {
      error: 'ssh: connect to host down port 22: Connection refused',
      plannedApps: [{ app: 'api', appType: 'backend' }],
    });
    const fleets = pivotByApp([healthy, timedOut, refused]);
    const rows = buildFleetRows(fleets);
    const servers = [healthy, timedOut, refused];
    const output = renderToString(createElement(AppsPanel, {
      width: 100, fleets, rows, selectedKey: null, height: 6, serverCount: 3, servers,
    }));
    expect(output.match(/Timed out/g)).toHaveLength(2);
    expect(output).toContain('Unreachable');
    expect(output).toContain('2 timed out');
    expect(output).toContain('1 down');
    expect(output).toContain('1 up');
    expect(output).not.toContain('3 down');
  });

  it('separates poll timeouts from unreachable hosts in the servers panel', () => {
    const servers = [
      server('east', [], { error: 'Command timed out after 15000ms' }),
      server('west', [], { error: 'ssh: connect to host west port 22: Connection refused' }),
      server('north', []),
    ];
    const output = renderToString(createElement(ServersPanel, { width: 80, servers, expected: 3, offset: 0, limit: 3 }));
    expect(output).toContain('1 timed out');
    expect(output).toContain('1 down');
    expect(output).not.toContain('2 down');
    expect(output).toContain('Timed out');
    expect(output).not.toContain('Command timed out');
    expect(output).toContain('Connection refused');
  });
});
