import { split, text, type Frame, type Rect } from '../../../vendor/tui.js';
import type { MetricsHistory } from '../../../services/observe/history.js';
import { drawEnds, drawSpans, drawTable, span, windowAround, type Column, type Row, type Span } from '../../monitor/draw.js';
import { formatBytes } from '../../monitor/charts.js';
import { replicaStatus, type FleetRow } from '../../monitor/fleet-model.js';
import { glyph, type Tone } from '../../monitor/theme.js';
import { drawProcesses, drawSite } from '../../monitor/views/replica.js';
import type { CommitInfo } from '../folder.js';
import { buttonWidth, drawButtons, drawButtonsRight, drawLink, drawTabs, TALL_ROWS, type Button, type Controls, type Tab } from '../controls.js';
import type { Variable, VariableState } from '../environment.js';
import { big, bigNumber, bigWidth, card, CARD_EDGES, ink, look, mix, surface, titled, wave } from '../look.js';
import { releaseTime, timeAgo, type Deployment, type Project } from '../project.js';
import { duration, toneColor, toneDot } from './chrome.js';
import { commitsAhead, commitSpans, statusSpans } from './projects.js';

/** The name, its state and address, the buttons, and the tabs. Returns what is left of the page. */
export function drawProjectHead(
  frame: Frame,
  rect: Rect,
  controls: Controls,
  view: { project: Project; tabs: readonly Tab[]; buttons: readonly Button[]; back: () => void; visit: () => void },
): Rect {
  const { project } = view;
  const needed = view.buttons.reduce((sum, button) => sum + buttonWidth(button, true) + 1, 0);
  const wide = rect.columns >= needed + 34;
  // A narrow terminal gives the buttons a line of their own.
  const taken = wide ? drawButtonsRight(frame, controls, { ...rect, rows: TALL_ROWS }, view.buttons) + 2 : 0;
  const width = rect.columns - taken;
  const nameWidth = bigWidth(project.name);
  // The name as a headline, where there is room for one.
  const tall = wide && rect.rows >= 30 && nameWidth !== null && nameWidth <= width;
  if (tall) {
    big(frame, rect.x, rect.y, project.name, look.text);
  } else {
    const x = drawLink(frame, controls, rect.x, rect.y, 'Apps', 'back', view.back);
    drawSpans(frame, x, rect.y, width - 4, [span(' / ', ink(look.faint)), span(project.name, { bold: true })]);
  }
  const status = rect.y + (tall ? 4 : 2);
  const at = drawSpans(frame, rect.x, status, width, [...statusSpans(project.status), span('   ')]);
  const { domain } = project.app;
  if (domain !== undefined && at + domain.length + 2 <= rect.x + width) {
    drawLink(frame, controls, at, status, `${domain} ↗`, 'visit', view.visit);
  }
  if (!wide) {
    drawButtons(frame, controls, { ...rect, y: rect.y + 3, rows: 1 }, view.buttons);
  }
  const used = tall ? 6 : wide ? 4 : 5;
  drawTabs(frame, controls, rect.x, rect.y + used, view.tabs);
  return { ...rect, y: rect.y + used + 2, rows: Math.max(0, rect.rows - used - 2) };
}

const SERVER_COLUMNS: Column[] = [
  { key: 'server', header: 'SERVER', width: 26 },
  { key: 'status', header: 'STATUS', width: 11 },
  { key: 'http', header: 'ANSWERS', width: 12, drop: 1 },
  { key: 'procs', header: 'PROCESSES', width: 9, align: 'right', drop: 4 },
  { key: 'cpu', header: 'CPU', width: 5, align: 'right', drop: 2 },
  { key: 'mem', header: 'MEM', width: 9, align: 'right', drop: 3 },
];

export interface OverviewTab {
  project: Project;
  selected: FleetRow | undefined;
  commitOf: (id: string | undefined) => CommitInfo | null | undefined;
  aheadOf: (id: string | undefined) => number | null | undefined;
  historyOf: (row: FleetRow) => MetricsHistory;
  select: (row: FleetRow) => void;
  openDeployment: (deployment: Deployment) => void;
  now: number;
}


export function drawOverviewTab(frame: Frame, rect: Rect, controls: Controls, view: OverviewTab): void {
  const { project, selected } = view;
  const liveRows = project.status.reason === undefined ? 5 : 6;
  drawLive(frame, { ...rect, rows: Math.min(liveRows, rect.rows) }, view);
  let left: Rect = { ...rect, y: rect.y + liveRows, rows: rect.rows - liveRows };
  const several = project.servers.length > 1;
  const processes = selected?.snapshot?.processes.length ?? 0;
  const listRows = selected?.appType === 'frontend' ? 8 : processes + 1 + CARD_EDGES + 1;
  const serverRows = several ? Math.min(project.servers.length, 6) + 2 + CARD_EDGES : 0;
  if (selected !== undefined && selected.reachable && left.rows >= 7) {
    const chartRows = Math.max(7, Math.min(10, left.rows - listRows - serverRows));
    drawCharts(frame, { ...left, rows: chartRows }, selected, view.historyOf(selected));
    left = { ...left, y: left.y + chartRows, rows: left.rows - chartRows };
  }
  if (several && left.rows >= 4) {
    drawServers(frame, { ...left, rows: Math.min(serverRows, left.rows) }, controls, view);
    left = { ...left, y: left.y + serverRows, rows: left.rows - serverRows };
  }
  if (selected === undefined) {
    if (left.rows >= 3) {
      const body = card(frame, { ...left, rows: 3 });
      drawSpans(frame, body.x, body.y, body.columns, [span(`Connecting to ${project.servers.join(', ')}…`, ink(look.soft))]);
    }
    return;
  }
  if (left.rows < 4) {
    return;
  }
  const rows = Math.min(left.rows, selected.reachable ? listRows : 4);
  const body = titled(frame, card(frame, { ...left, rows }), selected.appType === 'frontend' ? 'Requests' : 'Processes', [span(selected.server, ink(look.faint))]);
  if (!selected.reachable) {
    drawSpans(frame, body.x, body.y, body.columns, [span('This server did not answer the last check. Retrying.', ink(look.soft))]);
  } else if (selected.appType === 'frontend') {
    drawSite(frame, body, selected.snapshot?.caddy);
  } else {
    drawProcesses(frame, body, selected.snapshot?.processes ?? [], { now: view.now });
  }
  drawRecent(frame, { ...left, y: left.y + rows, rows: left.rows - rows }, controls, view);
}

/** The deploys before this one, where the page has room to spare. */
function drawRecent(frame: Frame, rect: Rect, controls: Controls, view: OverviewTab): void {
  const { deployments } = view.project;
  if (rect.rows < CARD_EDGES + 3 || deployments.length < 2) {
    return;
  }
  const shown = Math.min(deployments.length, rect.rows - CARD_EDGES - 1);
  const body = titled(frame, card(frame, { ...rect, rows: shown + CARD_EDGES + 1 }), 'Recent deploys');
  deployments.slice(0, shown).forEach((deployment, index) => {
    const line: Rect = { x: body.x - 1, y: body.y + index, columns: body.columns + 2, rows: 1 };
    if (controls.add(`recent:${deployment.release}`, line, () => view.openDeployment(deployment))) {
      surface(frame, line, look.raised);
    }
    const live = deployment.liveOn.length > 0;
    const at = releaseTime(deployment.release);
    drawEnds(
      frame,
      { ...line, x: body.x, columns: body.columns },
      [span(live ? '◉  ' : deployment.ok ? '●  ' : '✗  ', ink(live ? look.ok : deployment.ok ? look.faint : look.bad)), ...commitSpans(deployment.commit, view.commitOf(deployment.commit)).map((part, piece) => (piece === 1 && !live ? { ...part, style: ink(look.soft) } : part))],
      [span(at === null ? deployment.release : timeAgo(at, view.now), ink(look.faint))],
    );
  });
}

function drawLive(frame: Frame, rect: Rect, view: OverviewTab): void {
  const { project } = view;
  const live = project.deployments.find((deployment) => deployment.release === project.live);
  const ahead = view.aheadOf(live?.commit);
  const note = ahead === null || ahead === undefined
    ? []
    : ahead === 0 ? [span('Your folder has no newer commit', ink(look.faint))] : [span(`↑ ${commitsAhead(ahead)}, ready to deploy`, ink(look.blue, { bold: true }))];
  const body = titled(frame, card(frame, rect), 'Live now', note);
  const lines: Span[][] = [];
  if (project.live === null) {
    const mixed = new Set(project.rows.map((row) => row.release)).size > 1;
    lines.push([span(mixed ? 'Servers are on different releases' : project.rows.length === 0 ? 'Waiting for the servers…' : 'Nothing is deployed yet.', ink(look.soft))]);
  } else {
    const at = releaseTime(project.live);
    const info = view.commitOf(live?.commit);
    const facts = [at === null ? '' : timeAgo(at, view.now), info == null ? '' : `by ${info.author}`, live === undefined ? '' : `deployed in ${duration(live.seconds)}`, project.live];
    lines.push(
      commitSpans(live?.commit, info).map((part, index) => (index === 1 ? { ...part, style: { bold: true } } : part)),
      [span(facts.filter((fact) => fact !== '').join(` ${glyph.sep} `), ink(look.faint))],
    );
  }
  if (project.status.reason !== undefined) {
    lines.push([span(`${glyph.alert} ${project.status.reason}`, ink(toneColor(project.status.tone)))]);
  }
  lines.slice(0, body.rows).forEach((line, index) => drawSpans(frame, body.x, body.y + index, body.columns, line));
}

/** One big reading with its wave, and two smaller ones beside it. */
function drawCharts(frame: Frame, rect: Rect, row: FleetRow, history: MetricsHistory): void {
  const backend = row.appType === 'backend';
  const latest = (values: readonly number[]): number => values[values.length - 1] ?? 0;
  const small = backend && rect.columns >= 70 ? Math.floor(rect.columns * 0.2) : 0;
  const [first, , cpu, , memory] = split(rect, 'columns', small === 0 ? [-1, 0, 0, 0, 0] : [-1, 1, small, 1, small]);
  const ok = row.health?.status === 'ok';
  const body = card(frame, first);
  if (row.health === undefined) {
    const under = titled(frame, body, 'Response time');
    drawSpans(frame, under.x, under.y + 1, under.columns, [span('This app has no health check.', ink(look.faint))]);
  } else {
    const under = titled(frame, body, 'Response time', [span(ok ? `${row.health.httpCode} OK` : `${row.health.httpCode || 'no response'}`, ink(ok ? look.ok : look.bad))]);
    if (ok) {
      bigNumber(frame, under.x, under.y + 1, String(row.health.responseMs), 'ms');
    } else {
      drawSpans(frame, under.x, under.y + 1, 14, [span('failing', ink(look.bad, { bold: true }))]);
    }
    wave(frame, { ...under, x: under.x + 17, columns: Math.max(0, under.columns - 17) }, history.responseMs, { color: ok ? look.blue : look.bad, floor: 8 });
  }
  if (small === 0) {
    return;
  }
  const memoryText = formatBytes(latest(history.memory)).split(' ');
  ([
    [cpu, 'CPU', latest(history.cpu).toFixed(0), '%', history.cpu, 10],
    [memory, 'Memory', memoryText[0], memoryText[1], history.memory, 1],
  ] as const).forEach(([slot, title, value, unit, values, floor]) => {
    const under = titled(frame, card(frame, slot), title, [span(value), span(` ${unit}`, ink(look.faint))]);
    wave(frame, { ...under, y: under.y + 1, rows: under.rows - 1 }, values, { color: look.blue, floor });
  });
}

function drawServers(frame: Frame, rect: Rect, controls: Controls, view: OverviewTab): void {
  const { project, selected } = view;
  const body = titled(frame, card(frame, rect), 'Servers');
  const at = project.rows.findIndex((row) => row.key === selected?.key);
  const { start, end } = windowAround(project.rows.length, Math.max(0, at), body.rows - 1);
  drawTable(frame, body, {
    columns: SERVER_COLUMNS,
    gutter: 3,
    rows: project.rows.slice(start, end).map((row, index) => {
      const line: Rect = { x: body.x - 1, y: body.y + 1 + index, columns: body.columns + 2, rows: 1 };
      const active = controls.add(`server:${row.server}`, line, () => view.select(row));
      if (active || row.key === selected?.key) {
        surface(frame, line, look.raised);
      }
      return serverRow(row);
    }),
  });
}

function serverRow(row: FleetRow): Row {
  const status = replicaStatus(row);
  const backend = row.appType === 'backend' && row.reachable;
  return {
    lead: [span(toneDot(status.tone), ink(toneColor(status.tone)))],
    cells: {
      server: [span(row.server)],
      status: [span(status.label, ink(toneColor(status.tone)))],
      http: row.health === undefined
        ? [span('—', ink(look.faint))]
        : [span(String(row.health.httpCode || 'down'), ink(row.health.status === 'ok' ? look.ok : look.bad)), span(` ${row.health.responseMs} ms`, ink(look.soft))],
      procs: backend ? [span(`${row.online}/${row.total}`)] : [],
      cpu: backend ? [span(`${row.cpu.toFixed(0)}%`)] : [],
      mem: backend ? [span(formatBytes(row.memoryMb))] : [],
    },
  };
}

export interface DeploymentsTab {
  project: Project;
  selected: string | null;
  commitOf: (id: string | undefined) => CommitInfo | null | undefined;
  refusal: (deployment: Deployment) => string | null;
  select: (deployment: Deployment) => void;
  rollback: (deployment: Deployment) => void;
  busy: boolean;
  now: number;
}

const ROLLBACK_LABEL = 'Roll back to this';
/** The open deployment takes this many more rows. */
const OPEN_ROWS = 2;

/** A line through time, newest first. The open one says what can be done with it. */
export function drawDeploymentsTab(frame: Frame, rect: Rect, controls: Controls, view: DeploymentsTab): void {
  const { project } = view;
  const { deployments } = project;
  if (deployments.length === 0) {
    const body = card(frame, { ...rect, rows: Math.min(3, rect.rows) });
    drawSpans(frame, body.x, body.y, body.columns, [span(project.rows.length === 0 ? 'Waiting for the servers…' : 'No deploy recorded yet.', ink(look.soft))]);
    return;
  }
  const at = Math.max(0, deployments.findIndex((deployment) => deployment.release === view.selected));
  const spacious = deployments.length * 2 + OPEN_ROWS <= rect.rows;
  const step = spacious ? 2 : 1;
  const { start, end } = windowAround(deployments.length, at, Math.floor((rect.rows - OPEN_ROWS) / step));
  const longest = Math.max(...deployments.map((deployment) => deployment.seconds), 1);
  let y = rect.y;
  for (const [index, deployment] of deployments.slice(start, end).entries()) {
    const open = start + index === at;
    const line: Rect = { x: rect.x, y, columns: rect.columns, rows: 1 };
    const active = controls.add(`deployment:${deployment.release}`, line, () => view.select(deployment));
    const live = deployment.liveOn.length > 0;
    const whole = deployment.liveOn.length === project.servers.length;
    const color = live ? look.ok : deployment.ok ? look.soft : look.bad;
    if (open) {
      surface(frame, { ...line, rows: OPEN_ROWS + 1 }, look.card);
    } else if (active) {
      surface(frame, line, mix(look.bg, look.card, 0.8));
    }
    const time = releaseTime(deployment.release);
    const bar = '━'.repeat(Math.max(1, Math.round((deployment.seconds / longest) * 8)));
    drawEnds(
      frame,
      { ...line, x: line.x + 1, columns: line.columns - 2 },
      [
        span(live ? '◉' : deployment.ok ? '●' : '✗', ink(color)),
        span(live ? (whole ? ' Live    ' : ' Partly  ') : deployment.ok ? '         ' : ' Failed  ', ink(color, { bold: live })),
        ...commitSpans(deployment.commit, view.commitOf(deployment.commit)).map((part, piece) => (piece === 1 && !open && !active && !live ? { ...part, style: ink(look.soft) } : part)),
      ],
      [span(bar.padEnd(9), ink(deployment.ok ? mix(look.bg, look.blue, 0.6) : look.bad)), span(duration(deployment.seconds).padStart(7), ink(look.soft)), span((time === null ? deployment.release : timeAgo(time, view.now)).padStart(10), ink(look.faint))],
    );
    const last = start + index === deployments.length - 1;
    const used = open ? OPEN_ROWS + step : step;
    for (let row = 1; row < used && !last; row += 1) {
      text(frame, rect.x + 1, y + row, '│', ink(look.faint));
    }
    if (open) {
      drawOpenDeployment(frame, { x: rect.x + 11, y: y + 1, columns: rect.columns - 12, rows: OPEN_ROWS }, controls, deployment, view);
    }
    y += used;
  }
}

function drawOpenDeployment(frame: Frame, rect: Rect, controls: Controls, deployment: Deployment, view: DeploymentsTab): void {
  const { project } = view;
  const info = view.commitOf(deployment.commit);
  const partly = deployment.liveOn.length > 0 && deployment.liveOn.length < project.servers.length;
  const facts = [info == null ? '' : `by ${info.author}`, deployment.release, partly ? `live on ${deployment.liveOn.join(', ')}` : ''].filter((fact) => fact !== '');
  drawSpans(frame, rect.x, rect.y, rect.columns, [span(facts.join(` ${glyph.sep} `), ink(look.faint))]);
  const refusal = view.refusal(deployment);
  if (refusal === null) {
    drawButtons(frame, controls, { ...rect, y: rect.y + 1, rows: 1 }, [{ id: 'rollback', label: ROLLBACK_LABEL, disabled: view.busy, run: () => view.rollback(deployment) }]);
  } else {
    drawSpans(frame, rect.x, rect.y + 1, rect.columns, [span(refusal, ink(look.soft))]);
  }
}

const VARIABLE: Record<VariableState, { label: string; mark: string; tone: Tone }> = {
  same: { label: 'Same on the server', mark: ' ', tone: 'muted' },
  changed: { label: 'Different on the server', mark: '~', tone: 'warn' },
  new: { label: 'Not on the server yet', mark: '+', tone: 'info' },
  'server-only': { label: 'Only on the server', mark: '−', tone: 'bad' },
  unknown: { label: 'Server not checked', mark: '?', tone: 'muted' },
};

export interface EnvironmentTab {
  file: string;
  variables: readonly Variable[];
  /** False when the folder has no such file. */
  present: boolean;
  /** Why the servers could not all be compared. */
  problem: string | null;
  loading: boolean;
  scroll: number;
  upload: Button;
}

/** Rows of the page that are not variables. */
export const ENVIRONMENT_CHROME = 5 + CARD_EDGES;

/** Names only: a value never reaches the screen. */
export function drawEnvironmentTab(frame: Frame, rect: Rect, controls: Controls, view: EnvironmentTab): void {
  const pending = view.variables.filter((variable) => variable.state !== 'same' && variable.state !== 'unknown').length;
  const [head, color] = view.loading
    ? ['Comparing with the server…', look.soft]
    : view.problem !== null
      ? [view.problem, look.warn]
      : !view.present
        ? [`${view.file} is not in this folder.`, look.warn]
        : pending === 0 ? ['The server has the same variables', look.ok] : [`${pending} difference${pending === 1 ? '' : 's'} with the server`, look.blue];
  const taken = drawButtonsRight(frame, controls, { ...rect, rows: TALL_ROWS }, [{ ...view.upload, kind: pending === 0 ? 'normal' : 'primary' }]) + 2;
  drawSpans(frame, rect.x, rect.y, rect.columns - taken, [span(head, ink(color, { bold: true }))]);
  drawSpans(frame, rect.x, rect.y + 1, rect.columns - taken, [span(`${view.file}. Values are never shown.`, ink(look.faint))]);
  const box: Rect = { ...rect, y: rect.y + 4, rows: Math.min(rect.rows - 4, Math.max(1, view.variables.length) + CARD_EDGES) };
  if (view.variables.length === 0) {
    return;
  }
  const body = card(frame, box);
  // What differs comes first.
  const order = [...view.variables].sort((a, b) => Number(a.state === 'same') - Number(b.state === 'same'));
  order.slice(view.scroll, view.scroll + body.rows).forEach((variable, index) => {
    const { label, mark, tone } = VARIABLE[variable.state];
    const quiet = variable.state === 'same';
    drawEnds(
      frame,
      { ...body, y: body.y + index, rows: 1 },
      [span(`${mark}  `, ink(toneColor(tone), { bold: true })), span(variable.name, ink(quiet ? look.soft : look.text, { bold: !quiet }))],
      [span(label, ink(quiet ? look.faint : toneColor(tone)))],
    );
  });
}
