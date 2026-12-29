import { center, type Frame, type Rect } from '../../../vendor/tui.js';
import { drawEnds, drawPanel, drawSpans, span, type Span, type Spans } from '../../monitor/draw.js';
import { glyph, style } from '../../monitor/theme.js';
import type { CommandRun } from '../command-run.js';
import { clearBox, drawButtons, drawTabs, type Button, type Controls, type Tab } from '../controls.js';

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export function spinner(now: number): string {
  return SPINNER[Math.floor(now / 120) % SPINNER.length];
}

export function duration(seconds: number): string {
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

export interface TopBar {
  tabs: readonly Tab[];
  /** A command at work, shown until it ends. */
  running: CommandRun | undefined;
  openRun: () => void;
  connection: Spans;
  now: number;
}

export function drawTopBar(frame: Frame, rect: Rect, controls: Controls, bar: TopBar): void {
  const brand = rect.columns >= 76 ? `${glyph.brand} shipnode  ` : `${glyph.brand} `;
  const x = drawSpans(frame, rect.x, rect.y, rect.columns, [span(brand, style.accentBold)]);
  const end = drawTabs(frame, controls, x, rect.y, bar.tabs);
  const room: Rect = { x: end, y: rect.y, columns: Math.max(0, rect.x + rect.columns - end), rows: 1 };
  const { running } = bar;
  if (running === undefined) {
    drawEnds(frame, room, [], bar.connection);
    return;
  }
  const label = `${spinner(bar.now)} ${running.request.title} ${duration(running.elapsedSeconds())}`;
  const columns = Math.min(room.columns, label.length);
  const spot: Rect = { ...room, x: room.x + room.columns - columns, columns };
  const active = controls.add('running', spot, bar.openRun);
  drawSpans(frame, spot.x, spot.y, columns, [span(label, active ? { ...style.info, bold: true, underline: true } : { ...style.info, bold: true })]);
}

export interface Dialog {
  title: string;
  lines: readonly Spans[];
  /** The command the main button runs, shown so it can be typed or scripted later. */
  command: string;
  confirm: { label: string; danger: boolean; run: () => void };
}

export function drawDialog(frame: Frame, controls: Controls, dialog: Dialog, cancel: () => void): void {
  const columns = Math.min(frame.rect.columns - 2, 76);
  const box = center(frame.rect, columns, Math.min(frame.rect.rows, dialog.lines.length + 8));
  clearBox(frame, box);
  // Whatever is behind the dialog stops taking clicks.
  controls.reset();
  const x = box.x + 3;
  const width = box.columns - 6;
  drawSpans(frame, x, box.y + 1, width, [span(dialog.title, style.bold)]);
  const bottom = box.y + box.rows - 2;
  dialog.lines.slice(0, Math.max(0, bottom - box.y - 5)).forEach((line, index) => drawSpans(frame, x, box.y + 3 + index, width, line));
  drawSpans(frame, x, bottom - 2, width, [span(`$ ${dialog.command}`, style.muted)]);
  const buttons: Button[] = [
    { id: 'dialog:confirm', label: dialog.confirm.label, kind: dialog.confirm.danger ? 'danger' : 'primary', run: dialog.confirm.run },
    { id: 'dialog:cancel', label: 'Cancel', run: cancel },
  ];
  drawButtons(frame, controls, { x, y: bottom, columns: width, rows: 1 }, buttons);
}

const HELP: readonly Spans[] = [
  [span('Click anything highlighted. The keyboard does the same:', style.muted)],
  [],
  ...([
    ['arrows, tab', 'move between buttons'],
    ['enter', 'press the highlighted one'],
    ['esc', 'back'],
    ['1 2 3 4', 'Projects, Databases, Logs, Activity'],
    ['d', 'deploy the open project'],
    ['/', 'search the logs'],
    ['wheel, page up/down', 'scroll'],
    ['r', 'refresh now'],
    ['q', 'quit; a running command carries on in the terminal'],
  ] as const).map(([keys, action]): Span[] => [span(keys.padEnd(22), style.bold), span(action, style.muted)]),
  [],
  [span('Hold Shift (Option on macOS) and drag to select text.', style.muted)],
];

export function drawHelp(frame: Frame, controls: Controls, close: () => void): void {
  const box = center(frame.rect, Math.min(80, frame.rect.columns), Math.min(frame.rect.rows, HELP.length + 4));
  clearBox(frame, box);
  controls.reset();
  controls.add('help:close', frame.rect, close);
  drawSpans(frame, box.x + 3, box.y + 1, box.columns - 6, [span('Help', style.bold)]);
  HELP.slice(0, Math.max(0, box.rows - 4)).forEach((line, index) => drawSpans(frame, box.x + 3, box.y + 3 + index, box.columns - 6, line));
}

const RUN_MARK = { running: glyph.unknown, done: '✓', failed: '✗' } as const;
const RUN_STYLE = { running: style.info, done: style.ok, failed: style.bad } as const;

export function runBadge(run: CommandRun): Spans {
  const label = { running: 'Running', done: 'Done', failed: 'Failed' }[run.state];
  return [span(`${RUN_MARK[run.state]} ${label}`, RUN_STYLE[run.state]), span(`  ${duration(run.elapsedSeconds())}`, style.muted)];
}

/** One command: what it is, its output, and what to do next. */
export function drawRun(frame: Frame, rect: Rect, controls: Controls, run: CommandRun, offset: number, buttons: readonly Button[]): void {
  const row: Rect = { x: rect.x + 1, y: rect.y, columns: rect.columns - 2, rows: 1 };
  const end = drawButtons(frame, controls, row, buttons);
  drawEnds(frame, { ...row, x: end + 1, columns: Math.max(0, row.x + row.columns - end - 1) }, [span(`$ ${run.command}`, style.muted)], []);
  const body = drawPanel(frame, { ...rect, y: rect.y + 2, rows: rect.rows - 2 }, { title: run.request.title, right: runBadge(run), focused: true });
  const lines = run.lines();
  if (lines.length === 0) {
    drawSpans(frame, body.x, body.y, body.columns, [span(run.running ? 'Starting…' : 'It printed nothing.', style.muted)]);
    return;
  }
  const last = Math.max(0, lines.length - offset);
  lines.slice(Math.max(0, last - body.rows), last).forEach((line, index) => {
    const look = /^\s*[✗■✖]/.test(line) ? style.bad : /^\s*[✓◆]/.test(line) ? style.ok : /^\s*▲/.test(line) ? style.warn : undefined;
    drawSpans(frame, body.x, body.y + index, body.columns, [span(line, look)]);
  });
}

export function drawActivityPage(
  frame: Frame,
  rect: Rect,
  controls: Controls,
  view: { runs: readonly CommandRun[]; events: readonly Spans[]; scroll: number; open: (run: CommandRun) => void },
): void {
  const newest = [...view.runs].reverse();
  const top = Math.min(Math.max(1, newest.length) + 2, Math.floor(rect.rows / 2));
  const body = drawPanel(frame, { ...rect, rows: top }, { title: 'Commands', subtitle: [span('since the dashboard opened', style.muted)], focused: true });
  if (newest.length === 0) {
    drawSpans(frame, body.x, body.y, body.columns, [span('Nothing run yet. Deploys, restarts and rollbacks appear here with their output.', style.muted)]);
  }
  newest.slice(0, body.rows).forEach((run, index) => {
    const line: Rect = { x: body.x, y: body.y + index, columns: body.columns, rows: 1 };
    const active = controls.add(`run:${view.runs.length - index}`, line, () => view.open(run));
    drawEnds(frame, line, [span(active ? `${glyph.select} ` : '  ', style.accent), span(run.request.title, active ? { bold: true, underline: true } : style.bold), span(`  ${run.command}`, style.muted)], runBadge(run));
  });
  const events = drawPanel(frame, { ...rect, y: rect.y + top, rows: rect.rows - top }, { title: 'What changed on the servers' });
  if (view.events.length === 0) {
    drawSpans(frame, events.x, events.y, events.columns, [span('Nothing yet.', style.muted)]);
  }
  view.events.slice(view.scroll, view.scroll + events.rows).forEach((line, index) => drawSpans(frame, events.x, events.y + index, events.columns, line));
}
