import { text, type Frame, type Rect } from '../../../vendor/tui.js';
import { drawEnds, drawSpans, span, type Span } from '../../monitor/draw.js';
import { glyph } from '../../monitor/theme.js';
import type { CommitInfo, FolderState } from '../folder.js';
import { drawButtons, drawButtonsRight, drawLink, TALL_ROWS, type Button, type Controls } from '../controls.js';
import { big, BIG_ROWS, bigNumber, card, CARD_EDGES, ink, look, mix, titled, wave } from '../look.js';
import { releaseTime, timeAgo, type Project } from '../project.js';
import { toneColor, toneDot } from './chrome.js';

const HEAD_ROWS = 6;
const PULSE_ROWS = 8;
const GAP = 2;

export interface TileLayout {
  perRow: number;
  /** Rows of one tile. A few apps get room for their commit and buttons. */
  rows: number;
  roomy: boolean;
  /** Rows of the response chart above the tiles; 0 without room for it. */
  pulse: number;
  /** Rows of tiles on screen. */
  shown: number;
}

export function tileLayout(rect: Rect, count: number): TileLayout {
  const pulse = rect.rows >= HEAD_ROWS + PULSE_ROWS + 8 ? PULSE_ROWS : 0;
  const room = rect.rows - HEAD_ROWS - pulse;
  const wide = Math.max(1, Math.min(count, Math.floor((rect.columns + GAP) / 45)));
  const roomyRows = 8;
  if (Math.ceil(count / wide) * roomyRows <= room) {
    return { perRow: wide, rows: roomyRows, roomy: true, pulse, shown: Math.ceil(count / wide) };
  }
  const rows = 4;
  return { perRow: Math.max(1, Math.floor((rect.columns + GAP) / 29)), rows, roomy: false, pulse, shown: Math.max(1, Math.floor(room / rows)) };
}

export function statusSpans(status: Project['status']): Span[] {
  return [span(`${toneDot(status.tone)} ${status.label}`, ink(toneColor(status.tone)))];
}

/** `6994390 fix the cart total` */
export function commitSpans(commit: string | undefined, info: CommitInfo | null | undefined): Span[] {
  if (commit === undefined) {
    return [span('no commit recorded', ink(look.faint))];
  }
  return [span(commit.slice(0, 7), ink(look.blue)), span(info == null ? '' : ` ${info.subject}`)];
}

export function folderSpans(folder: FolderState | null): Span[] {
  if (folder === null) {
    return [span('This folder is not a git repository, so deploys carry no commit.', ink(look.soft))];
  }
  const spans = [span('Your folder  ', ink(look.faint)), span(`${folder.branch}  `), ...commitSpans(folder.commit, { subject: folder.subject, author: '' })];
  if (folder.uncommitted > 0) {
    spans.push(span(`  +${folder.uncommitted} uncommitted`, ink(look.warn)));
  }
  return spans;
}

export function commitsAhead(count: number): string {
  return `${count} new commit${count === 1 ? '' : 's'}`;
}

export interface ProjectsView {
  projects: readonly Project[];
  folder: FolderState | null;
  /** False until git has answered. */
  folderRead: boolean;
  commitOf: (id: string | undefined) => CommitInfo | null | undefined;
  /** Commits in the folder that are not live. */
  aheadOf: (id: string | undefined) => number | null | undefined;
  /** Middle response time of every app, one per check. */
  pulse: readonly number[];
  layout: TileLayout;
  /** First row of tiles shown. */
  scroll: number;
  now: number;
  open: (project: Project) => void;
  visit: (project: Project) => void;
  buttonsOf: (project: Project) => readonly Button[];
  deployAll: Button | null;
}

/** The whole workspace in two lines, beside how many apps it has. */
function headline(projects: readonly Project[]): [Span[], Span[]] {
  const apps = span(projects.length === 1 ? 'app' : 'apps', ink(look.soft));
  if (projects.every((project) => project.rows.length === 0)) {
    return [[apps], [span('connecting…', ink(look.soft))]];
  }
  const bad = projects.filter((project) => project.status.tone === 'bad' || project.status.tone === 'warn');
  if (bad.length === 0) {
    return [[apps], [span(projects.length === 1 ? 'up and answering' : 'all up and answering', ink(look.ok, { bold: true }))]];
  }
  const names = `${bad.slice(0, 3).map((project) => project.name).join(', ')}${bad.length > 3 ? ` +${bad.length - 3}` : ''}`;
  return [[apps], [span(`${bad.length} need${bad.length === 1 ? 's' : ''} you`, ink(look.bad, { bold: true })), span(`  ${names}`, ink(look.soft))]];
}

export function drawProjects(frame: Frame, rect: Rect, controls: Controls, view: ProjectsView): void {
  const { layout, projects } = view;
  const taken = view.deployAll === null ? 0 : drawButtonsRight(frame, controls, { ...rect, rows: TALL_ROWS }, [view.deployAll]) + 2;
  const words = big(frame, rect.x, rect.y, String(projects.length), look.text) + 1;
  headline(projects).forEach((line, index) => drawSpans(frame, words, rect.y + BIG_ROWS - 2 + index, rect.x + rect.columns - taken - words, line));
  drawSpans(frame, rect.x, rect.y + 4, rect.columns, view.folderRead ? folderSpans(view.folder) : []);
  let y = rect.y + HEAD_ROWS;
  if (layout.pulse > 0) {
    drawPulse(frame, { ...rect, y, rows: layout.pulse }, view);
    y += layout.pulse;
  }
  const width = Math.floor((rect.columns - (layout.perRow - 1) * GAP) / layout.perRow);
  const spare = rect.columns - width * layout.perRow - (layout.perRow - 1) * GAP;
  projects.slice(view.scroll * layout.perRow, (view.scroll + layout.shown) * layout.perRow).forEach((project, index) => {
    const column = index % layout.perRow;
    const tile: Rect = {
      // The spare cells go to the first tiles, so the row ends where the chart does.
      x: rect.x + column * (width + GAP) + Math.min(column, spare),
      y: y + Math.floor(index / layout.perRow) * layout.rows,
      columns: width + (column < spare ? 1 : 0),
      rows: layout.rows,
    };
    if (layout.roomy) {
      drawRoomyTile(frame, tile, controls, project, view);
    } else {
      drawTile(frame, tile, controls, project, view);
    }
  });
}

function drawPulse(frame: Frame, rect: Rect, view: ProjectsView): void {
  const body = card(frame, rect);
  const latest = view.pulse[view.pulse.length - 1];
  const answering = view.projects.filter((project) => project.rows.some((row) => row.health?.status === 'ok')).length;
  const checked = view.projects.filter((project) => project.rows.some((row) => row.health !== undefined)).length;
  const under = titled(frame, body, 'Response time', checked === 0 ? [] : [span(`${answering} of ${checked} answering`, ink(answering === checked ? look.ok : look.bad))]);
  const side = 17;
  if (latest === undefined) {
    drawSpans(frame, under.x, under.y + 1, side, [span('measuring…', ink(look.faint))]);
  } else {
    bigNumber(frame, under.x, under.y + 1, String(Math.round(latest)), 'ms');
    drawSpans(frame, under.x, under.y + 4, side, [span('the typical app', ink(look.faint))]);
  }
  wave(frame, { ...under, x: under.x + side + 2, columns: Math.max(0, under.columns - side - 2) }, view.pulse, { color: look.blue, floor: 8 });
}

interface Facts {
  live: Project['deployments'][number] | undefined;
  age: string;
  response: number | undefined;
  ahead: number;
}

function factsOf(project: Project, view: ProjectsView): Facts {
  const live = project.deployments.find((deployment) => deployment.release === project.live);
  const at = project.live === null ? null : releaseTime(project.live);
  return {
    live,
    age: at === null ? '' : timeAgo(at, view.now),
    response: project.rows.find((row) => row.health?.status === 'ok')?.health?.responseMs,
    ahead: view.aheadOf(live?.commit) ?? 0,
  };
}

function tileColor(project: Project, active: boolean): string {
  const base = project.status.tone === 'bad' ? mix(look.card, look.bad, 0.18) : project.status.tone === 'warn' ? mix(look.card, look.warn, 0.12) : look.card;
  return active ? mix(base, look.text, 0.12) : base;
}

function drawTile(frame: Frame, rect: Rect, controls: Controls, project: Project, view: ProjectsView): void {
  const active = controls.add(`project:${project.name}`, rect, () => view.open(project));
  const body = card(frame, rect, tileColor(project, active));
  const { age, response, ahead } = factsOf(project, view);
  const { status } = project;
  drawEnds(
    frame,
    { ...body, rows: 1 },
    [span(toneDot(status.tone), ink(toneColor(status.tone))), span(` ${project.name}`, { bold: true })],
    [status.tone === 'ok' && response !== undefined ? span(`${response} ms`, ink(look.soft)) : span(status.label, ink(toneColor(status.tone)))],
  );
  drawEnds(
    frame,
    { ...body, y: body.y + 1, rows: 1 },
    [span(`  ${status.reason ?? (age === '' ? 'never deployed' : age)}`, ink(status.reason === undefined ? look.faint : toneColor(status.tone)))],
    ahead > 0 ? [span(`↑${ahead}`, ink(look.blue))] : [],
  );
}

function drawRoomyTile(frame: Frame, rect: Rect, controls: Controls, project: Project, view: ProjectsView): void {
  // The tile first, so its buttons are on top of it.
  const active = controls.add(`project:${project.name}`, rect, () => view.open(project));
  const body = card(frame, rect, tileColor(project, active));
  drawEnds(frame, { ...body, rows: 1 }, [span(project.name, { bold: true })], statusSpans(project.status));
  const { domain } = project.app;
  if (domain === undefined) {
    drawSpans(frame, body.x, body.y + 1, body.columns, [span(project.app.appType === 'frontend' ? 'Static site' : 'No public address', ink(look.faint))]);
  } else {
    drawLink(frame, controls, body.x, body.y + 1, domain.slice(0, body.columns), `visit:${project.name}`, () => view.visit(project));
  }
  const { live, age, response, ahead } = factsOf(project, view);
  const none = project.rows.length === 0 ? '' : project.status.label === 'Not deployed' ? 'Never deployed' : 'Servers are on different releases';
  drawSpans(frame, body.x, body.y + 2, body.columns, project.live === null ? [span(none, ink(look.soft))] : commitSpans(live?.commit, view.commitOf(live?.commit)));
  const facts = [age, `${project.servers.length} server${project.servers.length === 1 ? '' : 's'}`, response === undefined ? '' : `${response} ms`].filter((fact) => fact !== '');
  drawSpans(frame, body.x, body.y + 3, body.columns, [
    ...(project.status.reason === undefined
      ? [span(facts.join(` ${glyph.sep} `), ink(look.faint)), ...(ahead > 0 ? [span(`  ↑ ${commitsAhead(ahead)}`, ink(look.blue))] : [])]
      : [span(project.status.reason, ink(toneColor(project.status.tone)))]),
  ]);
  if (body.rows > 5 - CARD_EDGES + 1) {
    drawButtons(frame, controls, { ...body, y: body.y + body.rows - 1, rows: 1 }, view.buttonsOf(project));
  }
}

/** What is left of the list, under it. */
export function drawMore(frame: Frame, x: number, y: number, count: number): void {
  if (count > 0) {
    text(frame, x, y, `↓ ${count} more`, ink(look.faint));
  }
}
