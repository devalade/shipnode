import { split, type Frame, type Rect } from '../../../vendor/tui.js';
import { drawPanel, drawSpans, span, type Span } from '../../monitor/draw.js';
import { glyph, style, type Tone } from '../../monitor/theme.js';
import type { CommitInfo, FolderState } from '../folder.js';
import { drawButtons, drawButtonsRight, drawLink, type Button, type Controls } from '../controls.js';
import { releaseTime, timeAgo, type Project } from '../project.js';

export const CARD_ROWS = 8;
const CARD_COLUMNS = 46;

export function cardsPerRow(columns: number): number {
  return Math.max(1, Math.floor(columns / CARD_COLUMNS));
}

/** Rows of cards that fit under the folder line. */
export function cardRowsShown(rows: number): number {
  return Math.max(1, Math.floor((rows - 2) / CARD_ROWS));
}

export function statusSpans(status: { label: string; tone: Tone }): Span[] {
  const dot = status.tone === 'ok' ? glyph.ok : status.tone === 'muted' ? glyph.unknown : glyph.degraded;
  return [span(`${dot} ${status.label}`, style[status.tone])];
}

/** `6994390 fix the cart total` */
export function commitSpans(commit: string | undefined, info: CommitInfo | null | undefined): Span[] {
  if (commit === undefined) {
    return [span('no commit recorded', style.muted)];
  }
  return [span(commit.slice(0, 7), style.accent), span(info == null ? '' : ` ${info.subject}`)];
}

export function folderSpans(folder: FolderState | null): Span[] {
  if (folder === null) {
    return [span('This folder is not a git repository, so deploys carry no commit.', style.muted)];
  }
  const spans = [span('Your folder  ', style.muted), span(folder.branch, style.bold), span('  '), ...commitSpans(folder.commit, { subject: folder.subject, author: '' })];
  if (folder.uncommitted > 0) {
    spans.push(span(`  +${folder.uncommitted} uncommitted`, style.warn));
  }
  return spans;
}

export interface ProjectsView {
  projects: readonly Project[];
  folder: FolderState | null;
  /** False until git has answered. */
  folderRead: boolean;
  commitOf: (id: string | undefined) => CommitInfo | null | undefined;
  /** Commits in the folder that are not live. */
  aheadOf: (id: string | undefined) => number | null | undefined;
  /** First row of cards shown. */
  scroll: number;
  now: number;
  open: (project: Project) => void;
  visit: (project: Project) => void;
  buttonsOf: (project: Project) => readonly Button[];
  deployAll: Button | null;
}

/** A card for every app. */
export function drawProjects(frame: Frame, rect: Rect, controls: Controls, view: ProjectsView): void {
  const head: Rect = { x: rect.x + 1, y: rect.y, columns: rect.columns - 2, rows: 1 };
  const taken = view.deployAll === null ? 0 : drawButtonsRight(frame, controls, head, [view.deployAll]) + 2;
  drawSpans(frame, head.x, head.y, head.columns - taken, view.folderRead ? folderSpans(view.folder) : []);

  const perRow = cardsPerRow(rect.columns);
  const shown = cardRowsShown(rect.rows);
  const slots = split(rect, 'columns', Array.from({ length: perRow }, () => -1));
  view.projects.slice(view.scroll * perRow, (view.scroll + shown) * perRow).forEach((project, index) => {
    const slot = slots[index % perRow];
    drawCard(frame, { ...slot, y: rect.y + 2 + Math.floor(index / perRow) * CARD_ROWS, rows: Math.min(CARD_ROWS, rect.rows - 2) }, controls, project, view);
  });
  const hidden = view.projects.length - (view.scroll + shown) * perRow;
  if (hidden > 0) {
    drawSpans(frame, rect.x + 1, rect.y + rect.rows - 1, rect.columns, [span(`↓ ${hidden} more, scroll`, style.muted)]);
  }
}

function drawCard(frame: Frame, rect: Rect, controls: Controls, project: Project, view: ProjectsView): void {
  // The card first, so its buttons are on top of it.
  const active = controls.add(`project:${project.name}`, rect, () => view.open(project));
  const body = drawPanel(frame, rect, { title: project.name, right: statusSpans(project.status), focused: active });
  const line = (index: number, spans: readonly Span[]): void => {
    if (index < body.rows - 1) {
      drawSpans(frame, body.x, body.y + index, body.columns, spans);
    }
  };
  const { domain } = project.app;
  if (domain === undefined) {
    line(0, [span(project.app.appType === 'frontend' ? 'Static site' : 'No public address', style.muted)]);
  } else {
    drawLink(frame, controls, body.x, body.y, domain.slice(0, body.columns), `visit:${project.name}`, () => view.visit(project));
  }
  const live = project.deployments.find((deployment) => deployment.release === project.live);
  if (project.live === null) {
    line(1, [span(project.rows.length === 0 ? '' : project.status.label === 'Not deployed' ? 'Never deployed' : 'Servers are on different releases', style.muted)]);
  } else {
    line(1, commitSpans(live?.commit, view.commitOf(live?.commit)));
  }
  const at = project.live === null ? null : releaseTime(project.live);
  const response = project.rows.find((row) => row.health?.status === 'ok')?.health?.responseMs;
  const facts = [
    at === null ? '' : `deployed ${timeAgo(at, view.now)}`,
    `${project.servers.length} server${project.servers.length === 1 ? '' : 's'}`,
    response === undefined ? '' : `${response} ms`,
  ].filter((fact) => fact !== '');
  line(2, [span(facts.join(` ${glyph.sep} `), style.muted)]);
  const ahead = view.aheadOf(live?.commit);
  if (project.status.reason !== undefined) {
    line(3, [span(`${glyph.alert} ${project.status.reason}`, style[project.status.tone])]);
  } else if (ahead !== null && ahead !== undefined && ahead > 0) {
    line(3, [span(`${ahead} new commit${ahead === 1 ? '' : 's'} in your folder`, style.info)]);
  }
  drawButtons(frame, controls, { ...body, y: body.y + body.rows - 1, rows: 1 }, view.buttonsOf(project));
}
