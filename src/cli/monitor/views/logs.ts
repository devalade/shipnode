import { mergeStyles, type Frame, type Rect, type StyleInput } from '../../../vendor/tui.js';
import type { FilteredLog, LevelCounts, LogFilter } from '../../../domain/observe/log-filter.js';
import type { LogLevel, LogLine } from '../../../domain/observe/log-line.js';
import type { SourceHealth } from '../../../services/observe/log-stream.js';
import { drawEnds, drawPanel, drawSpans, PANEL_EDGES, span, type Span, type Spans } from '../draw.js';
import { glyph, serverStyle, style } from '../theme.js';

const MAX_LABEL = 28;

/** `server app:process`, showing only the parts that vary in what is on screen. */
export function sourceLabel(line: LogLine, showServer: boolean, showApp: boolean): string {
  const head = [showServer ? line.server : null, showApp ? line.app : null].filter((part) => part !== null).join(' ');
  // PM2 names a process `<app>-<process>`; the app is already in the label (or implied).
  const short = line.process?.startsWith(`${line.app}-`) === true ? line.process.slice(line.app.length + 1) : line.process;
  const who = short === null || short === line.app ? null : short;
  const label = who === null ? head : head === '' ? who : `${head}:${who}`;
  return label.length > MAX_LABEL ? `${label.slice(0, MAX_LABEL - 1)}…` : label;
}

/** Rows the full view spends on anything but lines: edges, filters, search. */
export const LOG_CHROME = PANEL_EDGES + 2;

export interface LogsView {
  filtered: FilteredLog;
  filter: LogFilter;
  /** Lines in the buffer before filtering, for "12 of 340". */
  total: number;
  /** Every server, in a stable order, for its colour. */
  servers: readonly string[];
  showServer: boolean;
  showApp: boolean;
  /** Lines scrolled back from the newest; 0 follows the tail. */
  offset: number;
  frozen: boolean;
  typing: boolean;
  counts: LevelCounts;
  health: readonly SourceHealth[];
  /** False until it is known what there is to follow. */
  ready: boolean;
}

function levelLabel(filter: LogFilter): string | null {
  if (filter.minLevel === null) {
    return null;
  }
  return filter.minLevel === 'error' ? 'error' : `≥${filter.minLevel}`;
}

function levelStyle(level: LogLevel): StyleInput | undefined {
  if (level === 'error') {
    return style.bad;
  }
  return level === 'warn' ? style.warn : undefined;
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour12: false });
}

export function streamBadge(view: LogsView): Spans {
  if (view.frozen) {
    return [span(`${glyph.pause} paused${view.offset > 0 ? ` ${glyph.sep} ↑${view.offset}` : ''}`, { ...style.warn, bold: true })];
  }
  if (view.health.length === 0) {
    return [span(view.ready ? 'no streams' : `${glyph.unknown} starting`, style.muted)];
  }
  const troubled = view.health.filter((entry) => entry.state !== 'live');
  if (troubled.length === 0) {
    return [span(`≋ ${view.health.length} live`, style.ok)];
  }
  const [first] = troubled;
  const more = troubled.length > 1 ? ` +${troubled.length - 1}` : '';
  return [span(`${glyph.alert} ${first.server}${first.app === '' ? '' : `/${first.app}`} ${first.state}${more}`, style.warn)];
}

function emptyText(view: LogsView): string {
  if (view.health.length === 0) {
    return view.ready ? 'No log source could be opened. Check that the servers are reachable.' : 'Opening log streams…';
  }
  return view.total === 0 ? 'Waiting for the first line…' : 'Nothing matches these filters.';
}

/** The full view: filters, search, and the merged lines of every server. */
export function drawLogs(frame: Frame, rect: Rect, view: LogsView): void {
  const { filter, filtered, total, counts, typing } = view;
  const count = filtered.lines.length === total ? String(total) : `${filtered.lines.length} of ${total}`;
  const body = drawPanel(frame, rect, {
    title: 'Logs',
    subtitle: [span(`${count} lines`, style.muted)],
    right: streamBadge(view),
    focused: true,
  });

  const chip = (label: string, value: string | null): Span[] => [
    span(`${label} `, style.muted),
    span(`${value ?? 'all'}   `, value === null ? style.muted : { ...style.info, bold: true }),
  ];
  drawEnds(
    frame,
    { ...body, rows: 1 },
    [...chip('server', filter.server), ...chip('app', filter.app), ...chip('proc', filter.process), ...chip('level', levelLabel(filter))],
    [
      span(`${counts.error} err`, counts.error > 0 ? { ...style.bad, bold: true } : style.muted),
      span(`  ${counts.warn} warn`, counts.warn > 0 ? { ...style.warn, bold: true } : style.muted),
    ],
  );

  const search: Span[] = [span('/ ', typing ? style.accentBold : style.muted)];
  if (filter.query === '' && !typing) {
    search.push(span('search: text, /regex/, !exclude', style.muted));
  } else {
    search.push(span(filter.query, filtered.queryError === undefined ? style.bold : { ...style.bad, bold: true }));
    if (typing) {
      search.push(span('▌', style.accent));
    }
  }
  if (filtered.queryError !== undefined) {
    search.push(span(`  ${filtered.queryError}`, style.bad));
  } else if (filter.query !== '') {
    search.push(span(`   ${filter.mode === 'hide' ? 'hiding' : 'dimming'} non-matches (m)`, style.muted));
  }
  drawSpans(frame, body.x, body.y + 1, body.columns, search);

  drawLines(frame, { ...body, y: body.y + 2, rows: Math.max(0, body.rows - 2) }, view);
}

/** The newest lines under another view, with the active filters named in the title. */
export function drawLogStrip(frame: Frame, rect: Rect, view: LogsView): void {
  const { filter } = view;
  const scope = [filter.server, filter.app, filter.process, levelLabel(filter), filter.query === '' ? null : `/${filter.query}`]
    .filter((part) => part !== null)
    .join(` ${glyph.sep} `);
  const body = drawPanel(frame, rect, {
    title: 'Logs',
    subtitle: [span(scope === '' ? 'all' : scope, style.muted)],
    right: streamBadge(view),
  });
  drawLines(frame, body, { ...view, offset: 0 });
}

export function drawLines(frame: Frame, rect: Rect, view: LogsView): void {
  if (rect.rows <= 0) {
    return;
  }
  const { lines, matched } = view.filtered;
  const end = Math.max(0, lines.length - view.offset);
  const visible = lines.slice(Math.max(0, end - rect.rows), end);
  if (visible.length === 0) {
    drawSpans(frame, rect.x, rect.y, rect.columns, [span(emptyText(view), style.muted)]);
    return;
  }
  const labels = visible.map((line) => sourceLabel(line, view.showServer, view.showApp));
  const labelWidth = Math.max(...labels.map((label) => label.length));
  const dimming = view.filter.mode === 'dim' && view.filter.query !== '';

  visible.forEach((line, index) => {
    const hit = dimming && matched.has(line.id);
    const faded = dimming && !hit;
    const tone = levelStyle(line.level);
    const plain = tone ?? (line.levelKnown ? {} : style.muted);
    const spans: Span[] = [span(`${clock(line.at)} `, style.muted)];
    if (labelWidth > 0) {
      const look = serverStyle(line.server, view.servers);
      spans.push(span(`${labels[index].padEnd(labelWidth)} `, faded ? mergeStyles(look, style.muted) : look));
    }
    spans.push(
      span('│ ', faded ? style.border : (tone ?? style.border)),
      span(line.text, hit ? { ...style.info, bold: true } : faded ? style.muted : plain),
    );
    drawSpans(frame, rect.x, rect.y + index, rect.columns, spans);
  });
}
