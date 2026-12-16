import { Box, Text } from 'ink';
import type { ReactNode } from 'react';
import type { FleetView, ServerSnapshot } from '../../../domain/observe/snapshot.js';
import { systemCpuPercent } from '../../../domain/observe/types.js';
import { isTimeoutError, replicaProblem, type FleetRow } from '../fleet-model.js';
import { formatBytes, formatUptime } from '../charts.js';
import { Meter } from '../components/charts.js';
import { Panel, PANEL_INSET } from '../components/Panel.js';
import { Cell, fitColumns, TableHeader, TableRow, type Column } from '../components/Table.js';
import { color, glyph, toneColor } from '../theme.js';

/** Selection marker and status dot: `❯ ● `. */
const LEAD = 4;

const APP_COLUMNS: Column[] = [
  { key: 'app', header: 'APP', width: 16 },
  { key: 'server', header: 'SERVER', width: 15 },
  { key: 'status', header: 'STATUS', width: 13 },
  { key: 'health', header: 'HTTP', width: 15, drop: 1 },
  { key: 'procs', header: 'PROCS', width: 9, align: 'right', drop: 2 },
  { key: 'release', header: 'RELEASE', width: 24, drop: 3 },
  { key: 'cpu', header: 'CPU', width: 8, align: 'right', drop: 4 },
  { key: 'mem', header: 'MEM', width: 11, align: 'right', drop: 5 },
  { key: 'restarts', header: '↻', width: 5, align: 'right', drop: 6 },
];

function replicaStatus(row: FleetRow, timedOut = false): { label: string; tone: 'bad' | 'warn' | 'ok'; reason?: string } {
  if (!row.reachable) {
    return timedOut
      ? { label: 'Timed out', tone: 'warn', reason: 'Poll timed out' }
      : { label: 'Unreachable', tone: 'bad', reason: 'Poll failed' };
  }
  const problem = row.snapshot && replicaProblem(row.snapshot);
  if (problem !== undefined) {
    return { label: 'Degraded', tone: 'bad', reason: problem };
  }
  if (row.releaseState === 'behind' || row.release === null) {
    return { label: row.release === null ? 'No release' : 'Behind', tone: 'warn', reason: undefined };
  }
  return { label: 'Running', tone: 'ok', reason: undefined };
}

function ReleaseCell({ row }: { row: FleetRow }) {
  if (row.release === null) return <Text color={color.warn}>no release</Text>;
  return (
    <Text>
      <Text color={row.releaseState === 'behind' ? color.bad : undefined}>{row.release}</Text>
      {row.releaseState === 'behind' && <Text color={color.bad} bold> behind</Text>}
    </Text>
  );
}

function rowCells(row: FleetRow, selected: boolean, status: ReturnType<typeof replicaStatus>): Record<string, ReactNode> {
  const server = <Text bold={selected} color={selected ? color.accent : undefined}>{row.server}</Text>;
  const backend = row.appType === 'backend';
  const identity = {
    app: <Text bold={selected} color={selected ? color.accent : undefined}>{row.app}</Text>,
    server,
    status: <Text color={toneColor(status.tone)}>{status.label}</Text>,
  };
  if (!row.reachable || row.error !== undefined) {
    return identity;
  }
  return {
    ...identity,
    release: <ReleaseCell row={row} />,
    procs: backend ? (
      <Text color={row.total > 0 && row.online === row.total ? undefined : color.bad}>{row.online}/{row.total}</Text>
    ) : (
      <Text dimColor>static</Text>
    ),
    cpu: backend ? `${row.cpu.toFixed(0)}%` : <Text dimColor>—</Text>,
    mem: backend ? formatBytes(row.memoryMb) : <Text dimColor>—</Text>,
    health:
      row.health === undefined ? (
        <Text dimColor>—</Text>
      ) : (
        <Text color={row.health.status === 'ok' ? color.ok : color.bad}>
          {row.health.httpCode || 'down'} <Text dimColor>{glyph.sep} {row.health.responseMs}ms</Text>
        </Text>
      ),
    restarts: <Text color={row.restarts > 0 ? color.warn : undefined} dimColor={row.restarts === 0}>{row.restarts}</Text>,
  };
}

function ReplicaRow({ row, selected, columns, timedOut }: { row: FleetRow; selected: boolean; columns: readonly Column[]; timedOut: boolean }) {
  const status = replicaStatus(row, timedOut);
  const dot = row.reachable
    ? status.tone === 'ok' ? glyph.ok : glyph.degraded
    : timedOut ? glyph.degraded : glyph.down;
  const lead = (
    <Box width={LEAD} flexShrink={0}>
      <Text color={color.accent}>{selected ? glyph.select : ' '} </Text>
      <Text color={toneColor(status.tone)}>{dot}</Text>
    </Box>
  );
  return <TableRow columns={columns} cells={rowCells(row, selected, status)} lead={lead} />;
}

interface AppsPanelProps {
  /** Outer width, for choosing which columns fit. */
  width: number;
  fleets: readonly FleetView[];
  rows: readonly FleetRow[];
  selectedKey: string | null;
  /** Body rows available; the list scrolls to keep the selection in view. */
  height: number;
  serverCount: number;
  /** Latest server polls, used to tell a poll timeout from an unreachable host. */
  servers?: readonly ServerSnapshot[];
}

/** Repeat the app name so scrolling never separates a replica from its identity. */
export function AppsPanel({ width, fleets, rows, selectedKey, height, serverCount, servers = [] }: AppsPanelProps) {
  const layout = width < 52
    ? APP_COLUMNS.slice(0, 3).map((column) => column.key === 'server' ? { ...column, width: 10 } : column)
    : APP_COLUMNS;
  const columns = fitColumns(layout, width - PANEL_INSET, LEAD);
  const timedOutServers = new Set(servers.filter((srv) => isTimeoutError(srv.error)).map((srv) => srv.server));
  const rowTimedOut = (row: FleetRow) => !row.reachable && (timedOutServers.has(row.server) || isTimeoutError(row.error));
  const down = rows.filter((row) => !row.reachable && !rowTimedOut(row)).length;
  const timedOut = rows.filter((row) => rowTimedOut(row)).length;
  const issues = rows.filter((row) => row.reachable && replicaStatus(row).tone !== 'ok').length;
  const selected = rows.find((row) => row.key === selectedKey);
  const selectedTimedOut = selected !== undefined && rowTimedOut(selected);
  const reason = selected && replicaStatus(selected, selectedTimedOut).reason;
  const split = fleets.filter((fleet) => fleet.convergence.releases.length > 1).length;
  const room = Math.max(1, height);
  const at = rows.findIndex((row) => row.key === selectedKey);
  const start = at < 0 ? 0 : Math.min(Math.max(0, at - Math.floor(room / 2)), Math.max(0, rows.length - room));
  const visible = rows.slice(start, start + room);
  const hiddenAbove = start;
  const hiddenBelow = Math.max(0, rows.length - start - room);

  return (
    <Panel
      focused
      title="Apps"
      subtitle={rows.length === 0 ? undefined : (
        <Text>
          <Text color={color.ok}>{rows.length - issues - down - timedOut} up</Text>
          {issues > 0 && <Text color={color.warn}>  {issues} flagged</Text>}
          {timedOut > 0 && <Text color={color.warn}>  {timedOut} timed out</Text>}
          {down > 0 && <Text color={color.bad}>  {down} down</Text>}
          {split > 0 && <Text color={color.bad}>  {split} split</Text>}
          {reason && <Text>  {glyph.sep} {reason}</Text>}
        </Text>
      )}
      right={hiddenAbove + hiddenBelow > 0 ? <Text dimColor>{hiddenAbove > 0 ? `↑${hiddenAbove} ` : ''}{hiddenBelow > 0 ? `↓${hiddenBelow}` : ''}</Text> : undefined}
    >
      {fleets.length === 0 ? (
        <Text dimColor>Connecting to {serverCount} server{serverCount === 1 ? '' : 's'}…</Text>
      ) : (
        <>
          <TableHeader columns={columns} lead={LEAD} />
          {visible.map((row) => (
            <ReplicaRow key={row.key} row={row} selected={row.key === selectedKey} columns={columns} timedOut={rowTimedOut(row)} />
          ))}
        </>
      )}
    </Panel>
  );
}

const SERVER_COLUMNS: Column[] = [
  { key: 'server', header: 'SERVER', width: 16 },
  { key: 'cpu', header: 'CPU', width: 16 },
  { key: 'mem', header: 'MEM', width: 16 },
  { key: 'disk', header: 'DISK', width: 16, drop: 2 },
  { key: 'load', header: 'LOAD', width: 13, drop: 3 },
  { key: 'up', header: 'UP', width: 12, drop: 4 },
];

/** Host-level facts, once per server rather than once per app on it. */
export function ServersPanel({ width, servers, expected, offset, limit }: { width: number; servers: readonly ServerSnapshot[]; expected: number; offset: number; limit: number }) {
  const columns = fitColumns(SERVER_COLUMNS, width - PANEL_INSET, 2);
  const timedOut = servers.filter((server) => isTimeoutError(server.error)).length;
  const down = servers.filter((server) => server.error !== undefined && !isTimeoutError(server.error)).length;
  return (
    <Panel
      title="Servers"
      subtitle={`${expected}${timedOut > 0 ? ` ${glyph.sep} ${timedOut} timed out` : ''}${down > 0 ? ` ${glyph.sep} ${down} down` : ''}`}
      right={expected > limit ? <Text dimColor>← →  {offset + 1}–{Math.min(offset + limit, expected)} of {expected}</Text> : undefined}
    >
      <TableHeader columns={columns} lead={2} />
      {servers.length === 0 && <Text dimColor>Waiting for the first poll…</Text>}
      {servers.slice(offset, offset + limit).map((server) => {
        const name = <Text bold>{server.server}</Text>;
        if (server.error !== undefined) {
          const timedOutServer = isTimeoutError(server.error);
          return (
            <Box key={server.server} height={1}>
              <Box width={2} flexShrink={0}><Text color={timedOutServer ? color.warn : color.bad}>{timedOutServer ? glyph.degraded : glyph.down}</Text></Box>
              <Cell width={columns[0].width}>{name}</Cell>
              <Text color={timedOutServer ? color.warn : color.bad} wrap="truncate-end">{timedOutServer ? 'Timed out' : server.error}</Text>
            </Box>
          );
        }
        const { system } = server;
        const locked = server.deployLock != null;
        return (
          <TableRow
            key={server.server}
            columns={columns}
            lead={<Box width={2} flexShrink={0}><Text color={locked ? color.warn : color.ok}>{locked ? glyph.degraded : glyph.ok}</Text></Box>}
            cells={{
              server: name,
              cpu: <Meter percent={systemCpuPercent(system)} width={8} />,
              mem: <Meter percent={system.totalMem > 0 ? system.usedMem / system.totalMem : 0} width={8} />,
              disk: <Meter percent={system.totalDisk > 0 ? system.usedDisk / system.totalDisk : 0} width={8} />,
              load: <Text>{system.load1.toFixed(2)}<Text dimColor> / {system.cores}c</Text></Text>,
              // A held lock matters more than uptime, so it takes that slot.
              up: locked
                ? <Text color={color.warn} bold>lock {server.deployLock?.ageSeconds}s</Text>
                : <Text dimColor>{formatUptime(system.uptime)}</Text>,
            }}
          />
        );
      })}
    </Panel>
  );
}

/** Rows the servers panel needs: title edge, column header, one per server, bottom edge. */
export function serversPanelHeight(count: number): number {
  return Math.max(1, count) + 3;
}
