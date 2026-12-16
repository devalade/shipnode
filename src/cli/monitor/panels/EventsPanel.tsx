import { Box, Text } from 'ink';
import type { ObserveEvent } from '../../../services/observe/events.js';
import { describeEvent } from '../fleet-model.js';
import { Panel } from '../components/Panel.js';
import { glyph, toneColor } from '../theme.js';

interface EventsPanelProps {
  events: readonly ObserveEvent[];
  rows?: number;
}

const MARK = { ok: '✓', warn: glyph.alert, bad: glyph.alert, info: glyph.sep } as const;

const LABEL: Record<ObserveEvent['kind'], string> = {
  'health-failing': 'ISSUE',
  'health-recovered': 'RECOVERY',
  'server-unreachable': 'ISSUE',
  'server-recovered': 'RECOVERY',
  'app-recovered': 'RECOVERY',
  'app-error': 'ISSUE',
  notice: 'ACTION',
};

const LABEL_WIDTH = 8;

function clock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '--:--:--';
  }
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** Newest first, one truncated line per event. */
export function EventsPanel({ events, rows = 5 }: EventsPanelProps) {
  const visible = [...events].reverse().slice(0, Math.max(0, rows));
  return (
    <Panel title="Activity">
      {events.length === 0 ? (
        <Text dimColor wrap="truncate-end">
          No activity yet.
        </Text>
      ) : (
        visible.map((event, index) => {
          const { tone, text } = describeEvent(event);
          return (
            <Box key={`${index}-${event.at}`} height={1} flexShrink={0} overflow="hidden">
              <Text wrap="truncate-end">
                <Text dimColor>{clock(event.at)} </Text>
                <Text color={toneColor(tone)}>
                  {LABEL[event.kind].padEnd(LABEL_WIDTH)} {MARK[tone]} {text}
                </Text>
              </Text>
            </Box>
          );
        })
      )}
    </Panel>
  );
}
