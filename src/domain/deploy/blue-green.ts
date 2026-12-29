import type { RemoteExecutor } from '../remote/executor.js';
import { getPm2Name } from '../pm2/apps.js';

/**
 * Blue-green release state.
 *
 * A zero-downtime backend web app runs on two ports — blue and green. Exactly
 * one colour is "active" (Caddy's upstream points at it) at a time; the other
 * colour either doesn't exist yet or is the previous release, kept resident so
 * a rollback is an instant Caddy flip. Each deploy boots the *idle* colour,
 * health-checks it, then flips.
 *
 * The port pair is fixed at the first deploy and persisted, so later config
 * changes to the web port don't silently re-home a running colour.
 */

export type DeployColor = 'blue' | 'green';

export interface DeployState {
  activeColor: DeployColor;
  bluePort: number;
  greenPort: number;
  /**
   * The release each colour was last booted from. Warm rollback needs it: the
   * idle colour is stopped after a flip, and bringing it back means starting it
   * from its own release. Absent in state written before warm rollback existed.
   */
  blueRelease?: string;
  greenRelease?: string;
}

/** The release a colour was booted from, if the state recorded it. */
export function releaseFor(state: DeployState, color: DeployColor): string | undefined {
  return color === 'blue' ? state.blueRelease : state.greenRelease;
}

/** `state` with `color` now running `release`. */
export function withRelease(state: DeployState, color: DeployColor, release: string): DeployState {
  return color === 'blue' ? { ...state, blueRelease: release } : { ...state, greenRelease: release };
}

export interface DeployTarget {
  /** The colour this deploy boots (the idle one). */
  color: DeployColor;
  /** Port the target colour listens on. */
  port: number;
  /** The colour currently serving traffic, or null on the first deploy. */
  previousColor: DeployColor | null;
  /** Port the previous colour listens on, or null on the first deploy. */
  previousPort: number | null;
  /** Port pair to persist once the flip succeeds. */
  bluePort: number;
  greenPort: number;
  /** Releases already recorded for each colour, carried forward when the flip is persisted. */
  blueRelease?: string;
  greenRelease?: string;
}

export function otherColor(color: DeployColor): DeployColor {
  return color === 'blue' ? 'green' : 'blue';
}

export function portFor(color: DeployColor, state: DeployState): number {
  return color === 'blue' ? state.bluePort : state.greenPort;
}

const ALT_PORT_OFFSET = 10_000;
const MAX_TCP_PORT = 65_535;

/**
 * Resolve the green port.
 *
 * An explicit `altPort` wins. Otherwise the default is 10,000 above the web
 * port, or 10,000 below it near the top of the TCP port range.
 */
export function resolveAltPort(webPort: number, altPort?: number): number {
  if (altPort !== undefined) return altPort;
  return webPort <= MAX_TCP_PORT - ALT_PORT_OFFSET
    ? webPort + ALT_PORT_OFFSET
    : webPort - ALT_PORT_OFFSET;
}

/** PM2 process name for the web app of a given colour (`api-blue`, `api-green`). */
export function coloredWebName(namespace: string, webAppName: string, color: DeployColor): string {
  return `${getPm2Name(namespace, webAppName)}-${color}`;
}

function stateFile(appPath: string): string {
  return `${appPath}/.shipnode/deploy-state.json`;
}

export async function readDeployState(
  executor: RemoteExecutor,
  appPath: string,
): Promise<DeployState | null> {
  const result = await executor.exec(`cat "${stateFile(appPath)}" 2>/dev/null || echo ''`);
  return parseDeployState(result.stdout.trim());
}

/** The states of many apps on one server, in one command: a channel per app runs into sshd's limit. */
export async function readDeployStates(
  executor: RemoteExecutor,
  appPaths: string[],
): Promise<Array<DeployState | null>> {
  if (appPaths.length === 0) return [];
  const marker = '@@SHIPNODE:state@@';
  const result = await executor.exec(
    appPaths.map((path) => `echo '${marker}'; cat "${stateFile(path)}" 2>/dev/null; echo`).join('; '),
  );
  const parts = result.stdout.split(marker).slice(1);
  if (parts.length !== appPaths.length) throw new Error('Could not read the deploy states.');
  return parts.map((part) => parseDeployState(part.trim()));
}

function parseDeployState(raw: string): DeployState | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'activeColor' in parsed &&
      'bluePort' in parsed &&
      'greenPort' in parsed &&
      (parsed.activeColor === 'blue' || parsed.activeColor === 'green') &&
      typeof parsed.bluePort === 'number' &&
      typeof parsed.greenPort === 'number'
    ) {
      const recorded = (key: 'blueRelease' | 'greenRelease'): { [k in typeof key]?: string } => {
        const value = (parsed as Record<string, unknown>)[key];
        return typeof value === 'string' && value !== '' ? { [key]: value } : {};
      };
      return {
        activeColor: parsed.activeColor,
        bluePort: parsed.bluePort,
        greenPort: parsed.greenPort,
        ...recorded('blueRelease'),
        ...recorded('greenRelease'),
      };
    }
  } catch {
    // Corrupt/legacy state is treated as "no state" — the next deploy behaves
    // like a first deploy (targets blue on the web port).
  }
  return null;
}

export async function writeDeployState(
  executor: RemoteExecutor,
  appPath: string,
  state: DeployState,
): Promise<void> {
  const b64 = Buffer.from(JSON.stringify(state, null, 2)).toString('base64');
  await executor.execOrThrow(
    `mkdir -p "${appPath}/.shipnode" && printf '%s' '${b64}' | base64 -d > "${stateFile(appPath)}"`,
  );
}

/**
 * Decide which colour/port the incoming release targets.
 *
 * First deploy (no state): target green on the alternate port. This preserves
 * a pre-blue-green, uncoloured process on the configured web (blue) port until
 * Caddy has switched traffic to the new release.
 * Otherwise: target the idle colour (opposite of the active one).
 */
export function resolveTarget(
  state: DeployState | null,
  webPort: number,
  altPort: number,
): DeployTarget {
  if (!state) {
    return {
      color: 'green',
      port: altPort,
      previousColor: null,
      previousPort: null,
      bluePort: webPort,
      greenPort: altPort,
    };
  }
  const target = otherColor(state.activeColor);
  return {
    color: target,
    port: portFor(target, state),
    previousColor: state.activeColor,
    previousPort: portFor(state.activeColor, state),
    bluePort: state.bluePort,
    greenPort: state.greenPort,
    blueRelease: state.blueRelease,
    greenRelease: state.greenRelease,
  };
}
