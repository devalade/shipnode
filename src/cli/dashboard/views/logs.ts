import type { Frame, Rect } from '../../../vendor/tui.js';
import type { LogFacets } from '../../../domain/observe/log-filter.js';
import type { LogLevel } from '../../../domain/observe/log-line.js';
import { drawPanel, drawSpans, PANEL_EDGES, span } from '../../monitor/draw.js';
import { style } from '../../monitor/theme.js';
import { drawLines, streamBadge, type LogsView } from '../../monitor/views/logs.js';
import { drawButtons, type Button, type Controls } from '../controls.js';

/** Rows the page spends on anything but lines. */
export const LOG_PAGE_CHROME = PANEL_EDGES + 3;

export interface LogsPage {
  view: LogsView;
  facets: LogFacets;
  /** On a project's page the app is given. */
  fixedApp: boolean;
  setLevel: (level: LogLevel | null) => void;
  cycle: (dimension: 'server' | 'app' | 'process') => void;
  search: () => void;
  pause: () => void;
  copy: () => void;
}

/** The merged log with its filters as buttons. */
export function drawLogsPage(frame: Frame, rect: Rect, controls: Controls, page: LogsPage): void {
  const { view, facets } = page;
  const { filter, filtered, typing } = view;
  const row: Rect = { x: rect.x + 1, y: rect.y, columns: rect.columns - 2, rows: 1 };
  const level = (label: string, value: LogLevel | null): Button => ({
    id: `level:${label}`, label, kind: filter.minLevel === value ? 'primary' : 'normal', run: () => page.setLevel(value),
  });
  const choice = (name: 'server' | 'app' | 'process', all: string, options: readonly string[]): Button[] =>
    options.length < 2 && filter[name] === null
      ? []
      : [{ id: `filter:${name}`, label: `${filter[name] ?? all} ▾`, kind: filter[name] === null ? 'normal' : 'primary', run: () => page.cycle(name) }];
  drawButtons(frame, controls, row, [
    level('All', null),
    level('Warnings', 'warn'),
    level('Errors', 'error'),
    { id: 'pause', label: view.frozen ? 'Follow' : 'Pause', kind: view.frozen ? 'primary' : 'normal', run: page.pause },
    { id: 'copy', label: 'Copy', run: page.copy },
    ...choice('server', 'every server', facets.servers),
    ...(page.fixedApp ? [] : choice('app', 'every app', facets.apps)),
    ...choice('process', 'every process', facets.processes),
  ]);

  const field: Rect = { ...row, y: row.y + 1 };
  controls.add('search', field, page.search);
  const problem = filtered.queryError;
  drawSpans(frame, field.x, field.y, field.columns, [
    span('  / ', typing ? style.accentBold : style.muted),
    filter.query === '' && !typing ? span('Search: text, /regex/, !exclude', style.muted) : span(filter.query, problem === undefined ? style.bold : style.bad),
    ...(typing ? [span('▌', style.accent)] : []),
    ...(problem === undefined ? [] : [span(`  ${problem}`, style.bad)]),
  ]);

  const count = filtered.lines.length === view.total ? `${view.total} lines` : `${filtered.lines.length} of ${view.total} lines`;
  const body = drawPanel(frame, { ...rect, y: rect.y + 3, rows: rect.rows - 3 }, {
    title: 'Logs', subtitle: [span(count, style.muted)], right: streamBadge(view), focused: true,
  });
  drawLines(frame, body, view);
}
