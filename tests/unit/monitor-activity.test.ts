import { renderToString } from 'ink';
import { createElement } from 'react';
import { expect, it } from 'vitest';
import { EventsPanel } from '../../src/cli/monitor/panels/EventsPanel.js';
import type { ObserveEvent } from '../../src/services/observe/events.js';

const at = '2026-12-16T10:00:00Z';
const events: ObserveEvent[] = [
  { kind: 'notice', at, message: 'Restarted API' },
  { kind: 'server-unreachable', at, server: 'west', message: 'timeout' },
  { kind: 'server-recovered', at, server: 'west' },
];

it('shows recent activity first and limits the number of rows', () => {
  const output = renderToString(createElement(EventsPanel, { events, rows: 2 }));
  expect(output).toContain('RECOVERY');
  expect(output).toContain('ISSUE');
  expect(output.indexOf('RECOVERY')).toBeLessThan(output.indexOf('ISSUE'));
  expect(output).not.toContain('Restarted API');
  expect(renderToString(createElement(EventsPanel, { events, rows: 0 }))).not.toContain('west');
  expect(renderToString(createElement(EventsPanel, { events }))).toContain('ACTION');
});
