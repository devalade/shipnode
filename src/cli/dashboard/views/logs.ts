import type { Frame, Rect } from '../../../vendor/tui.js';
import type { LogFacets } from '../../../domain/observe/log-filter.js';
import type { LogLevel } from '../../../domain/observe/log-line.js';
import { drawEnds, drawSpans, span } from '../../monitor/draw.js';
import { drawLines, streamBadge, type LogsView } from '../../monitor/views/logs.js';
import { drawButtons, drawButtonsRight, type Button, type Controls } from '../controls.js';
import { card, CARD_EDGES, ink, look, surface } from '../look.js';

/** Rows the page spends on anything but lines. */
export const LOG_PAGE_CHROME = CARD_EDGES + 5;

export interface LogsPage {
  view: LogsView;
  facets: LogFacets;
  /** On an app's page the app is given. */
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
  const { filter, filtered, typing, counts } = view;
  const count = filtered.lines.length === view.total ? `${view.total} lines` : `${filtered.lines.length} of ${view.total} lines`;
  drawEnds(frame, { ...rect, rows: 1 }, [span('Logs', { bold: true }), span(`  ${count}`, ink(look.soft))], streamBadge(view));

  const row: Rect = { ...rect, y: rect.y + 2, rows: 1 };
  const level = (label: string, value: LogLevel | null, total: number): Button => ({
    id: `level:${value ?? 'all'}`, label: total > 0 ? `${label} ${total}` : label, kind: filter.minLevel === value ? 'primary' : 'normal', run: () => page.setLevel(value),
  });
  const choice = (name: 'server' | 'app' | 'process', all: string, options: readonly string[]): Button[] =>
    options.length < 2 && filter[name] === null
      ? []
      : [{ id: `filter:${name}`, label: `${filter[name] ?? all} ▾`, kind: filter[name] === null ? 'normal' : 'primary', run: () => page.cycle(name) }];
  const taken = drawButtonsRight(frame, controls, row, [
    { id: 'copy', label: 'Copy', run: page.copy },
    { id: 'pause', label: view.frozen ? 'Follow' : 'Pause', kind: view.frozen ? 'primary' : 'normal', run: page.pause },
  ]);
  drawButtons(frame, controls, { ...row, columns: Math.max(0, row.columns - taken - 1) }, [
    level('All', null, 0),
    level('Warnings', 'warn', counts.warn + counts.error),
    level('Errors', 'error', counts.error),
    ...choice('server', 'Every server', facets.servers),
    ...(page.fixedApp ? [] : choice('app', 'Every app', facets.apps)),
    ...choice('process', 'Every process', facets.processes),
  ]);

  const field: Rect = { ...row, y: row.y + 2 };
  const hot = controls.add('search', field, page.search);
  surface(frame, field, typing ? look.raised : hot ? look.card : look.bg);
  const problem = filtered.queryError;
  drawSpans(frame, field.x + 1, field.y, field.columns - 2, [
    span('/ ', ink(typing ? look.accent : look.faint)),
    filter.query === '' && !typing ? span('Search: text, /regex/, !exclude', ink(look.faint)) : span(filter.query, ink(problem === undefined ? look.text : look.bad)),
    ...(typing ? [span('▏', ink(look.accent))] : []),
    ...(problem === undefined ? [] : [span(`  ${problem}`, ink(look.bad))]),
  ]);
  drawLines(frame, card(frame, { ...rect, y: rect.y + 5, rows: rect.rows - 5 }, look.rail), view);
}
