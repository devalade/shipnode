/**
 * The parts of tui (https://github.com/vercel-labs/tui) the dashboard draws with.
 *
 * `scripts/bundle-tui.mjs` replaces the compiled form of this file with a
 * bundle, so the published package carries tui instead of depending on it: the
 * npm package brings a 440 MB compiler and asks for Node 24 (ADR 0042). Import
 * tui from here, never from 'tui', or the published CLI will not find it.
 */
export {
  center,
  createTestApp,
  drawBox,
  drawMeter,
  drawSparkline,
  mergeStyles,
  paint,
  runApp,
  split,
  text,
  truncate,
  widthOf,
} from 'tui';
export type { Frame, Key, Rect, StyleInput } from 'tui';
