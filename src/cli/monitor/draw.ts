import {
  drawBox,
  drawMeter,
  mergeStyles,
  paint,
  text,
  truncate,
  widthOf,
  type Frame,
  type Rect,
  type StyleInput,
} from '../../vendor/tui.js';
import { thresholdColor } from './charts.js';
import { style } from './theme.js';

/** A run of text in one style. A line is a list of them. */
export interface Span {
  text: string;
  style?: StyleInput;
}

export type Spans = readonly Span[];

export function span(value: string, look?: StyleInput): Span {
  return { text: value, style: look };
}

export function spansWidth(spans: Spans): number {
  return spans.reduce((sum, part) => sum + widthOf(part.text), 0);
}

/** One line of spans, cut with an ellipsis at `columns`. Returns the column after it. */
export function drawSpans(frame: Frame, x: number, y: number, columns: number, spans: Spans, base: StyleInput = {}): number {
  let at = x;
  for (const part of spans) {
    const room = x + columns - at;
    if (room <= 0) {
      break;
    }
    const value = truncate(part.text, room);
    at = text(frame, at, y, value, mergeStyles(base, part.style ?? {}));
    if (value !== part.text) {
      break;
    }
  }
  return at;
}

/** Draws `left` and `right` on one line. The right side keeps its room; the left is cut first. */
export function drawEnds(frame: Frame, rect: Rect, left: Spans, right: Spans): void {
  const width = Math.min(rect.columns, spansWidth(right));
  drawSpans(frame, rect.x, rect.y, Math.max(0, rect.columns - width - (width > 0 ? 2 : 0)), left);
  drawSpans(frame, rect.x + rect.columns - width, rect.y, width, right);
}

/** Cells a panel spends on its edges and padding: columns, then rows. */
export const PANEL_INSET = 4;
export const PANEL_EDGES = 2;

export interface PanelOptions {
  title: string;
  subtitle?: Spans;
  right?: Spans;
  /** Marks where the keys act. */
  focused?: boolean;
}

/** A titled box. Returns the rect for its content. */
export function drawPanel(frame: Frame, rect: Rect, options: PanelOptions): Rect {
  if (rect.columns < PANEL_INSET || rect.rows < PANEL_EDGES) {
    return { ...rect, columns: 0, rows: 0 };
  }
  drawBox(frame.cells, rect, { style: frame.styles.style(options.focused === true ? style.accent : style.border) });
  const left: Span[] = [span(' '), span(options.title, options.focused === true ? style.accentBold : style.bold), span(' ')];
  if (options.subtitle !== undefined) {
    left.push(...options.subtitle, span(' '));
  }
  const room = rect.columns - 4;
  const leftWidth = Math.min(room, spansWidth(left));
  drawSpans(frame, rect.x + 2, rect.y, leftWidth, left);
  if (options.right !== undefined) {
    const right = [span(' '), ...options.right, span(' ')];
    const width = spansWidth(right);
    // A badge that would run into the title is left out rather than cut in half.
    if (leftWidth + width < room) {
      drawSpans(frame, rect.x + rect.columns - 2 - width, rect.y, width, right);
    }
  }
  return { x: rect.x + 2, y: rect.y + 1, columns: rect.columns - PANEL_INSET, rows: rect.rows - PANEL_EDGES };
}

export interface Column {
  key: string;
  header: string;
  /** The widest it gets. A table gives a column less when its cells need less. */
  width: number;
  align?: 'left' | 'right';
  /**
   * Narrow terminals drop columns rather than cut them all: higher numbers go
   * first. Columns without a priority are the ones the table is for and stay.
   */
  drop?: number;
}

const MIN_FIRST_COLUMN = 8;
const COLUMN_GAP = 2;

/** The columns that fit in `available` cells after `reserved` (gutters). */
export function fitColumns(columns: readonly Column[], available: number, reserved: number = 0): Column[] {
  let kept = [...columns];
  const total = (): number => reserved + kept.reduce((sum, column) => sum + column.width, 0);
  const droppable = columns
    .filter((column) => column.drop !== undefined)
    .sort((a, b) => (b.drop ?? 0) - (a.drop ?? 0));
  for (const column of droppable) {
    if (total() <= available) {
      break;
    }
    kept = kept.filter((candidate) => candidate !== column);
  }
  // Still too wide with only the essentials: the first column (a name) gives up the difference.
  const over = total() - available;
  if (over > 0 && kept.length > 0) {
    kept[0] = { ...kept[0], width: Math.max(MIN_FIRST_COLUMN, kept[0].width - over) };
  }
  return kept;
}

export interface Row {
  /** Marker and status dot, in the gutter before the first column. */
  lead?: Spans;
  cells: Record<string, Spans>;
  selected?: boolean;
  onPress?: () => void;
}

/** Where a click does something, collected while a frame is drawn. */
export interface Hit {
  rect: Rect;
  run: () => void;
}

export interface TableOptions {
  columns: readonly Column[];
  rows: readonly Row[];
  /** Width of the gutter `lead` is drawn in. */
  gutter?: number;
  /** Collects the rows that take clicks. */
  hits?: Hit[];
}

/** Headings and one line per row, as many as fit. */
export function drawTable(frame: Frame, rect: Rect, options: TableOptions): void {
  const { rows, gutter = 0 } = options;
  const sized = options.columns.map((column) => {
    const widest = Math.max(widthOf(column.header), ...rows.map((row) => spansWidth(row.cells[column.key] ?? [])));
    return { ...column, width: Math.min(column.width, widest) + COLUMN_GAP };
  });
  const columns = fitColumns(sized, rect.columns + COLUMN_GAP, gutter);

  const drawRow = (y: number, cellsOf: (column: Column) => Spans, base: StyleInput): void => {
    let x = rect.x + gutter;
    for (const column of columns) {
      const width = Math.min(column.width - COLUMN_GAP, rect.x + rect.columns - x);
      const spans = cellsOf(column);
      const indent = column.align === 'right' ? Math.max(0, width - spansWidth(spans)) : 0;
      drawSpans(frame, x + indent, y, width - indent, spans, base);
      x += column.width;
    }
  };

  if (rect.rows <= 0) {
    return;
  }
  drawRow(rect.y, (column) => [span(column.header, style.muted)], {});
  rows.slice(0, rect.rows - 1).forEach((row, index) => {
    const line: Rect = { x: rect.x, y: rect.y + 1 + index, columns: rect.columns, rows: 1 };
    // The tint is null until the terminal reports its background; the marker says it too.
    const base = row.selected === true ? (frame.tint ?? {}) : {};
    if (row.selected === true) {
      paint(frame, line, base);
    }
    if (row.lead !== undefined) {
      drawSpans(frame, line.x, line.y, gutter, row.lead, base);
    }
    drawRow(line.y, (column) => row.cells[column.key] ?? [], row.selected === true ? mergeStyles(base, style.bold) : base);
    if (row.onPress !== undefined) {
      options.hits?.push({ rect: line, run: row.onPress });
    }
  });
}

const THRESHOLD_STYLE = { green: style.ok, yellow: style.warn, red: style.bad } as const;

/** `CPU ████░░░░ 42%`, coloured by how full it is, with an optional note after it. */
export function drawGauge(frame: Frame, rect: Rect, label: string, share: number, note: Spans = []): void {
  if (rect.rows <= 0) {
    return;
  }
  const look = THRESHOLD_STYLE[thresholdColor(share)];
  const labelWidth = 5;
  const noteWidth = note.length === 0 ? 0 : spansWidth(note) + 2;
  const bar = Math.max(0, rect.columns - labelWidth - 5 - noteWidth);
  text(frame, rect.x, rect.y, label, style.muted, rect);
  drawMeter(frame, { x: rect.x + labelWidth, y: rect.y, columns: bar, rows: 1 }, share, { style: look, track: style.border });
  const percent = `${Math.round(Math.max(0, Math.min(1, share)) * 100)}%`.padStart(5);
  const at = text(frame, rect.x + labelWidth + bar, rect.y, percent, look, rect);
  drawSpans(frame, at + 2, rect.y, noteWidth, note);
}

/** The slice of a list that keeps the selected row in view. */
export function windowAround(total: number, selected: number, room: number): { start: number; end: number } {
  const size = Math.max(1, room);
  const start = Math.min(Math.max(0, selected - Math.floor(size / 2)), Math.max(0, total - size));
  return { start, end: Math.min(total, start + size) };
}
