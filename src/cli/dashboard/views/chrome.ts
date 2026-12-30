import { center, text, truncate, widthOf, type Frame, type Rect } from '../../../vendor/tui.js';
import type { ServerSnapshot } from '../../../domain/observe/snapshot.js';
import { drawEnds, drawSpans, span, type Spans } from '../../monitor/draw.js';
import { glyph, type Tone } from '../../monitor/theme.js';
import type { CommandRun } from '../command-run.js';
import { drawButtons, drawLink, drawTabs, TALL_ROWS, type Button, type Controls, type Tab } from '../controls.js';
import { card, dimPage, edge, gauge, ink, look, mix, surface, sweep, titled } from '../look.js';

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export function spinner(now: number): string {
  return SPINNER[Math.floor(now / 120) % SPINNER.length];
}

export function duration(seconds: number): string {
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

export function toneColor(tone: Tone): string {
  return tone === 'info' ? look.blue : tone === 'muted' ? look.faint : look[tone];
}

export function toneDot(tone: Tone): string {
  return tone === 'ok' ? glyph.ok : tone === 'muted' ? glyph.unknown : glyph.degraded;
}

/** The two stacked servers of ShipNode's mark, two rows tall. */
function drawMark(frame: Frame, x: number, y: number): void {
  for (const row of [0, 1]) {
    text(frame, x, y + row, '▄▄▄▄▄▄', ink(row === 0 ? look.accentHot : look.accent));
    text(frame, x + 4, y + row, '▄', ink(mix(look.rail, look.accent, 0.25)));
  }
}

export const RAIL_COLUMNS = 30;

export interface RailApp {
  name: string;
  tone: Tone;
  /** Commits in the folder that are not live. */
  ahead: number;
  selected: boolean;
  /** A command is changing it now. */
  busy: boolean;
  open: () => void;
}

export interface Rail {
  tabs: ReadonlyArray<Tab & { note: string }>;
  apps: readonly RailApp[];
  find: { query: string; typing: boolean; start: () => void };
  scroll: number;
  servers: readonly ServerSnapshot[];
  /** Servers in the config, answered or not. */
  expected: number;
  now: number;
}

/** Rows the rail has for apps, and so how far it scrolls. */
export function railRoom(rows: number, servers: number): number {
  return Math.max(1, rows - 14 - serverRows(servers));
}

function serverRows(servers: number): number {
  return Math.min(2, Math.max(1, servers)) * 3;
}

/** Everything there is, always in reach: pages, every app with its state, and the servers. */
export function drawRail(frame: Frame, rect: Rect, controls: Controls, rail: Rail): void {
  surface(frame, rect, look.rail);
  const x = rect.x + 2;
  const width = rect.columns - 4;
  drawMark(frame, x, rect.y + 1);
  text(frame, x + 8, rect.y + 1, 'shipnode', { bold: true });
  drawSpans(frame, x + 8, rect.y + 2, width - 8, [span(connectionText(rail), ink(look.faint))]);

  rail.tabs.forEach((tab, index) => {
    const line: Rect = { x: rect.x + 1, y: rect.y + 4 + index, columns: rect.columns - 2, rows: 1 };
    const active = controls.add(tab.id, line, tab.run);
    if (tab.selected || active) {
      surface(frame, line, tab.selected ? look.raised : look.card);
    }
    if (tab.selected) {
      text(frame, line.x, line.y, '▌', ink(look.accent));
    }
    drawEnds(frame, { ...line, x, columns: width }, [span(tab.label, ink(tab.selected || active ? look.text : look.soft, { bold: tab.selected }))], [span(tab.note, ink(look.faint))]);
  });

  const field: Rect = { x: rect.x + 1, y: rect.y + 5 + rail.tabs.length, columns: rect.columns - 2, rows: 1 };
  const { find } = rail;
  const hot = controls.add('find', field, find.start);
  surface(frame, field, find.typing || hot ? look.raised : look.card);
  drawEnds(
    frame,
    { ...field, x, columns: width },
    find.query === '' && !find.typing ? [span('Find an app', ink(look.faint))] : [span(find.query), span(find.typing ? '▏' : '', ink(look.accent))],
    [span(find.typing ? 'enter' : '/', ink(look.faint))],
  );

  const room = railRoom(rect.rows, rail.servers.length);
  const top = field.y + 2;
  const shown = rail.apps.slice(rail.scroll, rail.scroll + room);
  shown.forEach((app, index) => {
    const line: Rect = { x: rect.x + 1, y: top + index, columns: rect.columns - 2, rows: 1 };
    const active = controls.add(`app:${app.name}`, line, app.open);
    if (app.selected || active) {
      surface(frame, line, app.selected ? look.raised : look.card);
    }
    if (app.selected) {
      text(frame, line.x, line.y, '▌', ink(look.accent));
    }
    const mark = app.busy ? span(spinner(rail.now), ink(look.accent)) : span(toneDot(app.tone), ink(toneColor(app.tone)));
    drawEnds(
      frame,
      { ...line, x, columns: width },
      [mark, span(`  ${app.name}`, ink(app.selected || active || app.tone === 'bad' ? look.text : look.soft, { bold: app.selected }))],
      app.ahead > 0 ? [span(`↑${app.ahead}`, ink(look.faint))] : [],
    );
  });
  if (rail.apps.length === 0) {
    drawSpans(frame, x, top, width, [span(`No app named "${find.query}"`, ink(look.faint))]);
  }
  const below = rail.apps.length - rail.scroll - shown.length;
  if (below > 0) {
    text(frame, x, top + room, `↓ ${below} more`, ink(look.faint));
  }

  let y = rect.y + rect.rows - serverRows(rail.servers.length);
  for (const server of rail.servers.slice(0, 2)) {
    const up = server.error === undefined;
    drawSpans(frame, x, y, width, [span(up ? glyph.ok : glyph.degraded, ink(up ? look.ok : look.bad)), span(` ${server.server}`, ink(look.soft))]);
    if (up) {
      const { load1, cores, usedMem, totalMem } = server.system;
      const half = Math.floor(width / 2);
      ([['cpu', cores > 0 ? load1 / cores : 0], ['mem', totalMem > 0 ? usedMem / totalMem : 0]] as const).forEach(([label, share], index) => {
        text(frame, x + index * half, y + 1, label, ink(look.faint));
        gauge(frame, x + index * half + 4, y + 1, half - 6, share);
      });
    } else {
      text(frame, x, y + 1, 'not answering, retrying', ink(look.bad));
    }
    y += 3;
  }
}

function connectionText({ servers, expected }: Pick<Rail, 'servers' | 'expected'>): string {
  if (servers.length === 0) {
    return 'connecting…';
  }
  const up = servers.filter((server) => server.error === undefined).length;
  return up === expected ? `${expected} server${expected === 1 ? '' : 's'} online` : `${up} of ${expected} servers online`;
}

/** What a narrow terminal has instead of the rail. Two rows. */
export function drawTopBar(frame: Frame, rect: Rect, controls: Controls, bar: { tabs: readonly Tab[]; servers: readonly ServerSnapshot[]; expected: number }): void {
  text(frame, rect.x, rect.y, '▄▄▄', ink(look.accent));
  const end = drawTabs(frame, controls, rect.x + 5, rect.y, bar.tabs);
  drawEnds(frame, { ...rect, x: end, columns: Math.max(0, rect.x + rect.columns - end), rows: 1 }, [], [span(connectionText(bar), ink(look.faint))]);
}

/** Something needs a person: one tinted line. */
export function drawAlertStrip(frame: Frame, rect: Rect, alerts: readonly string[]): void {
  surface(frame, rect, mix(look.bg, look.bad, 0.22));
  const more = alerts.length > 2 ? `   +${alerts.length - 2} more` : '';
  drawSpans(frame, rect.x + 1, rect.y, rect.columns - 2, [span(`${glyph.alert} `, ink(look.bad)), span(alerts.slice(0, 2).join('   ')), span(more, ink(look.soft))]);
}

export function drawFooter(frame: Frame, rect: Rect, keys: ReadonlyArray<readonly [string, string]>, flash: { tone: Tone; text: string } | null): void {
  let x = rect.x;
  const note = flash === null ? '' : flash.text;
  const limit = rect.x + rect.columns - (note === '' ? 0 : widthOf(note) + 6);
  for (const [key, action] of keys) {
    const cap = ` ${key} `;
    const width = widthOf(cap) + widthOf(action) + 1;
    if (x + width > limit) {
      break;
    }
    surface(frame, { x, y: rect.y, columns: widthOf(cap), rows: 1 }, look.card);
    text(frame, x, rect.y, cap, ink(look.soft));
    text(frame, x + widthOf(cap) + 1, rect.y, action, ink(look.faint));
    x += width + 3;
  }
  if (flash !== null) {
    const color = flash.tone === 'muted' ? look.soft : toneColor(flash.tone);
    const shown = truncate(note, Math.max(0, rect.columns - 4));
    const pill: Rect = { x: rect.x + rect.columns - widthOf(shown) - 4, y: rect.y, columns: widthOf(shown) + 4, rows: 1 };
    surface(frame, pill, mix(look.bg, color, 0.2));
    text(frame, pill.x + 2, pill.y, shown, ink(color, { bold: true }));
  }
}

export interface Dialog {
  title: string;
  lines: readonly Spans[];
  /** The command the main button runs, shown so it can be typed or scripted later. */
  command: string;
  confirm: { label: string; danger: boolean; run: () => void };
}

export function drawDialog(frame: Frame, controls: Controls, dialog: Dialog, cancel: () => void): void {
  dimPage();
  const columns = Math.min(frame.rect.columns - 2, 78);
  const box = center(frame.rect, columns, Math.min(frame.rect.rows, dialog.lines.length + 13));
  // Whatever is behind the dialog stops taking clicks.
  controls.reset();
  card(frame, box, look.card);
  const tone = dialog.confirm.danger ? look.bad : look.accent;
  edge(frame, box, box.y, '▄', tone);
  const x = box.x + 4;
  const width = box.columns - 8;
  drawSpans(frame, x, box.y + 2, width, [span(dialog.title, { bold: true })]);
  const bottom = box.y + box.rows - 2 - TALL_ROWS;
  dialog.lines.slice(0, Math.max(0, bottom - box.y - 7)).forEach((line, index) => drawSpans(frame, x, box.y + 4 + index, width, line));
  const command: Rect = { x, y: bottom - 2, columns: width, rows: 1 };
  surface(frame, command, look.rail);
  drawSpans(frame, x + 1, command.y, width - 2, [span('$ ', ink(look.accent)), span(dialog.command, ink(look.soft))]);
  const buttons: Button[] = [
    { id: 'dialog:confirm', label: dialog.confirm.label, kind: dialog.confirm.danger ? 'danger' : 'primary', run: dialog.confirm.run },
    { id: 'dialog:cancel', label: 'Cancel', run: cancel },
  ];
  const end = drawButtons(frame, controls, { x, y: bottom, columns: width, rows: TALL_ROWS }, buttons);
  const hint = controls.activeId === 'dialog:cancel' ? 'enter cancels' : controls.activeId === 'dialog:confirm' ? 'enter confirms' : '';
  drawSpans(frame, end + 1, bottom + 1, Math.max(0, x + width - end - 1), [span(hint, ink(look.faint))]);
}

const HELP: ReadonlyArray<readonly [string, string]> = [
  ['arrows, tab', 'move between buttons'],
  ['enter', 'press the highlighted one'],
  ['esc', 'back'],
  ['1 2 3 4 5', 'Apps, Map, Databases, Logs, Activity'],
  ['/', 'find an app, or search the logs'],
  ['d', 'deploy the open app'],
  ['wheel, page up/down', 'scroll'],
  ['r', 'refresh now'],
  ['q', 'quit; a running command carries on'],
];

export function drawHelp(frame: Frame, controls: Controls, close: () => void): void {
  dimPage();
  const box = center(frame.rect, Math.min(78, frame.rect.columns), Math.min(frame.rect.rows, HELP.length + 9));
  card(frame, box, look.card);
  controls.reset();
  controls.add('help:close', frame.rect, close);
  const x = box.x + 4;
  const width = box.columns - 8;
  drawSpans(frame, x, box.y + 2, width, [span('Help', { bold: true }), span('   Everything you can click works from the keyboard too.', ink(look.soft))]);
  const room = Math.max(0, box.rows - 8);
  HELP.slice(0, room).forEach(([keys, action], index) => {
    drawSpans(frame, x, box.y + 4 + index, width, [span(keys.padEnd(22)), span(action, ink(look.soft))]);
  });
  drawSpans(frame, x, box.y + box.rows - 3, width, [span('Hold Shift (Option on macOS) and drag to select text.', ink(look.faint))]);
}

export function runBadge(run: CommandRun, now: number): Spans {
  const [mark, label, color] = run.state === 'running'
    ? [spinner(now), 'Running', look.accent]
    : run.state === 'done' ? ['✓', 'Done', look.ok] : ['✗', 'Failed', look.bad];
  return [span(`${mark} ${label}`, ink(color, { bold: true })), span(`  ${duration(run.elapsedSeconds())}`, ink(look.soft))];
}

/** Rows of a run's page that are not output. */
export const RUN_CHROME = 7;

function outputColor(line: string): string {
  const mark = /^\s*(\S)/.exec(line)?.[1] ?? '';
  return '✗■✖'.includes(mark) && mark !== '' ? look.bad : '✓◆'.includes(mark) && mark !== '' ? look.ok : mark === '▲' ? look.warn : mark === '│' ? look.faint : look.text;
}

/** One command: what it is, its output, and what to do next. */
export function drawRun(frame: Frame, rect: Rect, controls: Controls, run: CommandRun, view: { offset: number; buttons: readonly Button[]; back: () => void; now: number }): void {
  drawLink(frame, controls, rect.x, rect.y, '← Back', 'run:back', view.back);
  drawEnds(frame, { ...rect, y: rect.y + 1, rows: 1 }, [span(run.request.title, { bold: true })], []);
  drawSpans(frame, rect.x, rect.y + 2, rect.columns, runBadge(run, view.now));
  const end = rect.x + rect.columns;
  const width = view.buttons.reduce((sum, button) => sum + widthOf(button.label) + 7, -1);
  if (view.buttons.length > 0 && width <= rect.columns - 24) {
    drawButtons(frame, controls, { x: end - width, y: rect.y, columns: width, rows: TALL_ROWS }, view.buttons);
  } else {
    drawButtons(frame, controls, { ...rect, y: rect.y + 3, rows: 1 }, view.buttons);
  }
  const box: Rect = { ...rect, y: rect.y + 4, rows: rect.rows - 4 };
  const body = card(frame, box, look.rail);
  drawSpans(frame, body.x, body.y, body.columns, [span('$ ', ink(look.accent)), span(run.command, ink(look.soft))]);
  if (run.running) {
    sweep(frame, body.x, body.y + 1, body.columns, view.now);
  } else {
    text(frame, body.x, body.y + 1, '━'.repeat(body.columns), ink(mix(look.rail, run.state === 'done' ? look.ok : look.bad, 0.6)));
  }
  const lines = run.lines();
  const rows = Math.max(0, body.rows - 2);
  if (lines.length === 0) {
    drawSpans(frame, body.x, body.y + 2, body.columns, [span(run.running ? 'Starting…' : 'It printed nothing.', ink(look.faint))]);
    return;
  }
  const last = Math.max(0, lines.length - view.offset);
  lines.slice(Math.max(0, last - rows), last).forEach((line, index) => {
    drawSpans(frame, body.x, body.y + 2 + index, body.columns, [span(line, ink(outputColor(line)))]);
  });
}

export function drawActivityPage(
  frame: Frame,
  rect: Rect,
  controls: Controls,
  view: { runs: readonly CommandRun[]; events: readonly Spans[]; scroll: number; open: (run: CommandRun) => void; now: number },
): void {
  drawSpans(frame, rect.x, rect.y, rect.columns, [span('Activity', { bold: true })]);
  drawSpans(frame, rect.x, rect.y + 1, rect.columns, [span('What you ran, and what the servers did, since the dashboard opened.', ink(look.soft))]);
  const area: Rect = { ...rect, y: rect.y + 3, rows: rect.rows - 3 };
  const newest = [...view.runs].reverse();
  const top = Math.min(Math.max(1, newest.length) + 3, Math.floor(area.rows / 2));
  const body = titled(frame, card(frame, { ...area, rows: top }), 'Commands');
  if (newest.length === 0) {
    drawSpans(frame, body.x, body.y, body.columns, [span('Nothing yet. Deploys, restarts and rollbacks appear here with their output.', ink(look.faint))]);
  }
  newest.slice(0, body.rows).forEach((run, index) => {
    const line: Rect = { x: body.x - 1, y: body.y + index, columns: body.columns + 2, rows: 1 };
    if (controls.add(`run:${view.runs.length - index}`, line, () => view.open(run))) {
      surface(frame, line, look.raised);
    }
    drawEnds(frame, { ...line, x: body.x, columns: body.columns }, [span(run.request.title), span(`  ${run.command}`, ink(look.faint))], runBadge(run, view.now));
  });
  const events = titled(frame, card(frame, { ...area, y: area.y + top, rows: area.rows - top }), 'On the servers');
  if (view.events.length === 0) {
    drawSpans(frame, events.x, events.y, events.columns, [span('All quiet.', ink(look.faint))]);
  }
  view.events.slice(view.scroll, view.scroll + events.rows).forEach((line, index) => drawSpans(frame, events.x, events.y + index, events.columns, line));
}
