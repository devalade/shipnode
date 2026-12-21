import { createConnection } from 'node:net';
import { Cause, Effect, Exit } from 'effect';
import { loadConfig } from '../../config/loader.js';
import { SshConnection } from '../../infrastructure/ssh/connection.js';
import { ui } from '../../cli/ui.js';
import type { ShipnodeConfig } from '../../shared/types.js';
import { AutoscaleFailed, describeAutoscaleError } from './errors.js';
import { LOAD_COMMAND, parseLoad } from './measure.js';
import { AutoscaleOps } from './services.js';

/**
 * The seam between Effect and the Promise-based CLI. A typed failure becomes an
 * ordinary Error with one line; defects keep propagating.
 */
export async function runAutoscale<A>(
  program: Effect.Effect<A, AutoscaleFailed, AutoscaleOps>,
  ops: AutoscaleOps['Service'],
): Promise<A> {
  const exit = await Effect.runPromiseExit(program.pipe(Effect.provideService(AutoscaleOps, ops)));
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  const error = Cause.squash(exit.cause);
  if (error instanceof AutoscaleFailed) {
    throw new Error(describeAutoscaleError(error));
  }
  throw error;
}

const CONNECT_TIMEOUT_MS = 5000;

function connects(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (open: boolean): void => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

export interface LiveAutoscaleInput {
  cwd: string;
  configPath?: string | undefined;
}

/**
 * The real operations. The config is loaded once, on the first measurement, so
 * the command can write the state file first and have the new servers in it.
 */
export function liveAutoscaleOps(input: LiveAutoscaleInput): AutoscaleOps['Service'] {
  let config: Promise<ShipnodeConfig> | undefined;
  const configOnce = (): Promise<ShipnodeConfig> => {
    config ??= loadConfig(input.cwd, input.configPath, { secrets: 'optional' });
    return config;
  };

  return {
    measure: (server) =>
      Effect.promise(async () => {
        const connection = new SshConnection();
        try {
          const loaded = await configOnce();
          const ssh = loaded.servers[server];
          if (ssh === undefined) {
            return undefined;
          }
          await connection.connect(ssh);
          const result = await connection.exec(LOAD_COMMAND);
          return result.exitCode === 0 ? parseLoad(result.stdout) : undefined;
        } catch {
          return undefined;
        } finally {
          connection.disconnect();
        }
      }),
    reachable: (server) =>
      Effect.promise(async () => {
        try {
          const ssh = (await configOnce()).servers[server];
          if (ssh === undefined) {
            return true;
          }
          const open = await Promise.all([connects(ssh.host, 22), connects(ssh.host, 80)]);
          return open.includes(true);
        } catch {
          return true;
        }
      }),
    now: () => Effect.sync(() => new Date()),
    log: (line) => Effect.sync(() => ui.info(line)),
  };
}
