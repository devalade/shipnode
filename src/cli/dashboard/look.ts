import { mergeStyles, paint, text, widthOf, type Frame, type Rect, type StyleInput } from '../../vendor/tui.js';
import { drawSpans, type Spans } from '../monitor/draw.js';

/**
 * How the dashboard looks: ShipNode's own colours on surfaces, not boxes.
 *
 * Orange means "press this" or "you are here". Blue is data. Green, yellow and
 * red are states. Nothing else has a colour.
 */
export interface Palette {
  bg: string;
  rail: string;
  card: string;
  raised: string;
  text: string;
  soft: string;
  faint: string;
  accent: string;
  accentHot: string;
  onAccent: string;
  ok: string;
  warn: string;
  bad: string;
  blue: string;
}

const DARK: Palette = {
  bg: '#121212', rail: '#0b0b0b', card: '#1d1d1d', raised: '#303030',
  text: '#f4f4f4', soft: '#a3a3a3', faint: '#5e5e5e',
  accent: '#ff611b', accentHot: '#ff8a52', onAccent: '#1a0a03',
  ok: '#5fd08f', warn: '#f5c451', bad: '#ff5d64', blue: '#8cc4ff',
};
const LIGHT: Palette = {
  bg: '#fbfbfb', rail: '#f0f0f0', card: '#ececec', raised: '#d9d9d9',
  text: '#191919', soft: '#5a5a5a', faint: '#a0a0a0',
  accent: '#f2550f', accentHot: '#d84600', onAccent: '#ffffff',
  ok: '#1c8a4b', warn: '#9a6400', bad: '#c92a35', blue: '#2a6fbd',
};

/** The palette of the frame being drawn: light on a terminal that says its background is light. */
export const look: Palette = { ...DARK };

function channels(color: string): [number, number, number] {
  const value = Number.parseInt(color.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

/** `from` moved a share of the way to `to`. */
export function mix(from: string, to: string, share: number): string {
  const a = channels(from);
  const b = channels(to);
  const at = Math.max(0, Math.min(1, share));
  return `#${a.map((channel, index) => Math.round(channel + (b[index] - channel) * at).toString(16).padStart(2, '0')).join('')}`;
}

// ── Surfaces ─────────────────────────────────────────────────────
//
// Text is drawn without a background. What it sits on is kept beside the cells
// and joined to them at the end, so a view never says what is behind its words.

let columns = 0;
let ground = new Uint16Array(0);
let veiled = new Uint8Array(0);
let grounds: string[] = [];
const VEILED = 1;
/** Only the background is veiled. */
const BEHIND = 2;

export function beginFrame(frame: Frame): void {
  const { background, rect } = frame;
  const light = background !== null && channels(background).reduce((sum, channel) => sum + channel, 0) > 3 * 140;
  Object.assign(look, light ? LIGHT : DARK);
  columns = rect.columns;
  ground = new Uint16Array(rect.columns * rect.rows);
  veiled = new Uint8Array(rect.columns * rect.rows);
  grounds = [];
  surface(frame, rect, look.bg);
}

/** Clears `rect` and gives what is drawn on it this background. */
export function surface(frame: Frame, rect: Rect, color: string): void {
  let id = grounds.indexOf(color);
  if (id === -1) {
    id = grounds.push(color) - 1;
  }
  paint(frame, rect);
  const right = Math.min(columns, rect.x + rect.columns);
  for (let y = Math.max(0, rect.y); y < Math.min(frame.rect.rows, rect.y + rect.rows); y += 1) {
    ground.fill(id, y * columns + Math.max(0, rect.x), Math.max(y * columns + Math.max(0, rect.x), y * columns + right));
    veiled.fill(0, y * columns + Math.max(0, rect.x), Math.max(y * columns + Math.max(0, rect.x), y * columns + right));
  }
}

function surfaceAt(x: number, y: number): string {
  return grounds[ground[y * columns + x] ?? 0] ?? look.bg;
}

/** Everything drawn so far steps back, for a question in front of it. */
export function dimPage(): void {
  veiled.fill(VEILED);
}

const RGB = 0x1000000;
const ATTRIBUTE = { bold: 1, dim: 2, italic: 4, underline: 8, inverse: 16, strikethrough: 32 } as const;

/** The monitor's views draw with the terminal's 16 colours; here they take the palette's. */
function colorOf(value: number): string {
  switch (value) {
    case -1: case 7: case 15: return look.text;
    case 1: case 9: return look.bad;
    case 2: return look.ok;
    case 3: case 11: return look.warn;
    case 4: return mix(look.blue, look.accent, 0.35);
    case 5: return mix(look.blue, look.bad, 0.45);
    case 8: return look.faint;
    case 10: return mix(look.ok, look.blue, 0.5);
    case RGB | 0xd6a85d: return look.accent;
    default: return value >= RGB ? `#${(value - RGB).toString(16).padStart(6, '0')}` : look.blue;
  }
}

/** Joins every cell to its surface. The last thing a frame does. */
export function endFrame(frame: Frame): void {
  const { cells, styles } = frame;
  const known = new Map<number, number>();
  for (let at = 0; at < ground.length; at += 1) {
    const id = cells.styles[at];
    const key = (id * 1024 + ground[at]) * 4 + veiled[at];
    let joined = known.get(key);
    if (joined === undefined) {
      const attributes = styles.attributes[id];
      const has = (name: keyof typeof ATTRIBUTE): boolean => (attributes & ATTRIBUTE[name]) !== 0;
      const own = styles.backgrounds[id];
      let bg = own === -1 ? grounds[ground[at]] : colorOf(own);
      const plain = styles.foregrounds[id] === -1;
      let fg = has('dim') && plain ? look.soft : colorOf(styles.foregrounds[id]);
      if (has('dim') && !plain) {
        fg = mix(fg, bg, 0.4);
      }
      if (veiled[at] !== 0) {
        bg = mix(bg, look.rail, 0.7);
      }
      if (veiled[at] === VEILED) {
        fg = mix(fg, bg, 0.72);
      }
      joined = styles.style({
        fg: hex(fg), bg: hex(bg), bold: has('bold'), italic: has('italic'), underline: has('underline'),
        inverse: has('inverse'), strikethrough: has('strikethrough'), link: styles.links[id],
      });
      known.set(key, joined);
    }
    cells.styles[at] = joined;
  }
}

// ── Shapes ───────────────────────────────────────────────────────

/** Cells a card spends on its edges: rows, then columns. */
export const CARD_EDGES = 2;
export const CARD_INSET = 4;

/** Half a row of a card's colour. The other half shows what is behind it, dimmed if that is. */
export function edge(frame: Frame, rect: Rect, y: number, half: '▄' | '▀', color: string): void {
  text(frame, rect.x, y, half.repeat(rect.columns), ink(color));
  for (let x = Math.max(0, rect.x); x < Math.min(columns, rect.x + rect.columns); x += 1) {
    const at = y * columns + x;
    if (veiled[at] === VEILED) {
      veiled[at] = BEHIND;
    }
  }
}

/** A raised area. Its top and bottom edges are half a row, so it breathes without spending lines. */
export function card(frame: Frame, rect: Rect, color: string = look.card): Rect {
  if (rect.rows < 3 || rect.columns < CARD_INSET) {
    surface(frame, rect, color);
    return { x: rect.x + 2, y: rect.y, columns: Math.max(0, rect.columns - CARD_INSET), rows: rect.rows };
  }
  edge(frame, rect, rect.y, '▄', color);
  surface(frame, { ...rect, y: rect.y + 1, rows: rect.rows - 2 }, color);
  edge(frame, rect, rect.y + rect.rows - 1, '▀', color);
  return { x: rect.x + 2, y: rect.y + 1, columns: rect.columns - CARD_INSET, rows: rect.rows - CARD_EDGES };
}

/** A palette colour as tui wants it. */
export function hex(color: string): `#${string}` {
  return `#${color.slice(1)}`;
}

export function ink(color: string, more: StyleInput = {}): StyleInput {
  return mergeStyles({ fg: hex(color) }, more);
}

/** A card's quiet title, with an optional note at its right. Returns what is left under it. */
export function titled(frame: Frame, body: Rect, title: string, right: Spans = []): Rect {
  const width = right.reduce((sum, part) => sum + widthOf(part.text), 0);
  drawSpans(frame, body.x, body.y, Math.max(0, body.columns - width - 1), [{ text: title, style: ink(look.soft) }]);
  if (width < body.columns - widthOf(title)) {
    drawSpans(frame, body.x + body.columns - width, body.y, width, right);
  }
  return { ...body, y: body.y + 1, rows: Math.max(0, body.rows - 1) };
}

// Five pixels tall, two to a cell. The one display face; everything else is the terminal's own.
const FACE: Record<string, readonly string[]> = {
  A: ['###', '# #', '###', '# #', '# #'],
  B: ['## ', '# #', '## ', '# #', '## '],
  C: ['###', '#  ', '#  ', '#  ', '###'],
  D: ['## ', '# #', '# #', '# #', '## '],
  E: ['###', '#  ', '## ', '#  ', '###'],
  F: ['###', '#  ', '## ', '#  ', '#  '],
  G: ['###', '#  ', '# #', '# #', '###'],
  H: ['# #', '# #', '###', '# #', '# #'],
  I: ['#', '#', '#', '#', '#'],
  J: ['  #', '  #', '  #', '# #', '###'],
  K: ['# #', '# #', '## ', '# #', '# #'],
  L: ['#  ', '#  ', '#  ', '#  ', '###'],
  M: ['#   #', '## ##', '# # #', '#   #', '#   #'],
  N: ['#  #', '## #', '# ##', '#  #', '#  #'],
  O: ['###', '# #', '# #', '# #', '###'],
  P: ['###', '# #', '###', '#  ', '#  '],
  Q: ['###', '# #', '# #', '###', '  #'],
  R: ['###', '# #', '## ', '# #', '# #'],
  S: ['###', '#  ', '###', '  #', '###'],
  T: ['###', ' # ', ' # ', ' # ', ' # '],
  U: ['# #', '# #', '# #', '# #', '###'],
  V: ['# #', '# #', '# #', '# #', ' # '],
  W: ['#   #', '#   #', '# # #', '## ##', '#   #'],
  X: ['# #', '# #', ' # ', '# #', '# #'],
  Y: ['# #', '# #', '###', ' # ', ' # '],
  Z: ['###', '  #', ' # ', '#  ', '###'],
  0: ['###', '# #', '# #', '# #', '###'],
  1: ['## ', ' # ', ' # ', ' # ', '###'],
  2: ['###', '  #', '###', '#  ', '###'],
  3: ['###', '  #', '###', '  #', '###'],
  4: ['# #', '# #', '###', '  #', '  #'],
  5: ['###', '#  ', '###', '  #', '###'],
  6: ['###', '#  ', '###', '# #', '###'],
  7: ['###', '  #', '  #', '  #', '  #'],
  8: ['###', '# #', '###', '# #', '###'],
  9: ['###', '# #', '###', '  #', '###'],
  '-': ['  ', '  ', '##', '  ', '  '], '.': [' ', ' ', ' ', ' ', '#'], '_': ['  ', '  ', '  ', '  ', '##'],
};
export const BIG_ROWS = 3;

/** Columns `value` takes in the display face, or null when it has a character the face lacks. */
export function bigWidth(value: string): number | null {
  let width = -1;
  for (const character of value.toUpperCase()) {
    const shape = FACE[character];
    if (shape === undefined) {
      return null;
    }
    width += shape[0].length + 1;
  }
  return width;
}

/** A name or number three rows tall. Returns the column after it. */
export function big(frame: Frame, x: number, y: number, value: string, color: string): number {
  let at = x;
  for (const character of value.toUpperCase()) {
    const shape = FACE[character];
    if (shape === undefined) {
      continue;
    }
    for (let row = 0; row < BIG_ROWS; row += 1) {
      const line = [...shape[0]].map((_, column) => {
        const top = shape[row * 2]?.[column] === '#';
        const bottom = shape[row * 2 + 1]?.[column] === '#';
        return top ? (bottom ? '█' : '▀') : bottom ? '▄' : ' ';
      }).join('');
      text(frame, at, y + row, line, ink(color));
    }
    at += shape[0].length + 1;
  }
  return at;
}

/** A big number with its unit at its foot. */
export function bigNumber(frame: Frame, x: number, y: number, value: string, unit: string): number {
  return text(frame, big(frame, x, y, value, look.text), y + BIG_ROWS - 1, unit, ink(look.soft));
}

const EIGHTHS = [' ', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
/** Readings a chart spans before it has that many, so the first few do not stretch across it. */
const SPAN = 10;

/**
 * Readings as a filled wave, newest at the right, bright at its crest and
 * fading into the surface. `floor` keeps a quiet app from looking busy.
 */
export function wave(frame: Frame, rect: Rect, values: readonly number[], options: { color: string; floor: number }): void {
  if (rect.rows <= 0 || rect.columns <= 0) {
    return;
  }
  const top = Math.max(options.floor, ...values) * 1.15;
  const span = Math.max(SPAN, values.length);
  const foot = rect.y + rect.rows - 1;
  const heightAt = (column: number): number | null => {
    const at = (column / Math.max(1, rect.columns - 1)) * (span - 1) - (span - values.length);
    if (at < 0 || values.length === 0) {
      return null;
    }
    const left = values[Math.floor(at)];
    // Eased between readings, so it rolls instead of zigzagging.
    const share = (1 - Math.cos((at % 1) * Math.PI)) / 2;
    const value = left + ((values[Math.ceil(at)] ?? left) - left) * share;
    return Math.max(1, Math.round((value / top) * rect.rows * 8));
  };
  const heights = Array.from({ length: rect.columns }, (_, column) => heightAt(column));
  const highest = Math.max(1, ...heights.map((height) => Math.ceil((height ?? 0) / 8)));
  heights.forEach((height, column) => {
    const x = rect.x + column;
    const under = surfaceAt(x, foot);
    if (height === null) {
      text(frame, x, foot, '▁', ink(mix(under, look.faint, 0.45)));
      return;
    }
    const crest = Math.floor((height - 1) / 8);
    for (let row = 0; row <= crest && row < rect.rows; row += 1) {
      const strength = 0.3 + 0.7 * ((row + 1) / highest);
      text(frame, x, foot - row, EIGHTHS[Math.min(8, height - row * 8)], ink(mix(under, options.color, strength)));
    }
  });
}

/** `▰▰▰▱▱`: how full something is. */
export function gauge(frame: Frame, x: number, y: number, width: number, share: number): void {
  const color = share >= 0.85 ? look.bad : share >= 0.6 ? look.warn : look.blue;
  const full = Math.max(0, Math.min(width, Math.round(share * width)));
  text(frame, x, y, '━'.repeat(full), ink(color));
  text(frame, x + full, y, '━'.repeat(width - full), ink(mix(surfaceAt(x, y), look.faint, 0.6)));
}

/** A light that sweeps along a line while something works. */
export function sweep(frame: Frame, x: number, y: number, width: number, now: number): void {
  const center = ((now / 1100) % 1.3) * width - width * 0.15;
  for (let column = 0; column < width; column += 1) {
    const near = Math.max(0, 1 - Math.abs(column - center) / (width * 0.18));
    text(frame, x + column, y, '━', ink(mix(mix(surfaceAt(x, y), look.faint, 0.5), look.accent, near)));
  }
}
