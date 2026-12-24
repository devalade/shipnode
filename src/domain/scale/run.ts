import { Cause, Effect, Exit } from 'effect';
import type { ProviderFleet } from '../../compose/provider-fleets.js';
import { loadConfig } from '../../config/loader.js';
import { pruneHostKeys, recordHostKey } from '../../config/known-hosts.js';
import { readProviderState, withFleet, writeProviderState, type ProviderServer } from '../../config/provider-state.js';
import { fetchHostKey } from '../../infrastructure/ssh/host-key.js';
import { SshConnection } from '../../infrastructure/ssh/connection.js';
import { applyBalancer } from '../../services/balancer.service.js';
import { drainReplicaCommand } from '../../services/caddy.service.js';
import { DRAIN_SECONDS } from '../deploy/retention.js';
import { applyFirewall } from '../../services/firewall.service.js';
import type { SshConfig } from '../../shared/types.js';
import { confirm } from '../../cli/prompt.js';
import { cmdDeploy } from '../../cli/commands/deploy.js';
import { cmdSetup } from '../../cli/commands/setup.js';
import { ui } from '../../cli/ui.js';
import type { ProvidedServer, ProviderSession } from '../provider/contract.js';
import { expandHome } from '../../shared/home-path.js';
import { fleetReplicas } from '../servers.js';
import { describeScaleError, ScaleFailed } from './errors.js';
import { ScaleOps } from './services.js';

/**
 * The seam between Effect and the Promise-based CLI. A typed failure becomes an
 * ordinary Error with one line; defects keep propagating.
 */
export async function runScale<A>(
  program: Effect.Effect<A, ScaleFailed, ScaleOps>,
  ops: ScaleOps['Service'],
): Promise<A> {
  const exit = await Effect.runPromiseExit(program.pipe(Effect.provideService(ScaleOps, ops)));
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  const error = Cause.squash(exit.cause);
  if (error instanceof ScaleFailed) {
    throw new Error(describeScaleError(error));
  }
  throw error;
}

export interface LiveScaleInput {
  cwd: string;
  configPath?: string | undefined;
  project: string;
  /**
   * The process environment, handed to each provider in `connect`. ShipNode
   * itself reads no credential from it.
   */
  env: Record<string, string | undefined>;
  /** For tests: replaces one SSH login attempt. */
  sshProbe?: ((ssh: SshConfig) => Promise<void>) | undefined;
  /** For tests: replaces the sleep between SSH login attempts. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
  /** For tests: replaces reading the host key a new server presents. */
  hostKey?: ((host: string) => Promise<Buffer>) | undefined;
}

const SSH_RETRY_MS = 5000;
const SSH_ATTEMPTS = 36; // 36 x 5 s = 180 s

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Run a Promise as a step; any rejection becomes a `ScaleFailed` for that step. */
function attempt<A>(
  step: string,
  server: string | undefined,
  run: () => Promise<A>,
  describe: (message: string) => string = (message) => message,
): Effect.Effect<A, ScaleFailed> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => new ScaleFailed({ step, server, message: describe(messageOf(cause)) }),
  });
}

async function probeSsh(ssh: SshConfig): Promise<void> {
  const connection = new SshConnection();
  await connection.connect(ssh);
  connection.disconnect();
}

/** One fleet's open provider session and the ids that session handed out in this run. */
interface FleetSession {
  readonly session: ProviderSession;
  readonly ids: Set<string>;
}

/** The real operations: the fleet's provider, the state file, SSH, and the setup/deploy commands. */
export function liveScaleOps(input: LiveScaleInput): ScaleOps['Service'] {
  const sleep = input.sleep ?? realSleep;
  const probe = input.sshProbe ?? probeSsh;
  const hostKey = input.hostKey ?? ((host: string) => fetchHostKey(host));
  const connect = async (ssh: SshConfig): Promise<{ executor: SshConnection; close: () => void }> => {
    const connection = new SshConnection();
    await connection.connect(ssh);
    return { executor: connection, close: () => connection.disconnect() };
  };

  // Each fleet's provider is connected once per run.
  const sessions = new Map<string, Promise<FleetSession>>();
  const sessionOf = (fleet: ProviderFleet): Promise<FleetSession> => {
    let opened = sessions.get(fleet.name);
    if (opened === undefined) {
      opened = fleet.provider
        .connect({ project: input.project, fleet: fleet.name, env: input.env })
        .then((session) => ({ session, ids: new Set<string>() }));
      sessions.set(fleet.name, opened);
    }
    return opened;
  };
  const open = (fleet: ProviderFleet): Effect.Effect<FleetSession, ScaleFailed> =>
    attempt('connect', undefined, () => sessionOf(fleet));

  // ShipNode's own guard, on top of the provider's: a server is only ever changed or
  // deleted when the same session listed or created it in this run.
  const guarded = (opened: FleetSession, server: ProvidedServer, verb: string): void => {
    if (!opened.ids.has(server.id)) {
      throw new Error(`refusing to ${verb} ${server.name}: it was not listed or created by the provider in this run`);
    }
  };

  return {
    listLive: (fleet) =>
      open(fleet).pipe(
        Effect.flatMap((opened) =>
          attempt('list', undefined, async () => {
            const servers = await opened.session.list();
            for (const server of servers) {
              opened.ids.add(server.id);
            }
            return servers;
          })),
      ),

    create: (name, fleet) =>
      open(fleet).pipe(
        Effect.flatMap((opened) =>
          attempt('create', name, async () => {
            const server = await opened.session.create(name);
            opened.ids.add(server.id);
            return server;
          })),
      ),

    markReady: (server, fleet) =>
      open(fleet).pipe(
        Effect.flatMap((opened) =>
          attempt('ready', server.name, async () => {
            guarded(opened, server, 'change');
            await opened.session.markReady(server);
          })),
      ),

    canCountSilence: (fleet) =>
      open(fleet).pipe(Effect.map((opened) => opened.session.setSilentPasses !== undefined)),

    setSilentPasses: (server, passes, fleet) =>
      open(fleet).pipe(
        Effect.flatMap((opened) =>
          attempt('count silent passes', server.name, async () => {
            guarded(opened, server, 'change');
            if (opened.session.setSilentPasses === undefined) {
              throw new Error(`${fleet.provider.name} has no setSilentPasses`);
            }
            await opened.session.setSilentPasses(server, passes);
          })),
      ),

    destroy: (server, fleet) =>
      open(fleet).pipe(
        Effect.flatMap((opened) =>
          attempt('destroy', server.name, async () => {
            guarded(opened, server, 'delete');
            await opened.session.destroy(server);
          })),
      ),

    drain: (server, fleet) =>
      Effect.promise(async () => {
        if (server.host === undefined) {
          return;
        }
        const { identityFile, user } = fleet.provider.ssh;
        try {
          const { executor, close } = await connect({
            host: server.host,
            port: 22,
            user,
            ...(identityFile === undefined ? {} : { identityFile: expandHome(identityFile) }),
          });
          try {
            await executor.exec(drainReplicaCommand(DRAIN_SECONDS), { quiet: true });
          } finally {
            close();
          }
        } catch {
          // Unreachable: it serves nothing, so there is nothing to wait for.
        }
      }),

    saveState: (fleet, servers) =>
      attempt('save state', undefined, async () => {
        const state = withFleet(await readProviderState(input.cwd), fleet, servers);
        await writeProviderState(input.cwd, state);
        // A server that left the fleet takes its host key with it, so a later
        // server on the same address is never checked against the old key.
        const hosts = new Set(Object.values(state.fleets).flat().map((server) => server.host));
        await pruneHostKeys(input.cwd, hosts);
      }),

    placements: () =>
      Effect.promise(async () => {
        const result: Record<string, string[]> = {};
        try {
          const config = await loadConfig(input.cwd, input.configPath, { secrets: 'optional' });
          for (const app of config.apps) {
            result[app.name] = fleetReplicas(config, app);
          }
          return result;
        } catch {
          return {};
        }
      }),

    waitForSsh: (server: ProviderServer, fleet: ProviderFleet) =>
      attempt(
        'ssh',
        server.name,
        async () => {
          const { identityFile, user } = fleet.provider.ssh;
          const base = { host: server.host, port: 22, ...(identityFile === undefined ? {} : { identityFile: expandHome(identityFile) }) };
          const users = user === 'root' ? ['root'] : [user, 'root'];
          const login = async (): Promise<boolean> => {
            for (const user of users) {
              try {
                await probe({ ...base, user });
                return true;
              } catch {
                // not up yet; try the next user
              }
            }
            return false;
          };
          // A handshake can time out right after a good login, so both are retried together.
          const readHostKey = async (): Promise<Buffer> => {
            let loggedIn = false;
            for (let tries = 0; tries < SSH_ATTEMPTS; tries += 1) {
              if (await login()) {
                loggedIn = true;
                try {
                  return await hostKey(server.host);
                } catch {
                  // wait, then try again
                }
              }
              await sleep(SSH_RETRY_MS);
            }
            const seconds = (SSH_ATTEMPTS * SSH_RETRY_MS) / 1000;
            throw new Error(
              loggedIn
                ? `could not read the host key of ${server.host} after ${seconds} seconds`
                : `no SSH login on ${server.host} after ${seconds} seconds`,
            );
          };
          // First contact: record the key, so the upload that follows trusts this server.
          await recordHostKey(input.cwd, server.host, await readHostKey());
        },
        (message) => `${message}. The server is recorded; finish with: shipnode setup --on ${server.name}`,
      ),

    setup: (server) =>
      attempt(
        'setup',
        server,
        () => cmdSetup(input.cwd, { on: server, ...(input.configPath === undefined ? {} : { config: input.configPath }) }),
        (message) => `${message}. The server is recorded; finish with: shipnode setup --on ${server}`,
      ),

    firewall: (server) =>
      attempt(
        'firewall',
        server,
        async () => {
          const config = await loadConfig(input.cwd, input.configPath, { secrets: 'optional' });
          const ssh = config.servers[server];
          if (ssh === undefined) {
            throw new Error(`server ${server} is not in the config`);
          }
          const { executor, close } = await connect(ssh);
          try {
            const outcome = await applyFirewall(executor, config, server);
            const refused = [
              ...outcome.failures.map((failure) => `${failure.label}: ${failure.detail}`),
              ...outcome.dockerFailures.map((detail) => `DOCKER-USER: ${detail}`),
            ];
            if (refused.length > 0) {
              throw new Error(`firewall rules refused: ${refused.join('; ')}`);
            }
          } finally {
            close();
          }
          await probe(ssh);
        },
        (message) => `${message}. The server is recorded and still pending; run the command again to finish it`,
      ),

    deploy: (app, server) =>
      attempt('deploy', server, () =>
        cmdDeploy(input.cwd, {
          app,
          on: server,
          ...(input.configPath === undefined ? {} : { config: input.configPath }),
        }),
      ),

    rebalance: (app) =>
      attempt('balancer', app, async () => {
        const config = await loadConfig(input.cwd, input.configPath, { secrets: 'optional' });
        const found = config.apps.find((candidate) => candidate.name === app);
        if (found === undefined) {
          throw new Error(`app ${app} is not in the config`);
        }
        await applyBalancer(config, found, connect);
      }),

    confirm: (message) => Effect.promise(() => confirm(message)),

    log: (line) => Effect.sync(() => ui.info(line)),
  };
}
