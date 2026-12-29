import { drawSparkline, split, type Frame, type Rect, type StyleInput } from '../../../vendor/tui.js';
import type { ServerSnapshot } from '../../../domain/observe/snapshot.js';
import { systemCpuPercent, type CaddyInfo, type ProcessInfo, type ReleaseRecord } from '../../../domain/observe/types.js';
import type { MetricsHistory } from '../../../services/observe/history.js';
import { formatBytes, formatUptime } from '../charts.js';
import { drawEnds, drawGauge, drawPanel, drawSpans, drawTable, span, type Column, type Hit, type Row, type Span, type Spans } from '../draw.js';
import { accessoryState, type FleetRow } from '../fleet-model.js';
import { glyph, processTone, style } from '../theme.js';

const PROCESS_COLUMNS: Column[] = [
  { key: 'name', header: 'PROCESS', width: 24 },
  { key: 'status', header: 'STATUS', width: 10 },
  { key: 'cpu', header: 'CPU', width: 6, align: 'right' },
  { key: 'mem', header: 'MEM', width: 9, align: 'right', drop: 1 },
  { key: 'up', header: 'UPTIME', width: 11, align: 'right', drop: 2 },
  { key: 'restarts', header: 'RESTARTS', width: 8, align: 'right', drop: 3 },
];

function uptimeOf(process: ProcessInfo, now: number): string {
  if (process.status !== 'online' || process.uptime <= 0) {
    return '—';
  }
  return formatUptime(Math.max(0, Math.floor((now - process.uptime) / 1000)));
}

function modeOf(process: ProcessInfo): string {
  if (process.execMode === 'cluster' || process.execMode === 'threads') {
    return `${process.execMode} ×${process.instances}`;
  }
  if (process.execMode === 'fork') {
    return 'fork';
  }
  return process.supervisor === 'systemd' ? 'systemd' : '';
}

/** `selected` is the index of the marked row, or -1. */
export function drawProcesses(
  frame: Frame,
  rect: Rect,
  processes: readonly ProcessInfo[],
  options: { now: number; selected?: number; hits?: Hit[]; onPress?: (index: number) => void },
): void {
  const { now, selected = -1, hits, onPress } = options;
  if (processes.length === 0) {
    drawSpans(frame, rect.x, rect.y, rect.columns, [span('No processes reported for this app.', style.muted)]);
    return;
  }
  const rows = processes.map((process, index): Row => {
    const tone = processTone(process.status);
    return {
      selected: index === selected,
      lead: [span(index === selected ? `${glyph.select} ` : '  ', style.accent), span(tone === 'ok' ? glyph.ok : glyph.down, style[tone])],
      onPress: onPress === undefined ? undefined : () => onPress(index),
      cells: {
        name: [span(process.name)],
        status: [span(process.status, style[tone])],
        cpu: [span(`${process.cpu.toFixed(0)}%`)],
        mem: [span(formatBytes(process.memory))],
        up: [span(uptimeOf(process, now), style.muted)],
        restarts: [span(String(process.restarts), process.restarts > 0 ? style.warn : style.muted)],
      },
    };
  });
  drawTable(frame, rect, { columns: PROCESS_COLUMNS, rows, gutter: 4, hits });
}

/** The facts that do not fit a table row, for the selected process only. */
function processFacts(process: ProcessInfo): Spans {
  const facts = [
    `pid ${process.pid ?? '—'}`,
    modeOf(process),
    process.nodeVersion === undefined ? '' : `node ${process.nodeVersion}`,
    process.pm2Name === process.name ? '' : process.pm2Name,
  ].filter((fact) => fact !== '');
  const spans: Span[] = [span(facts.join(`  ${glyph.sep}  `), style.muted)];
  if (process.unstableRestarts > 0) {
    spans.push(span(`  ${glyph.sep}  ${process.unstableRestarts} unstable restarts`, style.warn));
  }
  if (process.status !== 'online' && process.exitCode !== null) {
    spans.push(span(`  ${glyph.sep}  exit ${process.exitCode}`, style.bad));
  }
  return spans;
}

interface Trend {
  label: string;
  value: string;
  values: readonly number[];
  look: StyleInput;
  /** Top of the chart when the readings are all below it, so a quiet app does not look busy. */
  floor: number;
}

/** What is worth charting for one replica, newest reading last. */
export function trendsOf(row: FleetRow, history: MetricsHistory): Trend[] {
  const trends: Trend[] = [];
  if (row.health !== undefined) {
    const ok = row.health.status === 'ok';
    trends.push({
      label: 'Response time',
      value: ok ? `${row.health.responseMs} ms` : `failing (${row.health.httpCode || 'no response'})`,
      values: history.responseMs,
      look: ok ? style.info : style.bad,
      floor: 50,
    });
  }
  if (row.appType === 'backend') {
    const average = (values: readonly number[]): number => values[values.length - 1] ?? 0;
    trends.push(
      { label: 'CPU per process', value: `${average(history.cpu).toFixed(0)}%`, values: history.cpu, look: style.info, floor: 10 },
      { label: 'Memory per process', value: formatBytes(average(history.memory)), values: history.memory, look: style.info, floor: 1 },
    );
  }
  return trends;
}

/** A label, the current reading and the readings since the dashboard opened, one column per poll. */
export function drawTrend(frame: Frame, rect: Rect, trend: Trend): void {
  if (rect.rows < 2) {
    return;
  }
  drawEnds(frame, rect, [span(trend.label, style.muted)], [span(trend.value, style.bold)]);
  drawTrendBars(frame, { ...rect, y: rect.y + 1, rows: rect.rows - 1 }, trend);
}

/** Only the readings, for a panel that already names them. */
export function drawTrendBars(frame: Frame, rect: Rect, trend: Trend): void {
  const shown = trend.values.slice(-rect.columns);
  drawSparkline(frame, rect, shown, { max: Math.max(trend.floor, ...shown) * 1.1, style: trend.look });
}

function requestStyle(status: number): StyleInput {
  if (status >= 500) {
    return style.bad;
  }
  return status >= 400 ? style.warn : style.ok;
}

/** A static site has no process to show, so it shows what Caddy served. */
export function drawSite(frame: Frame, rect: Rect, caddy: CaddyInfo | undefined): void {
  const line = (y: number, spans: Spans): void => {
    if (y < rect.y + rect.rows) {
      drawSpans(frame, rect.x, y, rect.columns, spans);
    }
  };
  if (caddy === undefined) {
    line(rect.y, [span('No data from Caddy yet.', style.muted)]);
    return;
  }
  line(rect.y, [
    span(`${caddy.serviceActive ? glyph.ok : glyph.down} Caddy ${caddy.serviceActive ? 'active' : 'inactive'}`, caddy.serviceActive ? style.ok : style.bad),
    span(`   last ${caddy.total} requests   `, style.muted),
    span(`2xx ${caddy.ok2xx}`, style.ok),
    span(`   4xx ${caddy.err4xx}`, caddy.err4xx > 0 ? style.warn : style.muted),
    span(`   5xx ${caddy.err5xx}`, caddy.err5xx > 0 ? style.bad : style.muted),
  ]);
  caddy.recent.forEach((request, index) => {
    line(rect.y + 2 + index, [
      span(`${request.status}  `, requestStyle(request.status)),
      span(`${request.method.padEnd(6)}${`${request.ms}ms`.padStart(8)}  `, style.muted),
      span(request.uri),
    ]);
  });
}

const RELEASE_COLUMNS: Column[] = [
  { key: 'release', header: 'RELEASE', width: 24 },
  { key: 'status', header: 'STATUS', width: 9 },
  { key: 'took', header: 'TOOK', width: 7, align: 'right', drop: 2 },
  { key: 'commit', header: 'COMMIT', width: 8, drop: 1 },
  { key: 'tag', header: '', width: 9 },
];

export interface ReplicaView {
  row: FleetRow;
  server: ServerSnapshot;
  history: MetricsHistory;
  /** Accessories the config puts on this server, whether or not they were reported. */
  accessoryNames: readonly string[];
  releases: readonly ReleaseRecord[];
  /** Index into processes, then releases. */
  selected: number;
  now: number;
  hits: Hit[];
  onPress: (index: number) => void;
}

/** One app on one server: processes, charts, the host, and releases. */
export function drawReplica(frame: Frame, rect: Rect, view: ReplicaView): void {
  const { row, history, releases, server } = view;
  const processes = row.snapshot?.processes ?? [];
  const trends = trendsOf(row, history);
  const chartRows = trends.length > 0 && rect.rows >= 26 ? 7 : 0;
  const [top, charts, bottom] = split(rect, 'rows', [-1, chartRows, Math.max(1, releases.length) + 3]);
  const [main, side] = split(top, 'columns', [-1, rect.columns >= 120 ? 48 : 36]);

  if (row.appType === 'frontend') {
    drawSite(frame, drawPanel(frame, main, { title: 'Site', focused: true }), row.snapshot?.caddy);
  } else {
    const online = processes.filter((process) => process.status === 'online').length;
    const body = drawPanel(frame, main, {
      title: 'Processes',
      subtitle: processes.length === 0 ? undefined : [span(`${online}/${processes.length} online`, style.muted)],
      right: healthBadge(row),
      focused: view.selected < processes.length,
    });
    const current = processes[view.selected];
    const facts = current !== undefined && body.rows > processes.length + 1 ? 1 : 0;
    drawProcesses(frame, { ...body, rows: body.rows - facts }, processes, {
      now: view.now,
      selected: view.selected,
      hits: view.hits,
      onPress: view.onPress,
    });
    if (facts > 0 && current !== undefined) {
      drawSpans(frame, body.x, body.y + body.rows - 1, body.columns, processFacts(current));
    }
  }

  drawHost(frame, side, server, view.accessoryNames);

  if (chartRows > 0) {
    split(charts, 'columns', trends.map(() => -1)).forEach((slot, index) => {
      const trend = trends[index];
      const body = drawPanel(frame, slot, { title: trend.label, right: [span(trend.value, style.bold)] });
      drawTrendBars(frame, body, trend);
    });
  }

  drawReleases(frame, bottom, view, processes.length);
}

function healthBadge(row: FleetRow): Spans | undefined {
  if (row.health === undefined) {
    return undefined;
  }
  const ok = row.health.status === 'ok';
  return [
    span(`${ok ? glyph.ok : glyph.down} HTTP ${row.health.httpCode || 'down'}`, ok ? style.ok : style.bad),
    span(` ${row.health.responseMs}ms`, style.muted),
  ];
}

function drawHost(frame: Frame, rect: Rect, server: ServerSnapshot, accessoryNames: readonly string[]): void {
  const { system } = server;
  const body = drawPanel(frame, rect, { title: 'Host', subtitle: [span(server.server, style.muted)] });
  const wide = body.columns >= 40;
  const share = (used: number, total: number): number => (total > 0 ? used / total : 0);
  const at = (index: number): Rect => ({ ...body, y: body.y + index, rows: index < body.rows ? 1 : 0 });
  const note = (value: string): Spans => (wide ? [span(value, style.muted)] : []);
  drawGauge(frame, at(0), 'CPU', systemCpuPercent(system), note(`load ${system.load1.toFixed(2)}`));
  drawGauge(frame, at(1), 'MEM', share(system.usedMem, system.totalMem), note(`of ${formatBytes(system.totalMem)}`));
  drawGauge(frame, at(2), 'DISK', share(system.usedDisk, system.totalDisk), note(`of ${formatBytes(system.totalDisk * 1024)}`));
  const line = (index: number, spans: Spans): void => {
    if (index < body.rows) {
      drawSpans(frame, body.x, body.y + index, body.columns, spans);
    }
  };
  line(3, [span(`up ${formatUptime(system.uptime)} ${glyph.sep} ${system.cores} core${system.cores === 1 ? '' : 's'}`, style.muted)]);
  if (accessoryNames.length === 0) {
    return;
  }
  line(5, [span('ACCESSORIES', style.muted)]);
  accessoryNames.forEach((name, index) => {
    const { tone, text } = accessoryState(server, name);
    line(6 + index, [
      span(`${tone === 'ok' ? glyph.ok : tone === 'muted' ? glyph.unknown : glyph.down} `, style[tone]),
      span(`${name}  `),
      span(text, tone === 'ok' ? style.muted : style[tone]),
    ]);
  });
}

function drawReleases(frame: Frame, rect: Rect, view: ReplicaView, offset: number): void {
  const { row, releases, selected } = view;
  const body = drawPanel(frame, rect, {
    title: 'Releases',
    subtitle: [span(row.release === null ? 'none deployed' : `current ${row.release}`, style.muted)],
    right: row.replicated ? [span('roll back a fleet with shipnode rollback', style.muted)] : undefined,
    focused: releases.length > 0 && selected >= offset,
  });
  if (releases.length === 0) {
    drawSpans(frame, body.x, body.y, body.columns, [span('No releases recorded.', style.muted)]);
    return;
  }
  const rows = releases.map((release, index): Row => {
    const ok = release.status === 'success';
    const marked = offset + index === selected;
    return {
      selected: marked,
      lead: [span(marked ? glyph.select : ' ', style.accent)],
      onPress: () => view.onPress(offset + index),
      cells: {
        release: [span(release.timestamp)],
        status: [span(ok ? '✓ ok' : '✗ failed', ok ? style.ok : style.bad)],
        took: [span(release.duration > 0 ? `${release.duration}s` : '—', style.muted)],
        commit: [span(release.gitCommit?.slice(0, 7) ?? '—', style.muted)],
        tag: release.timestamp === row.release ? [span('current', style.accent)] : [],
      },
    };
  });
  drawTable(frame, body, { columns: RELEASE_COLUMNS, rows, gutter: 2, hits: view.hits });
}
