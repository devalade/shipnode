import { center, paint, type Frame, type Rect } from '../../../vendor/tui.js';
import type { ObserveEvent } from '../../../services/observe/events.js';
import { describeEvent } from '../fleet-model.js';
import { drawEnds, drawPanel, drawSpans, span, type Hit, type Span, type Spans } from '../draw.js';
import { glyph, style, type Tone } from '../theme.js';

/** `['⏎', 'open']`: a key and what it does here. */
export type Hint = readonly [keys: string, action: string];

export interface HeaderInfo {
  /** Where the user is: ['fleet'], ['fleet', 'api', 'web-1'], ['logs', 'api']. */
  crumbs: readonly string[];
  interval: number;
  polling: boolean;
  lastUpdate: string | null;
  /** Log sources being followed, once streaming has started. */
  streaming: { live: number; total: number } | null;
  now: number;
}

function ago(iso: string | null, now: number): string {
  if (iso === null) {
    return 'waiting';
  }
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return seconds < 2 ? 'just now' : `${seconds}s ago`;
}

export function drawHeader(frame: Frame, rect: Rect, info: HeaderInfo): void {
  const { crumbs, interval, polling, lastUpdate, streaming, now } = info;
  const left: Span[] = [span(`${glyph.brand} shipnode  `, style.accentBold)];
  crumbs.forEach((crumb, index) => {
    if (index > 0) {
      left.push(span(` ${glyph.crumb} `, style.muted));
    }
    left.push(span(crumb, index === crumbs.length - 1 ? style.bold : style.muted));
  });

  const stale = lastUpdate !== null && now - Date.parse(lastUpdate) > interval * 3000;
  const right: Span[] = [];
  if (streaming !== null) {
    right.push(
      span('≋', streaming.live === streaming.total ? style.ok : style.warn),
      span(` ${streaming.live}/${streaming.total} streams  `, style.muted),
    );
  }
  right.push(
    span(lastUpdate === null || polling ? glyph.unknown : glyph.ok, stale ? style.bad : lastUpdate === null ? style.muted : style.ok),
    span(` ${stale ? 'stale' : 'live'} ${glyph.sep} every ${interval}s ${glyph.sep} ${ago(lastUpdate, now)}`, style.muted),
  );
  drawEnds(frame, rect, left, right);
}

const MAX_ALERTS = 3;

export function drawAlerts(frame: Frame, rect: Rect, alerts: readonly string[]): void {
  const shown = alerts.slice(0, MAX_ALERTS).map((alert) => `${glyph.alert} ${alert}`);
  if (alerts.length > MAX_ALERTS) {
    shown.push(`+${alerts.length - MAX_ALERTS} more`);
  }
  drawSpans(frame, rect.x, rect.y, rect.columns, [span(shown.join('   '), { ...style.bad, bold: true })]);
}

export interface Flash {
  tone: Tone;
  text: string;
}

function hintSpans(hints: readonly Hint[]): Spans {
  return hints.flatMap(([keys, action], index) => [
    span(`${index > 0 ? '   ' : ''}${keys}`, style.bold),
    span(` ${action}`, style.muted),
  ]);
}

export function drawFooter(frame: Frame, rect: Rect, hints: readonly Hint[], state: { flash: Flash | null; typing: boolean }): void {
  const { flash, typing } = state;
  // While a search is typed, ? and q are part of it.
  const keys: Spans = typing ? [] : hintSpans([['?', 'help'], ['q', 'quit']]);
  const right = flash === null ? keys : [span(flash.text, style[flash.tone])];
  drawEnds(frame, rect, hintSpans(hints), right);
}

const MARK = { ok: '✓', warn: glyph.alert, bad: glyph.alert, info: glyph.sep } as const;

function clock(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '--:--:--' : date.toLocaleTimeString([], { hour12: false });
}

/** Newest first, one line per event. */
export function drawActivity(frame: Frame, rect: Rect, events: readonly ObserveEvent[]): void {
  const body = drawPanel(frame, rect, { title: 'Activity' });
  if (body.rows <= 0) {
    return;
  }
  if (events.length === 0) {
    drawSpans(frame, body.x, body.y, body.columns, [span('Nothing has changed since the dashboard opened.', style.muted)]);
    return;
  }
  [...events].reverse().slice(0, body.rows).forEach((event, index) => {
    const { tone, text } = describeEvent(event);
    drawSpans(frame, body.x, body.y + index, body.columns, [
      span(`${clock(event.at)}  `, style.muted),
      span(`${MARK[tone]} ${text}`, style[tone]),
    ]);
  });
}

export interface Confirm {
  title: string;
  lines: readonly string[];
  run: () => void;
}

export function drawConfirm(frame: Frame, confirm: Confirm, hits: Hit[], cancel: () => void): void {
  const columns = Math.min(frame.rect.columns - 2, Math.max(48, confirm.title.length + 6, ...confirm.lines.map((line) => line.length + 6)));
  const box = center(frame.rect, columns, confirm.lines.length + 5);
  paint(frame, box);
  const body = drawPanel(frame, box, { title: 'Confirm', focused: true });
  drawSpans(frame, body.x, body.y, body.columns, [span(confirm.title, { ...style.warn, bold: true })]);
  confirm.lines.forEach((line, index) => {
    drawSpans(frame, body.x, body.y + 1 + index, body.columns, [span(line, style.muted)]);
  });
  const y = body.y + body.rows - 1;
  const yes = hintSpans([['y ⏎', 'confirm']]);
  const end = drawSpans(frame, body.x, y, body.columns, yes);
  const last = drawSpans(frame, end + 3, y, body.columns, hintSpans([['n esc', 'cancel']]));
  hits.push(
    { rect: { x: body.x, y, columns: end - body.x, rows: 1 }, run: confirm.run },
    { rect: { x: end + 3, y, columns: last - end - 3, rows: 1 }, run: cancel },
  );
}

const HELP: ReadonlyArray<{ title: string; keys: readonly Hint[] }> = [
  {
    title: 'Everywhere',
    keys: [
      ['f', 'logs, scoped to the selection'],
      ['l', 'activity or log strip'],
      ['r', 'refresh now'],
      ['?', 'this help'],
      ['q', 'quit'],
    ],
  },
  {
    title: 'Fleet',
    keys: [
      ['↑ ↓', 'select, or click a row'],
      ['← →', 'page through servers'],
      ['⏎', 'open, or click again'],
    ],
  },
  {
    title: 'Replica',
    keys: [
      ['↑ ↓', 'select process or release'],
      ['⏎ x', 'restart / roll back'],
      ['esc', 'back to the fleet'],
    ],
  },
  {
    title: 'Logs',
    keys: [
      ['s S', 'server: next / previous'],
      ['a A', 'app'],
      ['p P', 'process'],
      ['v', 'level: all, ≥warn, error'],
      ['/', 'search: text, /regex/, !not'],
      ['m', 'hide or dim non-matches'],
      ['c', 'clear filters'],
      ['space', 'pause'],
      ['↑ ↓ pgup pgdn', 'scroll back'],
      ['G', 'follow newest'],
      ['C', 'clear buffer'],
      ['esc f', 'back'],
    ],
  },
];

export function drawHelp(frame: Frame): void {
  const box = center(frame.rect, Math.min(96, frame.rect.columns), 20);
  paint(frame, box);
  const body = drawPanel(frame, box, { title: 'Keys', focused: true, right: [span('any key closes', style.muted)] });
  const width = Math.floor((body.columns - 2) / 2);
  const columns = [HELP.slice(0, 3), HELP.slice(3)];
  columns.forEach((sections, side) => {
    const x = body.x + side * (width + 2);
    let y = body.y + 1;
    for (const section of sections) {
      if (y < body.y + body.rows) {
        drawSpans(frame, x, y, width, [span(section.title, style.accentBold)]);
      }
      y += 1;
      for (const [keys, action] of section.keys) {
        if (y < body.y + body.rows) {
          drawSpans(frame, x, y, width, [span(keys.padEnd(15), style.bold), span(action, style.muted)]);
        }
        y += 1;
      }
      y += 1;
    }
  });
}
