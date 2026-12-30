import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { readDeployStates, type DeployState } from '../../domain/deploy/blue-green.js';
import { applyLogFilter, countLevels, logFacets } from '../../domain/observe/log-filter.js';
import { ObserveSession, type ObserveState } from '../../services/observe/session.js';
import { split, type Frame, type Key, type Rect } from '../../vendor/tui.js';
import type { FleetConnection, FleetHost } from '../observe.js';
import { collectAlerts } from '../monitor/alerts.js';
import { drawSpans, span, type Spans } from '../monitor/draw.js';
import { buildFleetRows, describeEvent, replicaStatus, type FleetRow } from '../monitor/fleet-model.js';
import { LogFeed } from '../monitor/log-feed.js';
import { INITIAL_LOG_VIEW, logViewReducer, type LogViewAction, type LogViewState } from '../monitor/log-view-state.js';
import { style, type Tone } from '../monitor/theme.js';
import type { LogsView } from '../monitor/views/logs.js';
import { CommandRun, type CommandRequest, type Launch } from './command-run.js';
import { Controls, type Button, type Tab } from './controls.js';
import { compareEnvironment, parseEnvironment, type Variable } from './environment.js';
import type { CommitInfo, Folder, FolderState } from './folder.js';
import { beginFrame, endFrame, ink, look } from './look.js';
import { buildProjects, isBlueGreen, rollbackRefusal, type Deployment, type DeployStates, type Project } from './project.js';
import { buildServices, type Service } from './services.js';
import { buildTopology, readRoles, type Roles } from './topology.js';
import {
  drawActivityPage, drawAlertStrip, drawDialog, drawFooter, drawHelp, drawRail, drawRun, drawTopBar, duration,
  RAIL_COLUMNS, railRoom, RUN_CHROME, spinner, type Dialog, type RailApp,
} from './views/chrome.js';
import { drawMap } from './views/map.js';
import { drawLogsPage, LOG_PAGE_CHROME } from './views/logs.js';
import { drawProjects, folderSpans, tileLayout } from './views/projects.js';
import { drawDeploymentsTab, drawEnvironmentTab, drawOverviewTab, drawProjectHead, ENVIRONMENT_CHROME } from './views/project.js';
import { drawServices, SERVICE_ROWS, SERVICES_HEAD } from './views/services.js';

const FLASH_MS = 5000;
/** How often what is not part of a poll is read again: git, the env file, blue-green state. */
const DETAILS_EVERY_MS = 10_000;

export interface DashboardOptions {
  fleet: FleetConnection;
  /** Seconds between polls. */
  interval: number;
  /** The project folder: where commands run and env files are read. */
  cwd: string;
  /** `--config`, passed on to every command. */
  configPath?: string;
  /** Open this app first. */
  app?: string;
  /** The config has backups. */
  backups: boolean;
  launch: Launch;
  folder: Folder;
  openUrl: (url: string) => void;
  redraw: () => void;
  quit: () => void;
  now?: () => number;
}

type ProjectTab = 'overview' | 'deployments' | 'logs' | 'environment';

type Page =
  | { name: 'projects' }
  | { name: 'project'; app: string; tab: ProjectTab }
  | { name: 'map' }
  | { name: 'services' }
  | { name: 'logs' }
  | { name: 'activity' }
  | { name: 'run'; run: CommandRun; back: Page };

const PROJECT_TABS: ReadonlyArray<[ProjectTab, string]> = [
  ['overview', 'Overview'],
  ['deployments', 'Deployments'],
  ['logs', 'Logs'],
  ['environment', 'Environment'],
];

interface Environment {
  app: string;
  variables: readonly Variable[];
  present: boolean;
  problem: string | null;
}

/**
 * The clickable side of the CLI: what is deployed, and buttons that change it.
 *
 * `monitor` watches. This acts, and only by running the `shipnode` command a
 * person would type, so there is one way to deploy and one set of checks.
 */
export class Dashboard {
  readonly controls = new Controls();
  private readonly session: ObserveSession;
  private readonly feed: LogFeed;
  private readonly now: () => number;

  private state: ObserveState;
  private rows: FleetRow[] = [];
  private page: Page = { name: 'projects' };
  private dialog: Dialog | null = null;
  private help = false;
  private flash: { tone: Tone; text: string; until: number } | null = null;
  private readonly runs: CommandRun[] = [];

  private folder: FolderState | null = null;
  private folderRead = false;
  private readonly commits = new Map<string, CommitInfo | null>();
  private readonly ahead = new Map<string, number | null>();
  private readonly deployStates = new Map<string, Map<string, DeployState | null>>();
  private environment: Environment | null = null;
  private roles: Roles = { balancers: new Map(), databases: new Map(), reports: new Map() };
  private readingRoles = false;
  private detailsAt = 0;
  private readingDetails = false;

  private selectedServer: string | null = null;
  private selectedDeployment: string | null = null;
  private logs: LogViewState = INITIAL_LOG_VIEW;
  private logRows = 1;
  private scroll = 0;
  private maxScroll = 0;
  private pendingCopy: string | null = null;
  private find = { query: '', typing: false };
  private railScroll = 0;
  private maxRailScroll = 0;
  private railShown = false;
  /** The app just opened may be scrolled out of the rail. */
  private reveal = false;
  private clock: ReturnType<typeof setInterval> | null = null;
  private lastDraw = 0;

  constructor(private readonly options: DashboardOptions) {
    this.session = new ObserveSession({ targets: options.fleet.targets, intervalSeconds: options.interval });
    this.state = this.session.getState();
    this.feed = new LogFeed(options.fleet.hosts, options.redraw);
    this.now = options.now ?? Date.now;
    this.session.subscribe((state) => this.absorb(state));
    const [only, ...others] = this.projects();
    const first = options.app ?? (others.length === 0 ? only?.name : undefined);
    if (first !== undefined) {
      this.page = { name: 'project', app: first, tab: 'overview' };
    }
  }

  start(): void {
    this.session.start();
    // Often enough for a spinner while a command runs; otherwise ages move once a second.
    this.clock = setInterval(() => {
      if (this.active() !== undefined || this.now() - this.lastDraw >= 1000) {
        this.options.redraw();
      }
    }, 120);
  }

  stop(): void {
    this.session.stop();
    this.feed.close();
    if (this.clock !== null) {
      clearInterval(this.clock);
      this.clock = null;
    }
  }

  /** One poll and everything read beside it. */
  async refresh(): Promise<void> {
    this.detailsAt = 0;
    await this.session.tick();
    await this.readDetails();
  }

  /** The command still at work, for whoever closes the dashboard. */
  active(): CommandRun | undefined {
    return this.runs.find((run) => run.running);
  }

  private absorb(state: ObserveState): void {
    this.state = state;
    this.rows = buildFleetRows(state.fleets);
    this.feed.sync();
    void this.readDetails();
    this.options.redraw();
  }

  // ── Read beside the polls ────────────────────────────────────────

  private async readDetails(): Promise<void> {
    if (this.readingDetails || this.state.lastUpdate === null || this.now() - this.detailsAt < DETAILS_EVERY_MS) {
      return;
    }
    this.readingDetails = true;
    this.detailsAt = this.now();
    if (this.page.name === 'map') {
      void this.readRoles();
    }
    try {
      const { page } = this;
      const app = page.name === 'project' ? page.app : undefined;
      await Promise.all([
        this.readGit(),
        this.readDeployStates(),
        ...(page.name === 'project' && page.tab === 'environment' && app !== undefined ? [this.readEnvironment(app)] : []),
      ]);
    } finally {
      this.readingDetails = false;
      this.options.redraw();
    }
    // A page opened during the read asked for its own.
    await this.readDetails();
  }

  /** Read now what the page just opened needs. */
  private wantDetails(): void {
    this.detailsAt = 0;
    void this.readDetails();
  }

  private async readGit(): Promise<void> {
    const { folder } = this.options;
    const before = this.folder?.commit;
    this.folder = await folder.state();
    this.folderRead = true;
    const moved = this.folder?.commit !== before;
    const ids = new Set(this.projects().flatMap((project) => project.deployments.flatMap(({ commit }) => commit ?? [])));
    await Promise.all([...ids].map(async (id) => {
      if (!this.commits.has(id)) {
        this.commits.set(id, await folder.commit(id));
      }
      if (moved || !this.ahead.has(id)) {
        this.ahead.set(id, await folder.commitsSince(id));
      }
    }));
  }

  private async readDeployStates(): Promise<void> {
    await Promise.all(this.options.fleet.hosts.map(async (host) => {
      const apps = host.apps.filter(isBlueGreen);
      const record = (index: number, state?: DeployState | null): void => {
        const { name } = apps[index];
        const states = this.deployStates.get(name) ?? new Map<string, DeployState | null>();
        this.deployStates.set(name, states);
        // Not known is not the same as none: without an entry the page offers no rollback.
        if (state === undefined) {
          states.delete(host.name);
        } else {
          states.set(host.name, state);
        }
      };
      let read: Array<DeployState | null> = [];
      if (host.executor !== null) {
        const paths = apps.map((app) => `${host.config.remotePath}/${app.name}`);
        read = await readDeployStates(host.executor, paths).catch(() => []);
      }
      apps.forEach((_, index) => record(index, read[index]));
    }));
  }

  /** Apart from the other details: a database that is starting can take seconds to say what it is. */
  private async readRoles(): Promise<void> {
    if (this.readingRoles) {
      return;
    }
    this.readingRoles = true;
    try {
      this.roles = await readRoles(this.options.fleet.hosts);
    } finally {
      this.readingRoles = false;
      this.options.redraw();
    }
  }

  private async readEnvironment(name: string): Promise<void> {
    const project = this.project(name);
    if (project === undefined) {
      return;
    }
    const { envFile } = project.app;
    const local = await readFile(resolve(this.options.cwd, envFile), 'utf8').catch(() => null);
    const hosts = this.options.fleet.hosts.filter((host) => project.servers.includes(host.name));
    const remote = await Promise.all(hosts.map((host) => readRemoteEnvironment(host, name, envFile)));
    const answered = remote.flatMap((content) => (content === null ? [] : [parseEnvironment(content)]));
    const silent = hosts.filter((_, index) => remote[index] === null).map((host) => host.name);
    this.environment = {
      app: name,
      variables: compareEnvironment(local === null ? new Map() : parseEnvironment(local), answered),
      present: local !== null,
      problem: silent.length === 0 ? null : `Could not read it on ${silent.join(', ')}`,
    };
  }

  private statesOf = (app: string): DeployStates => this.deployStates.get(app) ?? new Map();

  private projects(): Project[] {
    return buildProjects(this.options.fleet.hosts, this.rows, this.state.servers, this.statesOf);
  }

  private project(name: string): Project | undefined {
    return this.projects().find((project) => project.name === name);
  }

  private commitOf = (id: string | undefined): CommitInfo | null | undefined => (id === undefined ? undefined : this.commits.get(id));
  private aheadOf = (id: string | undefined): number | null | undefined => (id === undefined ? undefined : this.ahead.get(id));

  // ── Going places ─────────────────────────────────────────────────

  private go(page: Page): void {
    const leavingLogs = this.showsLogs();
    this.page = page;
    this.scroll = 0;
    this.controls.activeId = null;
    if (page.name === 'project' || page.name === 'map') {
      this.wantDetails();
    }
    if (this.showsLogs()) {
      this.dispatch({ type: 'enter', server: null, app: page.name === 'project' ? page.app : null });
      this.feed.open();
    } else if (leavingLogs) {
      this.dispatch({ type: 'resume' });
    }
    this.options.redraw();
  }

  private openProject(app: string, tab: ProjectTab = 'overview'): void {
    this.selectedServer = null;
    this.selectedDeployment = null;
    this.reveal = true;
    this.go({ name: 'project', app, tab });
  }

  private back(): void {
    const { page } = this;
    if (page.name === 'run') {
      this.go(page.back);
    } else if (page.name !== 'projects') {
      this.go({ name: 'projects' });
    }
  }

  private showsLogs(): boolean {
    return this.page.name === 'logs' || (this.page.name === 'project' && this.page.tab === 'logs');
  }

  private say(tone: Tone, text: string): void {
    this.flash = { tone, text, until: this.now() + FLASH_MS };
    this.options.redraw();
  }

  // ── Doing things ─────────────────────────────────────────────────

  private changing(): CommandRun | undefined {
    return this.runs.find((run) => run.running && run.request.changes);
  }

  private commandArgs(args: readonly string[]): string[] {
    const { configPath } = this.options;
    return configPath === undefined ? [...args] : [...args, '--config', configPath];
  }

  private run(request: CommandRequest): void {
    this.dialog = null;
    const busy = request.changes ? this.changing() : undefined;
    if (busy !== undefined) {
      this.say('warn', `${busy.request.title} is still running`);
      return;
    }
    const run = new CommandRun(request, this.options.launch, this.now, this.options.redraw);
    this.runs.push(run);
    const back = this.page.name === 'run' ? this.page.back : this.page;
    this.go({ name: 'run', run, back });
    void run.finished.then(() => {
      if (!request.changes) {
        return undefined;
      }
      this.say(run.state === 'done' ? 'ok' : 'bad', `${request.title}: ${run.state === 'done' ? 'done' : 'failed'}`);
      return this.refresh();
    });
  }

  /** Ask first, naming the command, then run it. */
  private ask(request: CommandRequest, lines: readonly Spans[], confirm: { label: string; danger: boolean }): void {
    const busy = this.changing();
    if (busy !== undefined) {
      this.say('warn', `${busy.request.title} is still running`);
      return;
    }
    this.dialog = {
      title: `${request.title}?`,
      lines,
      command: `shipnode ${request.args.join(' ')}`,
      confirm: { ...confirm, run: () => this.run(request) },
    };
    this.controls.activeId = confirm.danger ? 'dialog:cancel' : 'dialog:confirm';
  }

  private askDeploy(project: Project): void {
    if (project.lockedFor !== null && this.changing() === undefined) {
      this.say('warn', `Another deploy has held the lock for ${project.lockedFor}s. If it is stuck: shipnode unlock`);
      return;
    }
    const live = project.deployments.find((deployment) => deployment.release === project.live);
    const ahead = this.aheadOf(live?.commit);
    const lines: Spans[] = [
      [span('To        ', style.muted), span(project.servers.join(', ')), span(project.servers.length > 1 ? '  one at a time' : '', style.muted)],
      ...this.folderLines(),
    ];
    if (ahead !== null && ahead !== undefined) {
      lines.push([span('Changes   ', style.muted), span(ahead === 0 ? 'no new commit since the live release' : `${ahead} commit${ahead === 1 ? '' : 's'} since the live release`)]);
    }
    const silent = project.rows.filter((row) => !row.reachable).map((row) => row.server);
    if (silent.length > 0) {
      lines.push([span(`          ${silent.join(', ')} cannot be reached now, so the deploy may fail there`, style.bad)]);
    }
    this.ask({ title: `Deploy ${project.name}`, app: project.name, args: this.commandArgs(['deploy', '--app', project.name]), changes: true }, lines, { label: 'Deploy', danger: false });
  }

  private askDeployAll(): void {
    this.ask(
      { title: 'Deploy everything', args: this.commandArgs(['deploy']), changes: true },
      [[span('Apps      ', style.muted), span(this.projects().map((project) => project.name).join(', '))], ...this.folderLines()],
      { label: 'Deploy everything', danger: false },
    );
  }

  private folderLines(): Spans[] {
    if (this.folder === null) {
      return this.folderRead ? [folderSpans(null)] : [];
    }
    const { branch, commit, subject, uncommitted } = this.folder;
    return [
      [span('From      ', style.muted), span(`${branch} `, style.bold), span(commit, ink(look.blue)), span(` ${subject}`)],
      ...(uncommitted > 0 ? [[span(`          ${uncommitted} uncommitted file${uncommitted === 1 ? '' : 's'} will be uploaded too`, style.warn)]] : []),
    ];
  }

  private askRollback(project: Project, deployment: Deployment): void {
    const info = this.commitOf(deployment.commit);
    this.ask(
      {
        title: `Roll back ${project.name}`,
        app: project.name,
        args: this.commandArgs(['rollback', '--app', project.name, '--to', deployment.release, '--yes']),
        changes: true,
      },
      [
        [span('To        ', style.muted), span(deployment.commit?.slice(0, 7) ?? deployment.release, ink(look.blue)), span(info == null ? '' : ` ${info.subject}`)],
        [span('On        ', style.muted), span(project.servers.join(', '))],
        [span('          The database is not rolled back.', style.muted)],
      ],
      { label: 'Roll back', danger: true },
    );
  }

  private askRestart(project: Project): void {
    this.ask(
      { title: `Restart ${project.name}`, app: project.name, args: this.commandArgs(['restart', '--app', project.name]), changes: true },
      [
        [span(`On ${project.servers.join(', ')}. The release stays the same.`)],
        [span('An app with a single process is offline for a moment.')],
      ],
      { label: 'Restart', danger: false },
    );
  }

  private askStop(project: Project): void {
    this.ask(
      { title: `Stop ${project.name}`, app: project.name, args: this.commandArgs(['stop', '--app', project.name]), changes: true },
      [[span('It goes offline until the next deploy or restart.', style.warn)], [span(`On ${project.servers.join(', ')}`, style.muted)]],
      { label: 'Stop', danger: true },
    );
  }

  private askUpload(project: Project, environment: Environment): void {
    const count = (state: Variable['state']): number => environment.variables.filter((variable) => variable.state === state).length;
    const lost = environment.variables.filter((variable) => variable.state === 'server-only').map((variable) => variable.name);
    const lines: Spans[] = [[span(`${count('new')} added, ${count('changed')} changed. The app restarts to read them.`)]];
    if (environment.problem !== null) {
      lines.push([span(`${environment.problem}, so this comparison is incomplete.`, style.warn)]);
    }
    if (lost.length > 0) {
      const named = lost.slice(0, 3).join(', ');
      lines.push([span(`Removed from the server: ${named}${lost.length > 3 ? ` and ${lost.length - 3} more` : ''}`, style.bad)]);
    }
    this.ask(
      { title: `Upload ${project.app.envFile} for ${project.name}`, app: project.name, args: this.commandArgs(['env', '--app', project.name]), changes: true },
      lines,
      { label: 'Upload and restart', danger: lost.length > 0 },
    );
  }

  private visit(project: Project): void {
    const { domain } = project.app;
    if (domain === undefined) {
      return;
    }
    const url = `${project.app.caddy?.http === true ? 'http' : 'https'}://${domain}`;
    this.options.openUrl(url);
    this.say('muted', `Opening ${url}`);
  }

  private serviceButtons(service: Service): Button[] {
    const read = (label: string, title: string, args: string[]): Button => ({
      id: `${label}:${service.server}:${service.name}`,
      label,
      run: () => this.run({ title, args: this.commandArgs(args), changes: false }),
    });
    return [
      read('Logs', `Logs of ${service.name}`, ['accessory', 'logs', service.name]),
      ...(service.tracksQueries ? [read('Slow queries', `Slow queries of ${service.name}`, ['accessory', 'queries', service.name])] : []),
      ...(service.cluster === undefined ? [] : [read('Replication', `Replication of ${service.cluster}`, ['db', 'status', service.cluster])]),
      {
        id: `Restart:${service.server}:${service.name}`,
        label: 'Restart',
        run: () => this.ask(
          { title: `Restart ${service.name}`, args: this.commandArgs(['accessory', 'restart', service.name]), changes: true },
          [[span('Apps lose their connection to it for a moment.', style.warn)]],
          { label: 'Restart', danger: true },
        ),
      },
    ];
  }

  // ── Logs ─────────────────────────────────────────────────────────

  private dispatch(action: LogViewAction): void {
    this.logs = logViewReducer(this.logs, action);
  }

  private logsView(): LogsView {
    const live = this.feed.lines();
    const source = this.logs.frozen ?? live;
    const { filter, frozen, offset, typing } = this.logs;
    const servers = this.options.fleet.hosts.map((host) => host.name).sort();
    const scoped = filter.app === null ? source : source.filter((line) => line.app === filter.app);
    return {
      filtered: applyLogFilter(source, filter),
      counts: countLevels(source, filter),
      filter, offset, typing, servers,
      frozen: frozen !== null,
      total: scoped.length,
      showServer: new Set(scoped.map((line) => line.server)).size > 1,
      showApp: filter.app === null && new Set(source.map((line) => line.app)).size > 1,
      health: this.feed.health().filter((entry) => filter.app === null || entry.app === '' || entry.app === filter.app),
      ready: this.feed.ready,
    };
  }

  private scrollLogs(delta: number): void {
    const live = this.feed.lines();
    const shown = applyLogFilter(this.logs.frozen ?? live, this.logs.filter).lines.length;
    this.dispatch({ type: 'scroll', delta, live, max: Math.max(0, shown - this.logRows) });
  }

  private copyLogs(): void {
    const { filtered, offset } = this.logsView();
    const end = Math.max(0, filtered.lines.length - offset);
    const lines = filtered.lines.slice(Math.max(0, end - this.logRows), end);
    this.pendingCopy = lines.map((line) => `${new Date(line.at).toISOString()} ${line.server} ${line.app} ${line.text}`).join('\n');
    this.say('ok', `Copied the ${lines.length} lines on screen`);
  }

  // ── Keys and clicks ──────────────────────────────────────────────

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
    if (key.mouse !== undefined && key.mouse !== null) {
      return this.pointer(key.mouse);
    }
    if (this.help) {
      this.help = false;
      return true;
    }
    if (this.dialog === null && this.find.typing) {
      return this.typeFind(key);
    }
    if (this.showsLogs() && this.logs.typing && this.dialog === null) {
      return this.typeSearch(key);
    }
    if (key.name === 'tab') {
      this.controls.step(key.shift ? -1 : 1);
      return true;
    }
    if (key.name === 'enter') {
      // A pasted line break must not press a button.
      return key.alone && this.controls.pressActive();
    }
    if (this.dialog !== null) {
      return this.dialogKey(key);
    }
    switch (key.name) {
      case 'escape':
        this.back();
        return true;
      case 'up':
      case 'down':
        if (!this.controls.move(key.name)) {
          this.scrollBy(key.name === 'up' ? -1 : 1);
        }
        return true;
      case 'left':
      case 'right':
        this.controls.move(key.name);
        return true;
      case 'pageup':
      case 'pagedown':
        this.scrollBy(key.name === 'pageup' ? -10 : 10);
        return true;
      case 'char':
        return !key.ctrl && !key.alt && key.alone && this.letter(key.text);
      default:
        return false;
    }
  }

  private pointer(mouse: NonNullable<Key['mouse']>): boolean {
    if (mouse.action === 'move') {
      const under = this.controls.at(mouse.x, mouse.y);
      const changed = under !== this.controls.activeId;
      this.controls.activeId = under;
      return changed;
    }
    if (mouse.action === 'press' && mouse.button === 'left') {
      const typing = this.logs.typing || this.find.typing;
      this.find.typing = false;
      if (this.logs.typing) {
        this.dispatch({ type: 'commit-search' });
      }
      return this.controls.press(mouse.x, mouse.y) || typing;
    }
    if ((mouse.action === 'scroll-up' || mouse.action === 'scroll-down') && this.dialog === null && !this.help) {
      const delta = mouse.action === 'scroll-up' ? -1 : 1;
      if (this.railShown && mouse.x < RAIL_COLUMNS) {
        this.railScroll = Math.max(0, Math.min(this.maxRailScroll, this.railScroll + delta));
      } else {
        this.scrollBy(delta);
      }
      return true;
    }
    return false;
  }

  private dialogKey(key: Key): boolean {
    if (key.name === 'escape' || (key.name === 'char' && (key.text === 'n' || key.text === 'q'))) {
      this.dialog = null;
    } else if (key.name === 'left' || key.name === 'right') {
      this.controls.move(key.name);
    }
    return true;
  }

  private letter(text: string): boolean {
    const pages: Partial<Record<string, Page>> = {
      1: { name: 'projects' }, 2: { name: 'map' }, 3: { name: 'services' }, 4: { name: 'logs' }, 5: { name: 'activity' },
    };
    const page = pages[text];
    if (page !== undefined) {
      this.go(page);
      return true;
    }
    switch (text) {
      case 'q':
        this.options.quit();
        return true;
      case '?':
        this.help = true;
        return true;
      case 'r':
        void this.refresh();
        this.say('muted', 'Refreshing…');
        return true;
      case 'd': {
        const project = this.page.name === 'project' ? this.project(this.page.app) : undefined;
        if (project !== undefined) {
          this.askDeploy(project);
        }
        return project !== undefined;
      }
      case '/':
        if (this.showsLogs()) {
          this.dispatch({ type: 'start-search' });
        } else if (this.railShown) {
          this.find.typing = true;
        }
        return this.showsLogs() || this.railShown;
      default:
        return false;
    }
  }

  private found(): Project[] {
    const query = this.find.query.toLowerCase();
    // What needs a person comes first; the rest keeps the config's order.
    const trouble = ({ status }: Project): number => (status.tone === 'bad' ? 0 : status.tone === 'warn' ? 1 : 2);
    return this.projects()
      .filter((project) => project.name.toLowerCase().includes(query) || project.app.domain?.toLowerCase().includes(query) === true)
      .sort((a, b) => trouble(a) - trouble(b));
  }

  private typeFind(key: Key): boolean {
    if (key.name === 'enter') {
      const [first] = this.found();
      if (first !== undefined && this.find.query !== '') {
        this.openProject(first.name);
      }
      this.find = { query: '', typing: false };
    } else if (key.name === 'escape') {
      this.find = { query: '', typing: false };
    } else if (key.name === 'backspace' || key.name === 'delete') {
      this.find.query = this.find.query.slice(0, -1);
    } else if (key.name === 'char' && !key.ctrl && !key.alt) {
      this.find.query += key.text;
    }
    this.railScroll = 0;
    return true;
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

  private scrollBy(delta: number): void {
    if (this.showsLogs()) {
      this.scrollLogs(-delta);
      return;
    }
    if (this.page.name === 'project' && this.page.tab === 'deployments') {
      const deployments = this.project(this.page.app)?.deployments ?? [];
      const at = Math.max(0, deployments.findIndex((deployment) => deployment.release === this.selectedDeployment));
      this.selectedDeployment = deployments[Math.max(0, Math.min(deployments.length - 1, at + delta))]?.release ?? null;
      return;
    }
    // A command's output counts from its end, so new lines stay in view until someone scrolls up.
    this.scroll = Math.max(0, Math.min(this.maxScroll, this.scroll + (this.page.name === 'run' ? -delta : delta)));
  }

  // ── Drawing ──────────────────────────────────────────────────────

  draw(frame: Frame): void {
    this.lastDraw = this.now();
    this.controls.reset();
    this.maxScroll = 0;
    if (this.pendingCopy !== null) {
      frame.copy(this.pendingCopy);
      this.pendingCopy = null;
    }
    const alerts = collectAlerts({
      servers: this.state.servers,
      rows: this.rows,
      accessoryNames: (server) => this.options.fleet.hosts.find((host) => host.name === server)?.accessoryNames ?? [],
      healthFailStreak: (server, app) => this.session.healthFailStreak(server, app),
    });
    beginFrame(frame);
    this.railShown = frame.rect.columns >= 100 && frame.rect.rows >= 22;
    const [rail, page] = split(frame.rect, 'columns', [this.railShown ? RAIL_COLUMNS : 0, -1]);
    if (this.railShown) {
      this.drawRail(frame, rail);
    }
    const inset = this.railShown ? 3 : 1;
    const area: Rect = { ...page, x: page.x + inset, columns: Math.max(0, page.columns - inset * 2) };
    const [head, alertBar, , body, , footer] = split(area, 'rows', [this.railShown ? 1 : 2, alerts.length > 0 ? 1 : 0, alerts.length > 0 ? 1 : 0, -1, 1, 1]);
    if (!this.railShown) {
      drawTopBar(frame, head, this.controls, { tabs: this.tabs(), servers: this.state.servers, expected: this.options.fleet.hosts.length });
    }
    if (alerts.length > 0) {
      drawAlertStrip(frame, alertBar, alerts);
    }
    this.drawPage(frame, body);
    this.drawFooter(frame, footer);
    this.scroll = Math.min(this.scroll, this.maxScroll);

    if (this.help) {
      drawHelp(frame, this.controls, () => { this.help = false; });
    } else if (this.dialog !== null) {
      drawDialog(frame, this.controls, this.dialog, () => { this.dialog = null; });
    }
    endFrame(frame);
  }

  private drawRail(frame: Frame, rect: Rect): void {
    const { servers } = this.state;
    const busy = this.changing()?.request.app;
    const open = this.page.name === 'project' ? this.page.app : this.page.name === 'run' ? this.page.run.request.app : undefined;
    const apps = this.found().map((project): RailApp => ({
      name: project.name,
      tone: project.status.tone,
      ahead: this.aheadOf(project.deployments.find((deployment) => deployment.release === project.live)?.commit) ?? 0,
      selected: project.name === open,
      busy: project.name === busy || project.lockedFor !== null,
      open: () => this.openProject(project.name),
    }));
    const room = railRoom(rect.rows, servers.length);
    this.maxRailScroll = Math.max(0, apps.length - room);
    if (this.reveal) {
      const at = apps.findIndex((app) => app.selected);
      if (at !== -1 && (at < this.railScroll || at >= this.railScroll + room)) {
        this.railScroll = Math.max(0, at - Math.floor(room / 2));
      }
      this.reveal = false;
    }
    this.railScroll = Math.min(this.railScroll, this.maxRailScroll);
    const running = this.active();
    const notes = [String(this.projects().length), '', String(buildServices(this.options.fleet.hosts, servers).length), '', running === undefined ? '' : spinner(this.now())];
    drawRail(frame, rect, this.controls, {
      tabs: this.tabs().map((tab, index) => ({ ...tab, note: notes[index] })),
      apps,
      find: { ...this.find, start: () => { this.find.typing = true; } },
      scroll: this.railScroll,
      servers,
      expected: this.options.fleet.hosts.length,
      now: this.now(),
    });
  }

  private tabs(): Tab[] {
    const { page } = this;
    const tab = (name: 'projects' | 'map' | 'services' | 'logs' | 'activity', label: string, selected: boolean): Tab => ({
      id: `page:${name}`, label, selected, run: () => this.go({ name }),
    });
    return [
      tab('projects', 'Apps', page.name === 'projects' || page.name === 'project'),
      tab('map', 'Map', page.name === 'map'),
      tab('services', 'Databases', page.name === 'services'),
      tab('logs', 'Logs', page.name === 'logs'),
      tab('activity', 'Activity', page.name === 'activity' || page.name === 'run'),
    ];
  }

  private drawFooter(frame: Frame, rect: Rect): void {
    if (this.flash !== null && this.flash.until <= this.now()) {
      this.flash = null;
    }
    const typing = this.logs.typing || this.find.typing;
    const keys: Array<readonly [string, string]> = typing
      ? [['enter', this.find.typing ? 'open' : 'keep the search'], ['esc', 'cancel']]
      : [
          ...(this.page.name === 'project' ? [['d', 'deploy'] as const] : []),
          ...(this.showsLogs() ? [['/', 'search'] as const] : this.railShown ? [['/', 'find an app'] as const] : []),
          ...(this.page.name === 'projects' ? [] : [['esc', 'back'] as const]),
          ['?', 'help'], ['q', 'quit'],
        ];
    const running = this.active();
    const working = running === undefined || this.page.name === 'run'
      ? null
      : { tone: 'info' as const, text: `${spinner(this.now())} ${running.request.title} ${duration(running.elapsedSeconds())}` };
    drawFooter(frame, rect, keys, this.flash ?? working);
    if (this.flash === null && running !== undefined && working !== null) {
      const width = working.text.length + 4;
      this.controls.add('running', { ...rect, x: rect.x + rect.columns - width, columns: width }, () => this.go({ name: 'run', run: running, back: this.page }));
    }
  }

  private drawPage(frame: Frame, rect: Rect): void {
    const { page } = this;
    switch (page.name) {
      case 'projects':
        this.drawProjectsPage(frame, rect);
        return;
      case 'project':
        this.drawProjectPage(frame, rect, page.app, page.tab);
        return;
      case 'map': {
        const topology = buildTopology(this.options.fleet.hosts, this.state.servers, this.roles, (app, server) => {
          const row = this.rows.find((candidate) => candidate.app === app && candidate.server === server);
          return row === undefined ? 'muted' : replicaStatus(row).tone;
        });
        this.maxScroll = drawMap(frame, rect, this.controls, {
          topology, scroll: this.scroll,
          open: (node) => {
            if ('copies' in node) {
              this.go({ name: 'services' });
            } else if ('cpu' in node) {
              this.go({ name: 'logs' });
              this.dispatch({ type: 'enter', server: node.name, app: null });
            } else if (node.apps.length === 1) {
              this.openProject(node.apps[0]);
            } else {
              this.go({ name: 'projects' });
            }
          },
        });
        return;
      }
      case 'services': {
        const services = buildServices(this.options.fleet.hosts, this.state.servers);
        this.maxScroll = Math.max(0, services.length - Math.max(1, Math.floor((rect.rows - SERVICES_HEAD) / SERVICE_ROWS)));
        drawServices(frame, rect, this.controls, {
          services, scroll: Math.min(this.scroll, this.maxScroll), buttonsOf: (service) => this.serviceButtons(service), buttons: this.backupButtons(),
        });
        return;
      }
      case 'logs':
        this.drawLogs(frame, rect, false);
        return;
      case 'activity': {
        const events = [...this.state.events].reverse().map((event): Spans => {
          const { tone, text } = describeEvent(event);
          return [span(`${new Date(event.at).toLocaleTimeString([], { hour12: false })}  `, style.muted), span(text, style[tone])];
        });
        this.maxScroll = Math.max(0, events.length - 1);
        drawActivityPage(frame, rect, this.controls, {
          runs: this.runs, events, scroll: Math.min(this.scroll, this.maxScroll), open: (run) => this.go({ name: 'run', run, back: { name: 'activity' } }), now: this.now(),
        });
        return;
      }
      case 'run':
        this.maxScroll = Math.max(0, page.run.lines().length - (rect.rows - RUN_CHROME));
        drawRun(frame, rect, this.controls, page.run, {
          offset: Math.min(this.scroll, this.maxScroll), buttons: this.runButtons(page.run), back: () => this.go(page.back), now: this.now(),
        });
        return;
    }
  }

  private backupButtons(): Button[] {
    if (!this.options.backups) {
      return [];
    }
    return [
      { id: 'backup:list', label: 'List backups', run: () => this.run({ title: 'Backups', args: this.commandArgs(['backup', 'list']), changes: false }) },
      {
        id: 'backup:run', label: 'Back up now', kind: 'primary',
        run: () => this.ask({ title: 'Back up now', args: this.commandArgs(['backup', 'run']), changes: true }, [[span('Uploads a new backup to your S3 bucket.')]], { label: 'Back up', danger: false }),
      },
    ];
  }

  private runButtons(run: CommandRun): Button[] {
    const { app } = run.request;
    const project = app === undefined ? undefined : this.project(app);
    const buttons: Button[] = [];
    if (!run.running && project !== undefined) {
      if (project.app.domain !== undefined && run.state === 'done') {
        buttons.push({ id: 'run:visit', label: 'Visit', kind: 'primary', run: () => this.visit(project) });
      }
      buttons.push({ id: 'run:logs', label: 'Logs', run: () => this.openProject(project.name, 'logs') });
    }
    if (!run.running) {
      // The first click was confirmed; so is this one.
      const { request } = run;
      const again = request.changes ? () => this.ask(request, [[span('The same command again.')]], { label: 'Run again', danger: false }) : () => this.run(request);
      buttons.push({ id: 'run:again', label: 'Run again', run: again });
    }
    return buttons;
  }

  private drawProjectsPage(frame: Frame, rect: Rect): void {
    const projects = this.found();
    const layout = tileLayout(rect, projects.length);
    this.maxScroll = Math.max(0, Math.ceil(projects.length / layout.perRow) - layout.shown);
    const busy = this.changing() !== undefined;
    drawProjects(frame, rect, this.controls, {
      projects,
      folder: this.folder,
      folderRead: this.folderRead,
      commitOf: this.commitOf,
      aheadOf: this.aheadOf,
      pulse: this.pulse(),
      layout,
      scroll: Math.min(this.scroll, this.maxScroll),
      now: this.now(),
      open: (project) => this.openProject(project.name),
      visit: (project) => this.visit(project),
      buttonsOf: (project) => [
        { id: `deploy:${project.name}`, label: 'Deploy', kind: 'primary', disabled: busy, run: () => this.askDeploy(project) },
        { id: `deployments:${project.name}`, label: 'Deployments', run: () => this.openProject(project.name, 'deployments') },
        { id: `logs:${project.name}`, label: 'Logs', run: () => this.openProject(project.name, 'logs') },
      ],
      // It deploys every app, so it has no place above a search's few.
      deployAll: projects.length > 1 && this.find.query === '' ? { id: 'deploy-all', label: 'Deploy everything', disabled: busy, run: () => this.askDeployAll() } : null,
    });
  }

  /** The middle response time of every app at each check, oldest first. */
  private pulse(): number[] {
    const series = this.rows.filter((row) => row.health !== undefined).map((row) => this.session.history(row.server, row.app).responseMs);
    const length = Math.max(0, ...series.map((values) => values.length));
    return Array.from({ length }, (_, index) => {
      const back = length - index;
      const values = series.flatMap((own) => own[own.length - back] ?? []).sort((a, b) => a - b);
      return values[Math.floor(values.length / 2)] ?? 0;
    });
  }

  private drawProjectPage(frame: Frame, rect: Rect, name: string, tab: ProjectTab): void {
    const project = this.project(name);
    if (project === undefined) {
      drawSpans(frame, rect.x + 1, rect.y, rect.columns - 2, [span(`No app named ${name} in the config.`, style.muted)]);
      return;
    }
    const disabled = this.changing() !== undefined;
    const backend = project.app.appType === 'backend';
    const body = drawProjectHead(frame, rect, this.controls, {
      project,
      tabs: PROJECT_TABS.map(([id, label]) => ({ id: `tab:${id}`, label, selected: id === tab, run: () => this.go({ name: 'project', app: name, tab: id }) })),
      buttons: [
        ...(backend ? [
          { id: 'stop', label: 'Stop', disabled, run: () => this.askStop(project) },
          { id: 'restart', label: 'Restart', disabled, run: () => this.askRestart(project) },
        ] : []),
        { id: 'deploy', label: 'Deploy', kind: 'primary' as const, disabled, run: () => this.askDeploy(project) },
      ],
      back: () => this.go({ name: 'projects' }),
      visit: () => this.visit(project),
    });
    switch (tab) {
      case 'overview':
        drawOverviewTab(frame, body, this.controls, {
          project,
          selected: project.rows.find((row) => row.server === this.selectedServer) ?? project.rows[0],
          commitOf: this.commitOf,
          aheadOf: this.aheadOf,
          historyOf: (row) => this.session.history(row.server, row.app),
          select: (row) => { this.selectedServer = row.server; },
          openDeployment: (deployment) => {
            this.openProject(name, 'deployments');
            this.selectedDeployment = deployment.release;
          },
          now: this.now(),
        });
        return;
      case 'deployments':
        drawDeploymentsTab(frame, body, this.controls, {
          project,
          selected: this.selectedDeployment,
          commitOf: this.commitOf,
          refusal: (deployment) => rollbackRefusal(project, deployment, this.statesOf(name)),
          select: (deployment) => { this.selectedDeployment = deployment.release; },
          rollback: (deployment) => this.askRollback(project, deployment),
          busy: disabled,
          now: this.now(),
        });
        return;
      case 'logs':
        this.drawLogs(frame, body, true);
        return;
      case 'environment':
        this.drawEnvironment(frame, body, project, disabled);
        return;
    }
  }

  private drawEnvironment(frame: Frame, rect: Rect, project: Project, busy: boolean): void {
    const environment = this.environment?.app === project.name ? this.environment : null;
    this.maxScroll = Math.max(0, (environment?.variables.length ?? 0) - (rect.rows - ENVIRONMENT_CHROME));
    drawEnvironmentTab(frame, rect, this.controls, {
      file: project.app.envFile,
      variables: environment?.variables ?? [],
      present: environment?.present ?? true,
      problem: environment?.problem ?? null,
      loading: environment === null,
      scroll: Math.min(this.scroll, this.maxScroll),
      upload: {
        id: 'upload', label: 'Upload and restart', kind: 'primary',
        disabled: busy || environment === null || !environment.present,
        run: () => { if (environment !== null) { this.askUpload(project, environment); } },
      },
    });
  }

  private drawLogs(frame: Frame, rect: Rect, fixedApp: boolean): void {
    this.logRows = Math.max(1, rect.rows - LOG_PAGE_CHROME);
    const facets = logFacets(this.feed.lines(), this.logs.filter);
    drawLogsPage(frame, rect, this.controls, {
      view: this.logsView(),
      facets,
      fixedApp,
      setLevel: (minLevel) => { this.logs = { ...this.logs, filter: { ...this.logs.filter, minLevel } }; },
      cycle: (dimension) => {
        const { app } = this.logs.filter;
        this.dispatch({ type: 'cycle', dimension, direction: 1, facets });
        if (fixedApp && dimension === 'server') {
          this.logs = { ...this.logs, filter: { ...this.logs.filter, app } };
        }
      },
      search: () => this.dispatch({ type: 'start-search' }),
      pause: () => this.dispatch({ type: 'toggle-pause', live: this.feed.lines() }),
      copy: () => this.copyLogs(),
    });
  }
}

/** Null when the server cannot be read; empty when it has no such file yet. */
async function readRemoteEnvironment(host: FleetHost, app: string, envFile: string): Promise<string | null> {
  if (host.executor === null) {
    return null;
  }
  try {
    const file = `${host.config.remotePath}/${app}/shared/${envFile}`;
    const result = await host.executor.exec(`if [ -e "${file}" ]; then cat "${file}"; fi`, { quiet: true });
    return result.exitCode === 0 ? result.stdout : null;
  } catch {
    return null;
  }
}
