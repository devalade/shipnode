import { split, type Frame, type Rect } from '../../../vendor/tui.js';
import type { FleetView, ServerSnapshot } from '../../../domain/observe/snapshot.js';
import { systemCpuPercent } from '../../../domain/observe/types.js';
import type { MetricsHistory } from '../../../services/observe/history.js';
import { formatBytes, formatUptime } from '../charts.js';
import {
  drawGauge,
  drawPanel,
  drawSpans,
  drawTable,
  PANEL_EDGES,
  span,
  windowAround,
  type Column,
  type Hit,
  type Row,
  type Span,
  type Spans,
} from '../draw.js';
import { accessoryState, describeFleet, isTimeoutError, replicaStatus, type FleetRow } from '../fleet-model.js';
import { glyph, style } from '../theme.js';
import { drawProcesses, drawSite, drawTrend, trendsOf } from './replica.js';

const APP_COLUMNS: Column[] = [
  { key: 'app', header: 'APP', width: 20 },
  { key: 'server', header: 'SERVER', width: 18 },
  { key: 'status', header: 'STATUS', width: 11 },
  { key: 'health', header: 'HTTP', width: 13, drop: 1 },
  { key: 'procs', header: 'PROCS', width: 6, align: 'right', drop: 3 },
  { key: 'release', header: 'RELEASE', width: 24, drop: 2 },
  { key: 'cpu', header: 'CPU', width: 6, align: 'right', drop: 4 },
  { key: 'mem', header: 'MEM', width: 9, align: 'right', drop: 5 },
  { key: 'restarts', header: 'RESTARTS', width: 8, align: 'right', drop: 6 },
];

export interface OverviewView {
  fleets: readonly FleetView[];
  rows: readonly FleetRow[];
  selectedKey: string | null;
  servers: readonly ServerSnapshot[];
  /** Servers in the config, some of which may not have answered yet. */
  serverCount: number;
  /** Accessories the config puts on a server. */
  accessoryNames: (server: string) => readonly string[];
  /** First server card shown, as asked for; clamped to what exists. */
  serverPage: number;
  history: (row: FleetRow) => MetricsHistory;
  now: number;
  hits: Hit[];
  onPress: (key: string) => void;
}

/** Edges, then CPU, MEM and DISK. A line of accessories follows when there are any. */
const CARD_ROWS = 3 + PANEL_EDGES;
const CARD_COLUMNS = 26;
/** Below this the selected replica's side panel would squeeze the table. */
const SIDE_FROM = 124;

export function serversPerPage(columns: number): number {
  return Math.max(1, Math.floor(columns / CARD_COLUMNS));
}

/** Every app on every server, the servers under them, and the selected replica when there is room. */
export function drawOverview(frame: Frame, rect: Rect, view: OverviewView): void {
  const accessories = view.servers.some((server) => view.accessoryNames(server.server).length > 0);
  const [cards, main] = split(rect, 'rows', [CARD_ROWS + (accessories ? 1 : 0), -1]);
  drawServers(frame, cards, view);
  const selected = view.rows.find((row) => row.key === view.selectedKey);
  if (rect.columns < SIDE_FROM || selected === undefined) {
    drawApps(frame, main, view);
    return;
  }
  const [apps, side] = split(main, 'columns', [-1, Math.min(64, Math.floor(rect.columns * 0.38))]);
  drawApps(frame, apps, view);
  drawPreview(frame, side, selected, view);
}

export function drawServers(
  frame: Frame,
  rect: Rect,
  view: Pick<OverviewView, 'servers' | 'serverCount' | 'serverPage' | 'accessoryNames'>,
): void {
  const { servers, serverCount } = view;
  if (servers.length === 0) {
    const body = drawPanel(frame, rect, { title: 'Servers' });
    drawSpans(frame, body.x, body.y, body.columns, [
      span(`Waiting for the first answer from ${serverCount} server${serverCount === 1 ? '' : 's'}…`, style.muted),
    ]);
    return;
  }
  const perPage = serversPerPage(rect.columns);
  const page = Math.min(view.serverPage, Math.max(0, Math.ceil(servers.length / perPage) - 1));
  const shown = servers.slice(page * perPage, (page + 1) * perPage);
  // Every page has cards of one size, so paging does not move them.
  const slots = split(rect, 'columns', Array.from({ length: Math.min(perPage, servers.length) }, () => -1));
  shown.forEach((server, index) => {
    const more = servers.length > perPage && index === shown.length - 1;
    drawServer(frame, slots[index], server, view.accessoryNames(server.server), more ? `← → ${page * perPage + index + 1}/${servers.length}` : undefined);
  });
}

function drawServer(frame: Frame, rect: Rect, server: ServerSnapshot, accessoryNames: readonly string[], pageNote: string | undefined): void {
  const paging = pageNote === undefined ? undefined : [span(pageNote, style.muted)];
  if (server.error !== undefined) {
    const timedOut = isTimeoutError(server.error);
    const body = drawPanel(frame, rect, { title: server.server, right: paging });
    drawSpans(frame, body.x, body.y, body.columns, [
      span(timedOut ? `${glyph.degraded} Timed out` : `${glyph.down} Unreachable`, timedOut ? style.warn : style.bad),
    ]);
    if (!timedOut) {
      drawSpans(frame, body.x, body.y + 1, body.columns, [span(server.error, style.muted)]);
    }
    return;
  }
  const { system, deployLock } = server;
  const share = (used: number, total: number): number => (total > 0 ? used / total : 0);
  const body = drawPanel(frame, rect, {
    title: server.server,
    // A held lock matters more than uptime, so it takes that place.
    right: paging ?? (deployLock === null ? [span(`up ${formatUptime(system.uptime).split(' ').slice(0, 2).join(' ')}`, style.muted)] : [span(`lock ${deployLock.ageSeconds}s`, style.warn)]),
  });
  drawGauge(frame, body, 'CPU', systemCpuPercent(system));
  drawGauge(frame, { ...body, y: body.y + 1 }, 'MEM', share(system.usedMem, system.totalMem));
  drawGauge(frame, { ...body, y: body.y + 2 }, 'DISK', share(system.usedDisk, system.totalDisk));
  if (body.rows > 3 && accessoryNames.length > 0) {
    // Trouble first: a narrow card cuts the end of the line.
    const states = accessoryNames
      .map((name) => ({ name, ...accessoryState(server, name) }))
      .sort((a, b) => Number(a.tone === 'ok') - Number(b.tone === 'ok'));
    drawSpans(frame, body.x, body.y + 3, body.columns, states.flatMap(({ name, tone }) => [
      span(`${tone === 'ok' ? glyph.ok : glyph.down} `, style[tone]),
      span(`${name}  `, tone === 'bad' ? style.bad : style.muted),
    ]));
  }
}

export function drawApps(
  frame: Frame,
  rect: Rect,
  view: Pick<OverviewView, 'fleets' | 'rows' | 'servers' | 'selectedKey' | 'serverCount' | 'hits' | 'onPress'>,
): void {
  const { rows, fleets } = view;
  const slow = new Set(view.servers.filter((server) => isTimeoutError(server.error)).map((server) => server.server));
  const timedOut = (row: FleetRow): boolean => !row.reachable && slow.has(row.server);

  const late = rows.filter(timedOut).length;
  const down = rows.filter((row) => !row.reachable).length - late;
  const flagged = rows.filter((row) => row.reachable && replicaStatus(row).tone !== 'ok').length;
  const splitFleets = fleets.filter((fleet) => fleet.convergence.releases.length > 1).length;
  const at = Math.max(0, rows.findIndex((row) => row.key === view.selectedKey));
  const { start, end } = windowAround(rows.length, at, rect.rows - PANEL_EDGES - 1);
  const summary: Span[] = [span(`${rows.length - late - down - flagged} up`, style.ok)];
  const count = (value: number, label: string, look: Span['style']): void => {
    if (value > 0) {
      summary.push(span(`  ${value} ${label}`, look));
    }
  };
  count(flagged, 'flagged', style.warn);
  count(late, 'timed out', style.warn);
  count(down, 'down', style.bad);
  count(splitFleets, 'split', style.bad);

  const hidden = [start > 0 ? `↑${start}` : '', end < rows.length ? `↓${rows.length - end}` : ''].filter((part) => part !== '');
  const body = drawPanel(frame, rect, {
    title: 'Apps',
    subtitle: rows.length === 0 ? undefined : summary,
    right: hidden.length === 0 ? undefined : [span(hidden.join(' '), style.muted)],
    focused: true,
  });
  if (rows.length === 0) {
    const text = view.servers.length === 0 ? `Connecting to ${view.serverCount} server${view.serverCount === 1 ? '' : 's'}…` : 'No app runs on these servers.';
    drawSpans(frame, body.x, body.y, body.columns, [span(text, style.muted)]);
    return;
  }
  drawTable(frame, body, {
    columns: APP_COLUMNS,
    gutter: 4,
    hits: view.hits,
    rows: rows.slice(start, end).map((row) => appRow(row, row.key === view.selectedKey, timedOut(row), () => view.onPress(row.key))),
  });
}

function appRow(row: FleetRow, selected: boolean, timedOut: boolean, onPress: () => void): Row {
  const status = replicaStatus(row, timedOut);
  const dot = status.tone === 'ok' ? glyph.ok : row.reachable || timedOut ? glyph.degraded : glyph.down;
  const cells: Record<string, Spans> = {
    app: [span(row.app)],
    server: [span(row.server)],
    status: [span(status.label, style[status.tone])],
  };
  const none = [span('—', style.muted)];
  if (row.reachable && row.error === undefined) {
    const backend = row.appType === 'backend';
    cells.release = row.release === null ? [span('none', style.warn)] : [span(row.release, row.releaseState === 'behind' ? style.bad : undefined)];
    cells.procs = backend
      ? [span(`${row.online}/${row.total}`, row.total > 0 && row.online === row.total ? undefined : style.bad)]
      : [span('static', style.muted)];
    cells.cpu = backend ? [span(`${row.cpu.toFixed(0)}%`)] : none;
    cells.mem = backend ? [span(formatBytes(row.memoryMb))] : none;
    cells.restarts = backend ? [span(String(row.restarts), row.restarts > 0 ? style.warn : style.muted)] : none;
    cells.health =
      row.health === undefined
        ? none
        : [
            span(row.health.httpCode === 0 ? 'down' : String(row.health.httpCode), row.health.status === 'ok' ? style.ok : style.bad),
            span(` ${row.health.responseMs}ms`, style.muted),
          ];
  }
  return {
    selected,
    onPress,
    lead: [span(selected ? `${glyph.select} ` : '  ', style.accent), span(dot, style[status.tone])],
    cells,
  };
}

/** The selected replica beside the table: what is wrong, its charts, its processes. */
function drawPreview(frame: Frame, rect: Rect, row: FleetRow, view: OverviewView): void {
  const server = view.servers.find((candidate) => candidate.server === row.server);
  const status = replicaStatus(row, isTimeoutError(server?.error));
  const body = drawPanel(frame, rect, {
    title: row.app,
    subtitle: [span(`on ${row.server}`, style.muted)],
    right: [span(status.label, style[status.tone])],
  });
  let y = body.y;
  const line = (spans: Spans): void => {
    if (y < body.y + body.rows) {
      drawSpans(frame, body.x, y, body.columns, spans);
    }
    y += 1;
  };
  if (!row.reachable) {
    line([span(server?.error ?? 'The last poll could not reach this server.', style.bad)]);
    line([span('Polling continues; this updates when it answers.', style.muted)]);
    return;
  }
  line([span('Release  ', style.muted), span(row.release ?? 'none')]);
  const fleet = view.fleets.find((candidate) => candidate.app === row.app);
  if (fleet !== undefined && row.replicated) {
    const headline = describeFleet(fleet);
    line([span('Fleet    ', style.muted), span(headline.text, headline.tone === 'ok' ? undefined : style[headline.tone])]);
  } else if (status.reason !== undefined) {
    line([span('Problem  ', style.muted), span(status.reason, style[status.tone])]);
  }
  y += 1;

  const processes = row.snapshot?.processes ?? [];
  const trends = trendsOf(row, view.history(row));
  // The processes keep their lines; the charts share what is left, up to a height that still reads.
  const listRows = row.appType === 'frontend' ? 8 : processes.length + 1;
  const room = body.y + body.rows - y - listRows;
  const height = trends.length === 0 ? 0 : Math.min(6, Math.floor(room / trends.length) - 1);
  if (height >= 2) {
    for (const trend of trends) {
      drawTrend(frame, { x: body.x, y, columns: body.columns, rows: height }, trend);
      y += height + 1;
    }
  }
  const rest: Rect = { x: body.x, y, columns: body.columns, rows: Math.max(0, body.y + body.rows - y) };
  if (row.appType === 'frontend') {
    drawSite(frame, rest, row.snapshot?.caddy);
  } else if (rest.rows > 0) {
    drawProcesses(frame, rest, processes, { now: view.now });
  }
}
