import { applyLogFilter, countLevels, logFacets } from '../../domain/observe/log-filter.js';
import { HEALTH_ALERT_THRESHOLD, ObserveSession, type ObserveState } from '../../services/observe/session.js';
import type { ObserveEvent } from '../../services/observe/events.js';
import type { ProcessInfo, ReleaseRecord } from '../../domain/observe/types.js';
import { split, type Frame, type Key, type Rect } from '../../vendor/tui.js';
import type { FleetConnection, FleetHost } from '../observe.js';
import { restartProcess, rollbackToRelease } from './actions.js';
import { drawPanel, drawSpans, PANEL_EDGES, span, type Hit } from './draw.js';
import { accessoryState, buildFleetRows, isTimeoutError, replicaProblem, type FleetRow } from './fleet-model.js';
import { LogFeed } from './log-feed.js';
import { INITIAL_LOG_VIEW, logViewReducer, type LogViewAction, type LogViewState } from './log-view-state.js';
import { style, type Tone } from './theme.js';
import { drawActivity, drawAlerts, drawConfirm, drawFooter, drawHeader, drawHelp, type Confirm, type Flash, type Hint } from './views/chrome.js';
import { drawLogs, drawLogStrip, LOG_CHROME, type LogsView } from './views/logs.js';
import { drawOverview, serversPerPage } from './views/overview.js';
import { drawReplica } from './views/replica.js';

const FLASH_MS = 4000;
const MAX_RELEASES = 5;

export interface DashboardOptions {
  fleet: FleetConnection;
  /** Seconds between polls. */
  interval: number;
  /** Start with this app selected. */
  focusApp?: string;
  /** Something changed: draw again. */
  redraw: () => void;
  quit: () => void;
  /** Ring the terminal's bell. */
  bell?: () => void;
  now?: () => number;
}

type View = 'fleet' | 'replica' | 'logs';

/** The replica on screen, with what a keypress on it acts on. */
interface Detail {
  row: FleetRow;
  host: FleetHost;
  processes: readonly ProcessInfo[];
  releases: readonly ReleaseRecord[];
  /** Index into processes, then releases. */
  index: number;
}

/**
 * What the dashboard remembers and does; the files in `views/` only draw.
 *
 * tui draws the whole screen from state on every change, so this is plain
 * fields: a key or a poll changes them and asks for a redraw.
 */
export class Dashboard {
  private readonly session: ObserveSession;
  private readonly feed: LogFeed;
  private readonly now: () => number;

  private state: ObserveState;
  private rows: FleetRow[] = [];
  private view: View = 'fleet';
  /** Where leaving the logs goes. */
  private returnTo: Exclude<View, 'logs'> = 'fleet';
  private opened = false;
  private selectedKey: string | null = null;
  private detailIndex = 0;
  private serverPage = 0;
  private logStrip = false;
  private logs: LogViewState = INITIAL_LOG_VIEW;
  private logRows = 1;
  private columns = 80;
  private help = false;
  private confirm: Confirm | null = null;
  private flash: (Flash & { until: number }) | null = null;
  private lastEvent: ObserveEvent | undefined;
  private hits: Hit[] = [];
  private clock: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: DashboardOptions) {
    this.session = new ObserveSession({ targets: options.fleet.targets, intervalSeconds: options.interval });
    this.state = this.session.getState();
    this.feed = new LogFeed(options.fleet.hosts, options.redraw);
    this.now = options.now ?? Date.now;
    this.session.subscribe((state) => this.absorb(state));
  }

  start(): void {
    this.session.start();
    // "3s ago" and the footer message move on without a poll.
    this.clock = setInterval(this.options.redraw, 1000);
  }

  stop(): void {
    this.session.stop();
    this.feed.close();
    if (this.clock !== null) {
      clearInterval(this.clock);
      this.clock = null;
    }
  }

  /** One poll now. */
  refresh(): Promise<void> {
    return this.session.tick();
  }

  private absorb(state: ObserveState): void {
    this.state = state;
    this.rows = buildFleetRows(state.fleets);
    this.openFirst();
    this.ringOnFailure(state.events);
    this.feed.sync();
    this.options.redraw();
  }

  /** A fleet of one is not worth an overview: open it directly, once everything has answered. */
  private openFirst(): void {
    if (this.opened || this.state.lastUpdate === null || this.rows.length === 0) {
      return;
    }
    this.opened = true;
    if (this.selectedKey === null) {
      const focus = this.rows.find((row) => row.app === this.options.focusApp);
      this.selectedKey = (focus ?? this.rows[0]).key;
    }
    if (this.rows.length === 1 && this.view === 'fleet') {
      this.view = 'replica';
    }
  }

  private ringOnFailure(events: readonly ObserveEvent[]): void {
    const from = this.lastEvent === undefined ? 0 : events.indexOf(this.lastEvent) + 1;
    if (events.slice(from).some((event) => event.kind === 'health-failing')) {
      this.options.bell?.();
    }
    this.lastEvent = events[events.length - 1];
  }

  // ── What is selected ─────────────────────────────────────────────

  private selected(): FleetRow | undefined {
    return this.rows.find((row) => row.key === this.selectedKey) ?? this.rows[0];
  }

  private detail(): Detail | undefined {
    const row = this.selected();
    const host = row === undefined ? undefined : this.options.fleet.hosts.find((candidate) => candidate.name === row.server);
    if (row === undefined || host === undefined) {
      return undefined;
    }
    const processes = row.snapshot?.processes ?? [];
    const releases = (row.snapshot?.releases ?? []).slice(0, MAX_RELEASES);
    const index = Math.max(0, Math.min(this.detailIndex, processes.length + releases.length - 1));
    return { row, host, processes, releases, index };
  }

  private selectRow(delta: number): void {
    const at = Math.max(0, this.rows.findIndex((row) => row.key === this.selectedKey));
    const next = this.rows[Math.max(0, Math.min(this.rows.length - 1, at + delta))];
    this.selectedKey = next?.key ?? null;
  }

  private pressRow(key: string): void {
    if (key === this.selectedKey) {
      this.openReplica();
      return;
    }
    this.selectedKey = key;
  }

  private openReplica(): void {
    if (this.selected() === undefined) {
      return;
    }
    this.detailIndex = 0;
    this.view = 'replica';
  }

  // ── Messages ─────────────────────────────────────────────────────

  /** Say something in the footer for a moment. */
  private say(tone: Tone, text: string): void {
    this.flash = { tone, text, until: this.now() + FLASH_MS };
    this.options.redraw();
  }

  /** Say it and keep it in the activity list. */
  private notify(tone: Tone, text: string): void {
    this.say(tone, text);
    this.session.notice(text);
  }

  private accessoryNames(server: string): readonly string[] {
    return this.options.fleet.hosts.find((host) => host.name === server)?.accessoryNames ?? [];
  }

  private alerts(): string[] {
    const alerts: string[] = [];
    // A lock is only a deploy at work, so it comes after what is broken.
    const locks: string[] = [];
    for (const server of this.state.servers) {
      if (server.error !== undefined) {
        alerts.push(`${server.server} ${isTimeoutError(server.error) ? 'poll timed out' : 'unreachable'}`);
      } else if (server.deployLock !== null) {
        locks.push(`${server.server} deploy lock ${server.deployLock.ageSeconds}s`);
      }
      // A server that runs only a database has no row in the table, so this is where it shows.
      for (const name of server.error === undefined ? this.accessoryNames(server.server) : []) {
        const { tone, text } = accessoryState(server, name);
        if (tone === 'bad') {
          alerts.push(`${name} on ${server.server} ${text}`);
        }
      }
    }
    for (const row of this.rows) {
      if (row.snapshot === undefined) {
        continue;
      }
      const streak = this.session.healthFailStreak(row.server, row.app);
      const problem = replicaProblem(row.snapshot);
      if (streak >= HEALTH_ALERT_THRESHOLD && row.health?.status === 'fail') {
        alerts.push(`${row.app} on ${row.server} health failing ×${streak}`);
      } else if (problem !== undefined) {
        alerts.push(`${row.app} on ${row.server} ${problem}`);
      }
    }
    return [...alerts, ...locks];
  }

  // ── Actions ──────────────────────────────────────────────────────

  /** Enter on a process or a release: ask first, or say why not. */
  private act(): void {
    const detail = this.detail();
    if (detail === undefined || !detail.row.reachable) {
      return;
    }
    const { row, host, processes, releases, index } = detail;
    const server = this.state.servers.find((candidate) => candidate.server === row.server);
    if (server !== undefined && server.deployLock !== null) {
      this.notify('bad', `A deploy holds the lock on ${row.server} - try again when it finishes`);
      return;
    }
    if (index < processes.length) {
      this.askRestart(host, processes[index]);
      return;
    }
    const release = releases[index - processes.length];
    if (release !== undefined) {
      this.askRollback(row, host, release);
    }
  }

  private askRestart(host: FleetHost, process: ProcessInfo): void {
    const alone = process.execMode !== 'cluster' || process.instances <= 1;
    this.confirm = {
      title: `Restart ${process.pm2Name} on ${host.name}?`,
      lines: alone ? ['It is a single instance: requests in flight are dropped.'] : [],
      run: () =>
        this.run(host, `Restarting ${process.pm2Name} on ${host.name}…`, async (executor) => {
          const result = await restartProcess(executor, process.pm2Name, process.supervisor);
          return result.isOk() ? { ok: `Restarted ${process.pm2Name} on ${host.name}` } : { error: result.error.message };
        }),
    };
  }

  private askRollback(row: FleetRow, host: FleetHost, release: ReleaseRecord): void {
    const app = host.apps.find((candidate) => candidate.name === row.app);
    if (app === undefined) {
      return;
    }
    if (row.replicated) {
      this.notify('warn', `Rolling back one replica would split ${row.app} - use 'shipnode rollback'`);
      return;
    }
    if (release.status !== 'success') {
      this.notify('warn', 'That release failed to deploy - pick a successful one');
      return;
    }
    if (release.timestamp === row.release) {
      this.say('muted', `${release.timestamp} is already current`);
      return;
    }
    this.confirm = {
      title: `Roll back ${row.app} to ${release.timestamp}?`,
      lines: [row.appType === 'backend' ? 'Switches the current release and reloads its processes.' : 'Switches the current release.'],
      run: () =>
        this.run(host, `Rolling back ${row.app} on ${host.name} to ${release.timestamp}…`, async (executor) => {
          const result = await rollbackToRelease(executor, host.config, app, release.timestamp);
          return result.isOk() ? { ok: `Rolled back ${row.app} to ${release.timestamp}` } : { error: result.error.message };
        }),
    };
  }

  /** Carry out a confirmed action and report how it went. */
  private run(
    host: FleetHost,
    doing: string,
    action: (executor: NonNullable<FleetHost['executor']>) => Promise<{ ok: string } | { error: string }>,
  ): void {
    this.confirm = null;
    // Read when it is confirmed: the connection may have dropped while the question was open.
    const { executor } = host;
    if (executor === null) {
      this.notify('bad', `${host.name} is not connected`);
      return;
    }
    this.notify('info', doing);
    void action(executor)
      .catch((cause: unknown) => ({ error: cause instanceof Error ? cause.message : String(cause) }))
      .then((result) => {
        if ('ok' in result) {
          this.notify('ok', result.ok);
        } else {
          this.notify('bad', result.error);
        }
        return this.refresh();
      });
  }

  // ── Logs ─────────────────────────────────────────────────────────

  private dispatch(action: LogViewAction): void {
    this.logs = logViewReducer(this.logs, action);
  }

  private openLogs(): void {
    const row = this.selected();
    if (this.view === 'logs') {
      return;
    }
    this.dispatch({ type: 'enter', server: this.view === 'replica' ? (row?.server ?? null) : null, app: row?.app ?? null });
    this.returnTo = this.view;
    this.view = 'logs';
    this.feed.open();
  }

  private logsView(): LogsView {
    const live = this.feed.lines();
    const source = this.logs.frozen ?? live;
    const { filter, frozen, offset, typing } = this.logs;
    const servers = this.options.fleet.hosts.map((host) => host.name).sort();
    return {
      filtered: applyLogFilter(source, filter),
      counts: countLevels(source, filter),
      filter,
      offset,
      typing,
      frozen: frozen !== null,
      total: source.length,
      servers,
      showServer: servers.length > 1,
      showApp: new Set(live.map((line) => line.app)).size > 1,
      health: this.feed.health(),
      ready: this.feed.ready,
    };
  }

  private scrollLogs(delta: number): void {
    const live = this.feed.lines();
    const shown = applyLogFilter(this.logs.frozen ?? live, this.logs.filter).lines.length;
    this.dispatch({ type: 'scroll', delta, live, max: Math.max(0, shown - this.logRows) });
  }

  // ── Keys ─────────────────────────────────────────────────────────

  keys(key: Key): boolean {
    const handled = this.handle(key);
    if (handled) {
      this.options.redraw();
    }
    return handled;
  }

  private handle(key: Key): boolean {
    if (key.ctrl && key.base === 'c') {
      this.options.quit();
      return true;
    }
    if (key.mouse !== null && key.mouse !== undefined) {
      return this.mouse(key.mouse);
    }
    if (this.help) {
      this.help = false;
      return true;
    }
    if (this.confirm !== null) {
      return this.answer(this.confirm, key);
    }
    // While a search is typed every printable key belongs to it, q and f included.
    if (this.view === 'logs' && this.logs.typing) {
      return this.typeSearch(key);
    }
    if (key.name === 'char' && !key.ctrl && !key.alt && this.globalKey(key.text)) {
      return true;
    }
    if (this.view === 'logs') {
      return this.logKey(key);
    }
    return this.view === 'fleet' ? this.fleetKey(key) : this.replicaKey(key);
  }

  private mouse(mouse: NonNullable<Key['mouse']>): boolean {
    if (mouse.action === 'press' && mouse.button === 'left') {
      const inside = ({ rect }: Hit): boolean =>
        mouse.x >= rect.x && mouse.x < rect.x + rect.columns && mouse.y >= rect.y && mouse.y < rect.y + rect.rows;
      const hit = this.hits.find(inside);
      hit?.run();
      return hit !== undefined;
    }
    if (this.help || this.confirm !== null || (mouse.action !== 'scroll-up' && mouse.action !== 'scroll-down')) {
      return false;
    }
    this.move(mouse.action === 'scroll-up' ? -1 : 1);
    return true;
  }

  /** `alone` keeps a pasted "y" from restarting something. */
  private answer(confirm: Confirm, key: Key): boolean {
    const letter = key.name === 'char' ? key.text.toLowerCase() : '';
    if ((key.name === 'enter' || letter === 'y') && key.alone) {
      confirm.run();
    } else if (key.name === 'escape' || letter === 'n' || letter === 'q') {
      this.confirm = null;
    }
    return true;
  }

  private globalKey(text: string): boolean {
    switch (text) {
      case 'q':
        this.options.quit();
        return true;
      case '?':
        this.help = true;
        return true;
      case 'r':
      case 'R':
        void this.refresh();
        this.say('muted', 'refreshing…');
        return true;
      default:
        return false;
    }
  }

  private move(delta: number): void {
    if (this.view === 'fleet') {
      this.selectRow(delta);
    } else if (this.view === 'replica') {
      this.detailIndex = Math.max(0, (this.detail()?.index ?? 0) + delta);
    }
  }

  /** Keys the fleet and a replica share. */
  private browseKey(key: Key): boolean {
    if (key.name === 'up' || key.name === 'down') {
      this.move(key.name === 'up' ? -1 : 1);
      return true;
    }
    if (key.text === 'f' || key.text === 'F') {
      this.openLogs();
      return true;
    }
    if (key.text === 'l' || key.text === 'L') {
      this.logStrip = !this.logStrip;
      if (this.logStrip) {
        this.feed.open();
      }
      return true;
    }
    return false;
  }

  private fleetKey(key: Key): boolean {
    if (key.name === 'left' || key.name === 'right') {
      const last = Math.max(0, Math.ceil(this.state.servers.length / serversPerPage(this.columns)) - 1);
      this.serverPage = Math.max(0, Math.min(last, this.serverPage + (key.name === 'right' ? 1 : -1)));
      return true;
    }
    if (key.name === 'enter') {
      this.openReplica();
      return true;
    }
    return this.browseKey(key);
  }

  private replicaKey(key: Key): boolean {
    if (key.name === 'escape') {
      this.view = 'fleet';
      return true;
    }
    if (key.name === 'enter' || key.text === 'x' || key.text === 'X') {
      this.act();
      return true;
    }
    return this.browseKey(key);
  }

  private typeSearch(key: Key): boolean {
    if (key.name === 'enter') {
      this.dispatch({ type: 'commit-search' });
    } else if (key.name === 'escape') {
      this.dispatch({ type: 'cancel-search' });
    } else if (key.name === 'backspace' || key.name === 'delete') {
      this.dispatch({ type: 'backspace' });
    } else if (key.name === 'paste') {
      this.dispatch({ type: 'type', text: key.text.replace(/\s+/g, ' ') });
    } else if (key.name === 'char' && !key.ctrl && !key.alt) {
      this.dispatch({ type: 'type', text: key.text });
    }
    return true;
  }

  private logKey(key: Key): boolean {
    switch (key.name) {
      case 'escape':
        this.closeLogs();
        return true;
      case 'end':
        this.dispatch({ type: 'resume' });
        return true;
      case 'up':
      case 'down':
        this.scrollLogs(key.name === 'up' ? 1 : -1);
        return true;
      case 'pageup':
      case 'pagedown':
        this.scrollLogs((key.name === 'pageup' ? 1 : -1) * Math.max(1, this.logRows - 1));
        return true;
      case 'char':
        return this.logLetter(key.text);
      default:
        return false;
    }
  }

  private logLetter(text: string): boolean {
    const facets = logFacets(this.feed.lines(), this.logs.filter);
    // Lower case steps forward, upper case back.
    const direction = text === text.toLowerCase() ? 1 : -1;
    switch (text) {
      case 's':
      case 'S':
        this.dispatch({ type: 'cycle', dimension: 'server', direction, facets });
        return true;
      case 'a':
      case 'A':
        this.dispatch({ type: 'cycle', dimension: 'app', direction, facets });
        return true;
      case 'p':
      case 'P':
        this.dispatch({ type: 'cycle', dimension: 'process', direction, facets });
        return true;
      case 'v':
        this.dispatch({ type: 'cycle-level' });
        return true;
      case 'm':
        this.dispatch({ type: 'toggle-mode' });
        return true;
      case '/':
        this.dispatch({ type: 'start-search' });
        return true;
      case 'c':
        this.dispatch({ type: 'clear-filters' });
        return true;
      case 'C':
        this.dispatch({ type: 'resume' });
        this.feed.clear();
        return true;
      case ' ':
        this.dispatch({ type: 'toggle-pause', live: this.feed.lines() });
        return true;
      case 'G':
        this.dispatch({ type: 'resume' });
        return true;
      case 'f':
      case 'F':
        this.closeLogs();
        return true;
      default:
        return false;
    }
  }

  private closeLogs(): void {
    this.dispatch({ type: 'resume' });
    this.view = this.returnTo;
  }

  // ── Drawing ──────────────────────────────────────────────────────

  draw(frame: Frame): void {
    this.hits = [];
    this.columns = frame.rect.columns;
    // In the logs the terminal keeps the mouse, so a drag selects text to copy and the wheel sends arrows.
    frame.mouse = this.view !== 'logs';

    const alerts = this.alerts();
    const [header, alertBar, body, footer] = split(frame.rect, 'rows', [1, alerts.length > 0 ? 1 : 0, -1, 1]);
    const padded = (rect: Rect): Rect => ({ ...rect, x: rect.x + 1, columns: Math.max(0, rect.columns - 2) });

    const health = this.feed.health();
    drawHeader(frame, padded(header), {
      crumbs: this.crumbs(),
      interval: this.options.interval,
      polling: this.state.polling,
      lastUpdate: this.state.lastUpdate,
      streaming: health.length === 0 ? null : { live: health.filter((entry) => entry.state === 'live').length, total: health.length },
      now: this.now(),
    });
    if (alerts.length > 0) {
      drawAlerts(frame, padded(alertBar), alerts);
    }
    if (this.view === 'logs') {
      this.logRows = Math.max(1, body.rows - LOG_CHROME);
      drawLogs(frame, body, this.logsView());
    } else {
      const stripRows = Math.min(6, Math.max(1, body.rows - 24)) + PANEL_EDGES;
      const [main, strip] = split(body, 'rows', [-1, stripRows]);
      if (this.view === 'fleet') {
        this.drawFleet(frame, main);
      } else {
        this.drawDetail(frame, main);
      }
      if (this.logStrip) {
        drawLogStrip(frame, strip, this.logsView());
      } else {
        drawActivity(frame, strip, this.state.events);
      }
    }
    if (this.flash !== null && this.flash.until <= this.now()) {
      this.flash = null;
    }
    drawFooter(frame, padded(footer), this.hints(), { flash: this.flash, typing: this.view === 'logs' && this.logs.typing });

    if (this.help || this.confirm !== null) {
      this.hits = [];
    }
    if (this.help) {
      this.hits.push({ rect: frame.rect, run: () => { this.help = false; } });
      drawHelp(frame);
    } else if (this.confirm !== null) {
      drawConfirm(frame, this.confirm, this.hits, () => { this.confirm = null; });
    }
  }

  private drawFleet(frame: Frame, rect: Rect): void {
    drawOverview(frame, rect, {
      fleets: this.state.fleets,
      rows: this.rows,
      selectedKey: this.selected()?.key ?? null,
      servers: this.state.servers,
      serverCount: this.options.fleet.hosts.length,
      serverPage: this.serverPage,
      accessoryNames: (server) => this.accessoryNames(server),
      history: (row) => this.session.history(row.server, row.app),
      now: this.now(),
      hits: this.hits,
      onPress: (key) => this.pressRow(key),
    });
  }

  private drawDetail(frame: Frame, rect: Rect): void {
    const detail = this.detail();
    const server = this.state.servers.find((candidate) => candidate.server === detail?.row.server);
    if (detail === undefined || server === undefined || !detail.row.reachable) {
      const body = drawPanel(frame, rect, { title: detail?.row.server ?? 'Replica', focused: true });
      drawSpans(frame, body.x, body.y, body.columns, [span(server?.error ?? 'The last poll could not reach this server.', style.bad)]);
      drawSpans(frame, body.x, body.y + 1, body.columns, [span('Polling continues; this updates when it answers.', style.muted)]);
      return;
    }
    const { row, host, releases, index } = detail;
    drawReplica(frame, rect, {
      row,
      server,
      history: this.session.history(row.server, row.app),
      accessoryNames: host.accessoryNames,
      releases,
      selected: index,
      now: this.now(),
      hits: this.hits,
      onPress: (pressed) => {
        if (pressed === index) {
          this.act();
        } else {
          this.detailIndex = pressed;
        }
      },
    });
  }

  private crumbs(): string[] {
    const row = this.selected();
    if (this.view === 'logs') {
      const scope = [this.logs.filter.server, this.logs.filter.app].filter((part) => part !== null);
      return ['logs', ...(scope.length > 0 ? scope : ['everything'])];
    }
    return this.view === 'replica' && row !== undefined ? ['fleet', row.app, row.server] : ['fleet'];
  }

  private hints(): Hint[] {
    if (this.view === 'logs') {
      return this.logs.typing
        ? [['⏎', 'keep search'], ['esc', 'drop search']]
        : [['s a p', 'server·app·proc'], ['v', 'level'], ['/', 'search'], ['space', this.logs.frozen === null ? 'pause' : 'resume'], ['c', 'clear'], ['esc', 'back']];
    }
    const strip: Hint = ['l', this.logStrip ? 'activity' : 'log strip'];
    if (this.view === 'fleet') {
      return [['↑↓', 'select'], ['⏎', 'open'], ['f', 'logs'], strip, ['r', 'refresh']];
    }
    const detail = this.detail();
    if (detail === undefined || !detail.row.reachable) {
      return [['f', 'logs'], strip, ['esc', 'fleet']];
    }
    return [['↑↓', 'select'], ['⏎', detail.index < detail.processes.length ? 'restart' : 'roll back'], ['f', 'logs'], strip, ['esc', 'fleet']];
  }
}
