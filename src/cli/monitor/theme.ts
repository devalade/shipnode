import type { StyleInput } from '../../vendor/tui.js';

/**
 * The dashboard's whole visual vocabulary.
 *
 * Chrome is neutral and stays out of the way; colour is spent on state, so a
 * red thing on screen always means something is wrong. The terminal's own
 * background and palette are respected, which keeps it readable on light themes.
 */
export const style = {
  /** Brand accent: titles, the selection marker. Never state. */
  accent: { fg: '#d6a85d' },
  accentBold: { fg: '#d6a85d', bold: true },
  border: { fg: 8 },
  bold: { bold: true },
  muted: { dim: true },
  ok: { fg: 2 },
  warn: { fg: 3 },
  bad: { fg: 1 },
  info: { fg: 6 },
} as const satisfies Record<string, StyleInput>;

export type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'muted';

export const glyph = {
  ok: '●',
  degraded: '◐',
  down: '○',
  unknown: '◌',
  select: '❯',
  alert: '▲',
  sep: '·',
  crumb: '›',
  brand: '◆',
  pause: '⏸',
} as const;

/** Status dot for a supervisor process state. */
export function processTone(status: string): Tone {
  if (status === 'online') {
    return 'ok';
  }
  if (status === 'errored') {
    return 'bad';
  }
  if (status === 'stopped' || status === 'stopping' || status === 'launching') {
    return 'warn';
  }
  return 'muted';
}

/** Servers keep a colour for the session, kept clear of red and yellow, which mean severity. */
const SERVER_STYLES: readonly StyleInput[] = [{ fg: 6 }, { fg: 5 }, { fg: 4 }, { fg: 10 }, { fg: 15 }];

export function serverStyle(server: string, known: readonly string[]): StyleInput {
  return SERVER_STYLES[Math.max(0, known.indexOf(server)) % SERVER_STYLES.length];
}
