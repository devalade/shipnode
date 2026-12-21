import { Effect } from 'effect';
import { resolveNodeVersion } from '../../shared/constants.js';
import { parseBalancerProject } from '../../shared/ownership.js';
import type { ShipnodeConfig } from '../../shared/types.js';
import { MISE, shellQuote } from '../observe/script.js';
import { Remote } from './services.js';

export interface FoundApp {
  readonly name: string;
  readonly project?: string;
  readonly systemdReferenced: boolean;
}

export interface FoundBalancer {
  readonly appName: string;
  readonly fileName: string;
  readonly project?: string;
}

export interface FoundAccessory {
  readonly name: string;
  readonly project?: string;
}

export interface Pm2Process {
  readonly name: string;
  readonly pmCwd?: string;
}

export interface Discovery {
  readonly apps: readonly FoundApp[];
  readonly balancers: readonly FoundBalancer[];
  readonly accessories: readonly FoundAccessory[];
  readonly pm2: readonly Pm2Process[];
}

export function emptyDiscovery(): Discovery {
  return { apps: [], balancers: [], accessories: [], pm2: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

function optionalMarker(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Directories under remotePath with a `releases` folder, plus systemd references. */
export function appsDiscoveryCommand(remotePath: string): string {
  return (
    `base=${shellQuote(remotePath)}; ` +
    `[ -d "$base" ] || exit 0; cd "$base" || exit 0; ` +
    `for d in */; do ` +
      `[ -d "$d/releases" ] || continue; ` +
      `n=\${d%/}; ` +
      `m=$(cat "$d/.shipnode/project" 2>/dev/null | tr -d '\\r\\n' || true); ` +
      `printf 'APP\\t%s\\t%s\\n' "$n" "$m"; ` +
      `if grep -lF -- "$base/$n/" /etc/systemd/system/*.service >/dev/null 2>&1; then ` +
        `printf 'SYSTEMD\\t%s\\n' "$n"; ` +
      `fi; ` +
    `done; exit 0`
  );
}

export const BALANCER_DISCOVERY_COMMAND =
  `for f in /etc/caddy/conf.d/*-balancer.caddy; do ` +
  `[ -f "$f" ] || continue; ` +
  `l=$(head -n 1 "$f" 2>/dev/null | tr -d '\\r' || true); ` +
  `printf 'BAL\\t%s\\t%s\\n' "$(basename "$f")" "$l"; ` +
  `done; exit 0`;

export const ACCESSORY_DISCOVERY_COMMAND =
  `sudo docker ps -a --format '{{.Names}}\\t{{.Label "shipnode.project"}}' 2>/dev/null || true; exit 0`;

export function pm2DiscoveryCommand(config: Pick<ShipnodeConfig, 'nodeVersion'>): string {
  return `${MISE}; mise exec "node@${resolveNodeVersion(config.nodeVersion)}" -- pm2 jlist 2>/dev/null || true`;
}

export function parseAppsOutput(output: string): FoundApp[] {
  const ordered: Array<{ name: string; project?: string }> = [];
  const systemd = new Set<string>();

  for (const raw of output.split('\n')) {
    const line = stripCr(raw);
    if (line.startsWith('APP\t')) {
      const rest = line.slice(4);
      const tab = rest.indexOf('\t');
      const name = tab === -1 ? rest : rest.slice(0, tab);
      if (name.length === 0 || ordered.some((app) => app.name === name)) continue;
      const project = optionalMarker(tab === -1 ? undefined : rest.slice(tab + 1));
      ordered.push(project === undefined ? { name } : { name, project });
    } else if (line.startsWith('SYSTEMD\t')) {
      const name = line.slice(8).trim();
      if (name.length > 0) systemd.add(name);
    }
  }

  return ordered.map((app) => ({
    name: app.name,
    ...(app.project === undefined ? {} : { project: app.project }),
    systemdReferenced: systemd.has(app.name),
  }));
}

export function parseBalancersOutput(output: string): FoundBalancer[] {
  const balancers: FoundBalancer[] = [];
  const suffix = '-balancer.caddy';

  for (const raw of output.split('\n')) {
    const line = stripCr(raw);
    if (!line.startsWith('BAL\t')) continue;
    const rest = line.slice(4);
    const tab = rest.indexOf('\t');
    const fileName = tab === -1 ? rest : rest.slice(0, tab);
    const firstLine = tab === -1 ? '' : rest.slice(tab + 1);
    if (!fileName.endsWith(suffix)) continue;
    const appName = fileName.slice(0, -suffix.length);
    if (appName.length === 0) continue;
    const project = parseBalancerProject(firstLine);
    balancers.push(project === undefined
      ? { appName, fileName }
      : { appName, fileName, project });
  }

  return balancers;
}

export function parseAccessoriesOutput(output: string): FoundAccessory[] {
  const prefix = 'shipnode-';
  const accessories: FoundAccessory[] = [];

  for (const raw of output.split('\n')) {
    const line = stripCr(raw);
    if (line.length === 0) continue;
    const separator = line.includes('\t') ? '\t' : '\\t';
    if (!line.includes(separator)) continue;
    const fields = line.split(separator);
    const container = (fields[0] ?? '').trim();
    if (!container.startsWith(prefix)) continue;
    const name = container.slice(prefix.length);
    if (name.length === 0) continue;
    const project = optionalMarker(fields[1]);
    accessories.push(project === undefined ? { name } : { name, project });
  }

  return accessories;
}

export function parsePm2Processes(output: string): Pm2Process[] {
  const text = output.trim();
  if (text.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const processes: Pm2Process[] = [];
  for (const entry of parsed) {
    if (!isRecord(entry)) continue;
    const name = entry['name'];
    if (typeof name !== 'string') continue;
    const env = entry['pm2_env'];
    let pmCwd: string | undefined;
    if (isRecord(env)) {
      const value = env['pm_cwd'];
      if (typeof value === 'string') pmCwd = value;
    }
    processes.push(pmCwd === undefined ? { name } : { name, pmCwd });
  }

  return processes;
}

function commandOutput(remote: Remote['Service'], command: string): Effect.Effect<string, never> {
  return remote.exec(command).pipe(
    Effect.map((result) => result.stdout),
    Effect.catch(() => Effect.succeed('')),
  );
}

export function discoverServer(config: ShipnodeConfig): Effect.Effect<Discovery, never, Remote> {
  return Effect.gen(function* () {
    const remote = yield* Remote;
    const appsText = yield* commandOutput(remote, appsDiscoveryCommand(config.remotePath));
    const balancersText = yield* commandOutput(remote, BALANCER_DISCOVERY_COMMAND);
    const accessoriesText = yield* commandOutput(remote, ACCESSORY_DISCOVERY_COMMAND);
    const pm2Text = yield* commandOutput(remote, pm2DiscoveryCommand(config));

    return {
      apps: parseAppsOutput(appsText),
      balancers: parseBalancersOutput(balancersText),
      accessories: parseAccessoriesOutput(accessoriesText),
      pm2: parsePm2Processes(pm2Text),
    };
  });
}
