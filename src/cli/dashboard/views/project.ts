import { split, type Frame, type Rect } from '../../../vendor/tui.js';
import type { MetricsHistory } from '../../../services/observe/history.js';
import { drawEnds, drawPanel, drawSpans, drawTable, PANEL_EDGES, span, windowAround, type Column, type Row, type Span } from '../../monitor/draw.js';
import { formatBytes } from '../../monitor/charts.js';
import { replicaStatus, type FleetRow } from '../../monitor/fleet-model.js';
import { glyph, style, type Tone } from '../../monitor/theme.js';
import { drawProcesses, drawSite, drawTrendBars, trendsOf } from '../../monitor/views/replica.js';
import type { CommitInfo } from '../folder.js';
import { drawButtons, drawButtonsRight, drawLink, drawTabs, type Button, type Controls, type Tab } from '../controls.js';
import type { Variable, VariableState } from '../environment.js';
import { releaseTime, timeAgo, type Deployment, type Project } from '../project.js';
import { commitSpans, statusSpans } from './projects.js';
import { duration } from './chrome.js';

/** The name, its state and address, the buttons, and the tabs. Returns what is left of the page. */
export function drawProjectHead(
  frame: Frame,
  rect: Rect,
  controls: Controls,
  view: { project: Project; tabs: readonly Tab[]; buttons: readonly Button[]; back: () => void; visit: () => void },
): Rect {
  const { project } = view;
  const row: Rect = { x: rect.x + 1, y: rect.y, columns: rect.columns - 2, rows: 1 };
  const wide = rect.columns >= 100;
  // A narrow terminal gives the buttons a line of their own.
  const taken = wide ? drawButtonsRight(frame, controls, row, view.buttons) + 2 : 0;
  let x = drawLink(frame, controls, row.x, row.y, '← Projects', 'back', view.back) + 2;
  const limit = row.x + row.columns - taken;
  x = drawSpans(frame, x, row.y, Math.max(0, limit - x), [span(`${project.name}  `, style.bold), ...statusSpans(project.status), span('  ')]);
  const { domain } = project.app;
  if (domain !== undefined && x + domain.length <= limit) {
    drawLink(frame, controls, x, row.y, domain, 'visit', view.visit);
  }
  if (!wide) {
    drawButtons(frame, controls, { ...row, y: row.y + 1 }, view.buttons);
  }
  const used = wide ? 2 : 3;
  drawTabs(frame, controls, rect.x, rect.y + used, view.tabs);
  return { ...rect, y: rect.y + used + 2, rows: Math.max(0, rect.rows - used - 2) };
}

const SERVER_COLUMNS: Column[] = [
  { key: 'server', header: 'SERVER', width: 26 },
  { key: 'status', header: 'STATUS', width: 11 },
  { key: 'http', header: 'HTTP', width: 12, drop: 1 },
  { key: 'procs', header: 'PROCS', width: 6, align: 'right', drop: 4 },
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
  now: number;
}

export function drawOverviewTab(frame: Frame, rect: Rect, controls: Controls, view: OverviewTab): void {
  const { project, selected } = view;
  const wide = rect.columns >= 100;
  const listRows = Math.max(1, project.rows.length) + 1 + PANEL_EDGES;
  const top = Math.max(7, Math.min(listRows, Math.floor(rect.rows / 2)));
  const [first, rest] = wide ? split(rect, 'rows', [top, -1]) : split(rect, 'rows', [7 + Math.min(listRows, 8), -1]);
  const [live, servers] = wide ? split(first, 'columns', [Math.floor(rect.columns * 0.42), -1]) : split(first, 'rows', [7, -1]);
  drawLive(frame, live, view);

  const body = drawPanel(frame, servers, { title: 'Servers' });
  if (project.rows.length === 0) {
    drawSpans(frame, body.x, body.y, body.columns, [span(`Connecting to ${project.servers.join(', ')}…`, style.muted)]);
  } else {
    const at = project.rows.findIndex((row) => row.key === selected?.key);
    const { start, end } = windowAround(project.rows.length, Math.max(0, at), body.rows - 1);
    const rows = project.rows.slice(start, end);
    drawTable(frame, body, {
      columns: SERVER_COLUMNS,
      gutter: 4,
      rows: rows.map((row, index) => {
        const active = controls.add(`server:${row.server}`, { x: body.x, y: body.y + 1 + index, columns: body.columns, rows: 1 }, () => view.select(row));
        return serverRow(row, row.key === selected?.key, active);
      }),
    });
  }
  if (selected === undefined || rest.rows < 4) {
    return;
  }
  drawReplicaDetail(frame, rest, selected, view);
}

function drawLive(frame: Frame, rect: Rect, view: OverviewTab): void {
  const { project } = view;
  const body = drawPanel(frame, rect, { title: 'Live', focused: true });
  const live = project.deployments.find((deployment) => deployment.release === project.live);
  const lines: Span[][] = [];
  if (project.live === null) {
    const split = new Set(project.rows.map((row) => row.release)).size > 1;
    lines.push([span(split ? 'Servers are on different releases' : project.rows.length === 0 ? 'Waiting for the servers…' : 'Nothing is deployed yet.', style.muted)]);
  } else {
    const at = releaseTime(project.live);
    const info = view.commitOf(live?.commit);
    lines.push(
      commitSpans(live?.commit, info),
      [span([at === null ? project.live : timeAgo(at, view.now), info == null ? '' : `by ${info.author}`, live === undefined ? '' : `took ${duration(live.seconds)}`].filter((part) => part !== '').join(` ${glyph.sep} `), style.muted)],
      [span(project.live, style.muted)],
    );
    const ahead = view.aheadOf(live?.commit);
    if (ahead !== null && ahead !== undefined) {
      lines.push([ahead === 0 ? span('Your folder has no newer commit', style.muted) : span(`${ahead} new commit${ahead === 1 ? '' : 's'} in your folder, ready to deploy`, style.info)]);
    }
  }
  if (project.status.reason !== undefined) {
    lines.push([span(`${glyph.alert} ${project.status.reason}`, style[project.status.tone])]);
  }
  lines.slice(0, body.rows).forEach((line, index) => drawSpans(frame, body.x, body.y + index, body.columns, line));
}

function serverRow(row: FleetRow, selected: boolean, active: boolean): Row {
  const status = replicaStatus(row);
  const backend = row.appType === 'backend' && row.reachable;
  return {
    selected: selected || active,
    lead: [span(selected ? `${glyph.select} ` : '  ', style.accent), span(status.tone === 'ok' ? glyph.ok : glyph.degraded, style[status.tone])],
    cells: {
      server: [span(row.server)],
      status: [span(status.label, style[status.tone])],
      http: row.health === undefined
        ? [span('—', style.muted)]
        : [span(String(row.health.httpCode || 'down'), row.health.status === 'ok' ? style.ok : style.bad), span(` ${row.health.responseMs}ms`, style.muted)],
      procs: backend ? [span(`${row.online}/${row.total}`)] : [],
      cpu: backend ? [span(`${row.cpu.toFixed(0)}%`)] : [],
      mem: backend ? [span(formatBytes(row.memoryMb))] : [],
    },
  };
}

/** Charts and processes of the selected server. */
function drawReplicaDetail(frame: Frame, rect: Rect, row: FleetRow, view: OverviewTab): void {
  const processes = row.snapshot?.processes ?? [];
  const trends = trendsOf(row, view.historyOf(row));
  const listRows = (row.appType === 'frontend' ? 8 : processes.length + 1) + PANEL_EDGES;
  const chartRows = trends.length > 0 && rect.rows - listRows >= 5 ? Math.min(8, rect.rows - listRows) : 0;
  const [charts, list] = split(rect, 'rows', [chartRows, -1]);
  if (chartRows > 0) {
    split(charts, 'columns', trends.map(() => -1)).forEach((slot, index) => {
      const trend = trends[index];
      const body = drawPanel(frame, slot, { title: trend.label, right: [span(trend.value, style.bold)] });
      drawTrendBars(frame, body, trend);
    });
  }
  const body = drawPanel(frame, list, { title: row.appType === 'frontend' ? 'Requests' : 'Processes', subtitle: [span(`on ${row.server}`, style.muted)] });
  if (!row.reachable) {
    drawSpans(frame, body.x, body.y, body.columns, [span('This server did not answer the last check. Retrying.', style.muted)]);
  } else if (row.appType === 'frontend') {
    drawSite(frame, body, row.snapshot?.caddy);
  } else {
    drawProcesses(frame, body, processes, { now: view.now });
  }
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

/** Newest first. The selected one opens to say what can be done with it. */
export function drawDeploymentsTab(frame: Frame, rect: Rect, controls: Controls, view: DeploymentsTab): void {
  const { project } = view;
  const { deployments } = project;
  const body = drawPanel(frame, rect, { title: 'Deployments', subtitle: deployments.length === 0 ? undefined : [span(`last ${deployments.length}`, style.muted)], focused: true });
  if (deployments.length === 0) {
    drawSpans(frame, body.x, body.y, body.columns, [span(project.rows.length === 0 ? 'Waiting for the servers…' : 'No deploy recorded yet.', style.muted)]);
    return;
  }
  const at = Math.max(0, deployments.findIndex((deployment) => deployment.release === view.selected));
  // The open one takes a second line.
  const { start, end } = windowAround(deployments.length, at, body.rows - 1);
  let y = body.y;
  for (const deployment of deployments.slice(start, end)) {
    const open = deployment.release === deployments[at].release;
    const line: Rect = { x: body.x, y, columns: body.columns, rows: 1 };
    const active = controls.add(`deployment:${deployment.release}`, line, () => view.select(deployment));
    const time = releaseTime(deployment.release);
    const live = deployment.liveOn.length > 0;
    const state = live
      ? span(deployment.liveOn.length === project.servers.length ? `${glyph.ok} Live   ` : `${glyph.degraded} Partly `, style.ok)
      : deployment.ok ? span('✓ Ready  ', style.muted) : span('✗ Failed ', style.bad);
    drawEnds(
      frame,
      line,
      [span(open ? `${glyph.select} ` : '  ', style.accent), state, span('  '), ...commitSpans(deployment.commit, view.commitOf(deployment.commit)).map((part) => (active ? { ...part, style: { ...part.style, underline: true } } : part))],
      [span(`${duration(deployment.seconds)}  `, style.muted), span((time === null ? deployment.release : timeAgo(time, view.now)).padStart(9), style.muted)],
    );
    y += 1;
    if (!open) {
      continue;
    }
    const refusal = view.refusal(deployment);
    const detail: Rect = { x: body.x + 2, y, columns: body.columns - 2, rows: 1 };
    let x = detail.x;
    if (refusal === null) {
      x = drawButtons(frame, controls, detail, [{ id: 'rollback', label: ROLLBACK_LABEL, disabled: view.busy, run: () => view.rollback(deployment) }]) + 1;
    }
    const facts = [refusal ?? '', deployment.release, live && deployment.liveOn.length < project.servers.length ? `live on ${deployment.liveOn.join(', ')}` : ''].filter((fact) => fact !== '');
    drawSpans(frame, x, y, Math.max(0, detail.x + detail.columns - x), [span(facts.join(` ${glyph.sep} `), style.muted)]);
    y += 1;
  }
}

const VARIABLE: Record<VariableState, { label: string; tone: Tone }> = {
  same: { label: 'Same on the server', tone: 'muted' },
  changed: { label: 'Different on the server', tone: 'warn' },
  new: { label: 'Not on the server yet', tone: 'info' },
  'server-only': { label: 'Only on the server', tone: 'bad' },
  unknown: { label: 'Server not checked', tone: 'muted' },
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

/** Names only: a value never reaches the screen. */
export function drawEnvironmentTab(frame: Frame, rect: Rect, controls: Controls, view: EnvironmentTab): void {
  const body = drawPanel(frame, rect, { title: 'Environment', subtitle: [span(view.file, style.muted)], right: [span('values stay hidden', style.muted)], focused: true });
  const pending = view.variables.filter((variable) => variable.state !== 'same' && variable.state !== 'unknown').length;
  const x = drawButtons(frame, controls, body, [view.upload]) + 1;
  const note = view.loading
    ? span('Comparing with the server…', style.muted)
    : view.problem !== null
      ? span(view.problem, style.warn)
      : !view.present
        ? span(`${view.file} is not in this folder.`, style.warn)
        : pending === 0
          ? span('The server has the same variables.', style.ok)
          : span(`${pending} difference${pending === 1 ? '' : 's'}. Edit ${view.file} in your editor; this list follows it.`, style.info);
  drawSpans(frame, x, body.y, Math.max(0, body.x + body.columns - x), [note]);
  const rows = Math.max(0, body.rows - 2);
  view.variables.slice(view.scroll, view.scroll + rows).forEach((variable, index) => {
    const { label, tone } = VARIABLE[variable.state];
    drawEnds(frame, { ...body, y: body.y + 2 + index, rows: 1 }, [span(variable.name, variable.state === 'same' ? undefined : style.bold)], [span(label, style[tone])]);
  });
}
