import type { RemoteExecutor } from '../remote/executor.js';
import type { ShipnodeApp } from '../../shared/types.js';
import { getPm2Name } from '../pm2/apps.js';
import { isWatt, resolveWattUnits } from '../runtime/watt.js';
import { MISE, shellQuote } from './script.js';
import { parsePlainLine, parsePm2Line, stripAnsi, type ParsedLine } from './log-line.js';

/**
 * One thing worth following: a command that prints log lines forever, plus how
 * to read what it prints.
 *
 * PM2 gives one stream per app (it multiplexes processes and prefixes each
 * line); systemd gives one per unit; Caddy one per access-log file. Each
 * source tags its lines with the server and app it belongs to, so a stream
 * never has to guess.
 */
export interface LogSource {
  server: string;
  /** Empty when the source carries several apps; then each parsed line names its own. */
  app: string;
  kind: 'pm2' | 'systemd' | 'caddy';
  /** The PM2 process names this source follows, first one the namespace. */
  pm2Names?: string[];
  /** Follow command, replaying `backlog` lines first. */
  command(backlog: number): string;
  parse(raw: string): ParsedLine | null;
}

export function pm2FollowCommand(namespace: string, backlog: number): string {
  return `${MISE} && pm2 logs ${shellQuote(namespace)} --lines ${backlog} --no-color 2>&1`;
}

export function journalFollowCommand(unit: string, backlog: number): string {
  return (
    `S=$([ "$(id -u)" = 0 ] || echo sudo); ` +
    `$S journalctl -u ${shellQuote(unit)} -n ${backlog} -f --no-pager -o cat 2>&1`
  );
}

export function caddyFollowCommand(appName: string, backlog: number): string {
  const file = shellQuote(`/var/log/caddy/${appName}.log`);
  // -F keeps following across log rotation; `sudo -n` fails fast rather than prompting.
  return `sudo -n tail -n ${backlog} -F ${file} 2>/dev/null || tail -n ${backlog} -F ${file} 2>&1`;
}

/**
 * The sources for one app on one server. Watt units are resolved by asking the
 * host, because a blue-green unit carries a colour only the host knows.
 */
export async function planLogSources(
  executor: RemoteExecutor,
  server: string,
  remotePath: string,
  app: ShipnodeApp,
): Promise<LogSource[]> {
  if (app.appType === 'frontend') {
    return [
      {
        server,
        app: app.name,
        kind: 'caddy',
        command: (backlog) => caddyFollowCommand(app.name, backlog),
        parse: parsePlainLine(null),
      },
    ];
  }

  const processes = app.pm2?.apps ?? [];
  if (processes.length === 0) return [];

  if (isWatt(app)) {
    // One unit per declared process, in declaration order. The lines are labelled
    // with the PM2-style name so a process filter means the same on either supervisor.
    const units = await resolveWattUnits(executor, `${remotePath}/${app.name}`, app, { colors: 'active' });
    return units.map((unit, index) => ({
      server,
      app: app.name,
      kind: 'systemd' as const,
      command: (backlog: number) => journalFollowCommand(unit, backlog),
      parse: parsePlainLine(getPm2Name(processes[0].name, processes[index].name)),
    }));
  }

  // Same namespace `shipnode logs` and the collector use: the first process names the deployment.
  const namespace = processes[0].name;
  return [
    {
      server,
      app: app.name,
      kind: 'pm2',
      command: (backlog) => pm2FollowCommand(namespace, backlog),
      parse: parsePm2Line,
      pm2Names: processes.map((entry) => getPm2Name(namespace, entry.name)),
    },
  ];
}

/** Follow every PM2 process of the host, after printing the list that says which id is whose. */
export function pm2FollowAllCommand(backlog: number): string {
  return `${MISE} && pm2 jlist && echo && pm2 logs all --lines ${backlog} --no-color 2>&1`;
}

/**
 * One server's sources, with its PM2 apps sharing a single `pm2 logs`.
 *
 * A follower per app costs an SSH channel and a Node process on the server
 * each. OpenSSH allows ten channels per connection by default, so a server
 * with many apps ran out, and the next health check read as "unreachable".
 */
export function sharePm2Follower(sources: LogSource[]): LogSource[] {
  const pm2 = sources.filter((source) => source.kind === 'pm2');
  if (pm2.length < 2) return sources;
  const shared: LogSource = {
    server: pm2[0].server,
    app: '',
    kind: 'pm2',
    command: pm2FollowAllCommand,
    parse: parseSharedPm2(pm2),
  };
  return [shared, ...sources.filter((source) => source.kind !== 'pm2')];
}

/**
 * Lines of `pm2FollowAllCommand`, sorted by app. Processes of other projects on
 * the host are dropped, and so is the process list itself: it holds their
 * environment.
 *
 * PM2 cuts names short in the backlog, so the id decides. A process started
 * later, by a deploy, is not in the list; its lines carry the full name.
 */
function parseSharedPm2(sources: LogSource[]): (raw: string) => ParsedLine | null {
  const appByNamespace = new Map<string, string>();
  const appByName = new Map<string, string>();
  for (const { app, pm2Names = [] } of sources) {
    appByNamespace.set(pm2Names[0], app);
    for (const name of pm2Names) {
      for (const suffix of ['', '-blue', '-green']) appByName.set(`${name}${suffix}`, app);
    }
  }
  let listed = new Map<string, { name: string; app: string | undefined }>();

  return (raw) => {
    if (/^\[(\{|\])/.test(raw)) {
      listed = new Map(
        readProcessList(raw).map(({ id, name, namespace }) => [
          id,
          { name, app: appByNamespace.get(namespace) ?? appByName.get(name) },
        ]),
      );
      return null;
    }
    const match = /^(\d+)\|/.exec(stripAnsi(raw));
    const parsed = parsePm2Line(raw);
    if (match === null || parsed === null || parsed.process === null) return null;
    const known = listed.get(match[1]);
    if (known !== undefined && known.name.startsWith(parsed.process)) {
      return known.app === undefined ? null : { app: known.app, process: known.name, text: parsed.text };
    }
    const app = appByName.get(parsed.process);
    return app === undefined ? null : { app, process: parsed.process, text: parsed.text };
  };
}

function readProcessList(raw: string): Array<{ id: string; name: string; namespace: string }> {
  try {
    const list = JSON.parse(raw) as Array<{ pm_id: number; name: string; pm2_env?: { namespace?: string } }>;
    return list.map((entry) => ({
      id: String(entry.pm_id),
      name: entry.name,
      namespace: entry.pm2_env?.namespace ?? '',
    }));
  } catch {
    return [];
  }
}
