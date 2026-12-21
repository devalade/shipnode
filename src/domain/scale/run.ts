import { Cause, Effect, Exit } from 'effect';
import type { ProviderFleet } from '../../compose/provider-fleets.js';
import { loadConfig } from '../../config/loader.js';
import { readProviderState, withFleet, writeProviderState, type ProviderServer } from '../../config/provider-state.js';
import { SshConnection } from '../../infrastructure/ssh/connection.js';
import { applyBalancer } from '../../services/balancer.service.js';
import type { SshConfig } from '../../shared/types.js';
import { PROJECT_LABEL } from '../../shared/ownership.js';
import { confirm } from '../../cli/prompt.js';
import { cmdDeploy } from '../../cli/commands/deploy.js';
import { cmdSetup } from '../../cli/commands/setup.js';
import { ui } from '../../cli/ui.js';
import {
  createServer,
  deleteServer,
  FLEET_LABEL,
  findNetworkId,
  fleetLabels,
  listServers,
  PENDING_LABEL,
  updateLabels,
  waitForServer,
} from '../hetzner/client.js';
import { runHetzner, type HetznerDeps } from '../hetzner/run.js';
import { realSleep } from '../hetzner/services.js';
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
  /** Never logged, never in an error message. */
  token: string;
  endpoint?: string | undefined;
  /** For tests: replaces fetch, the sleep between polls, and one SSH login attempt. */
  fetch?: typeof fetch | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  sshProbe?: ((ssh: SshConfig) => Promise<void>) | undefined;
}

const SSH_RETRY_MS = 5000;
const SSH_ATTEMPTS = 36; // 36 x 5 s = 180 s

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

/** The real operations: Hetzner, the state file, SSH, and the setup/deploy commands. */
export function liveScaleOps(input: LiveScaleInput): ScaleOps['Service'] {
  const deps: HetznerDeps = {
    token: input.token,
    ...(input.endpoint === undefined ? {} : { endpoint: input.endpoint }),
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
    ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
  };
  const sleep = input.sleep ?? realSleep;
  const probe = input.sshProbe ?? probeSsh;
  const connect = async (ssh: SshConfig): Promise<{ executor: SshConnection; close: () => void }> => {
    const connection = new SshConnection();
    await connection.connect(ssh);
    return { executor: connection, close: () => connection.disconnect() };
  };

  return {
    listLive: (fleet) =>
      attempt('list', undefined, async () => {
        const labels = fleetLabels(input.project, fleet.name);
        const servers = await runHetzner(listServers(labels), deps);
        // Whatever the API answered, only servers with both labels are ever ours.
        return servers.filter(
          (server) => server.labels[PROJECT_LABEL] === input.project && server.labels[FLEET_LABEL] === fleet.name,
        );
      }),

    networkId: (fleet) =>
      attempt('network', undefined, async () => {
        const network = fleet.hetzner.network;
        return network === undefined ? undefined : await runHetzner(findNetworkId(network), deps);
      }),

    create: (name, fleet, networkId) =>
      attempt(
        'create',
        name,
        () =>
          runHetzner(
            Effect.gen(function* () {
              const { server } = yield* createServer({
                name,
                type: fleet.hetzner.type,
                image: fleet.hetzner.image,
                location: fleet.hetzner.location,
                sshKeys: [...fleet.hetzner.sshKeys],
                // Pending until it is set up, deployed and in the balancer.
                labels: { ...fleetLabels(input.project, fleet.name), [PENDING_LABEL]: 'true' },
                ...(networkId === undefined ? {} : { networkId }),
              });
              return yield* waitForServer(server.id, networkId === undefined ? {} : { needPrivateIpOn: networkId });
            }),
            deps,
          ),
        (message) =>
          `${message}. If Hetzner created the server, it carries the fleet labels and the next shipnode scale adopts it`,
      ),

    markReady: (server) =>
      attempt('ready', server.name, async () => {
        // Same guard as destroy: only ever touch a server with this project's labels.
        if (server.labels[PROJECT_LABEL] !== input.project || server.labels[FLEET_LABEL] === undefined) {
          throw new Error(`refusing to change ${server.name}: it does not carry this project's labels`);
        }
        const labels: Record<string, string> = {};
        for (const [key, value] of Object.entries(server.labels)) {
          if (key !== PENDING_LABEL) {
            labels[key] = value;
          }
        }
        await runHetzner(updateLabels(server.id, labels), deps);
      }),

    destroy: (server) =>
      attempt('destroy', server.name, async () => {
        // Last line of defence: never delete a server without this project's labels.
        if (server.labels[PROJECT_LABEL] !== input.project || server.labels[FLEET_LABEL] === undefined) {
          throw new Error(`refusing to delete ${server.name}: it does not carry this project's labels`);
        }
        await runHetzner(deleteServer(server.id), deps);
      }),

    saveState: (fleet, servers) =>
      attempt('save state', undefined, async () => {
        const state = await readProviderState(input.cwd);
        await writeProviderState(input.cwd, withFleet(state, fleet, servers));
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
          const identityFile = fleet.hetzner.identityFile;
          const base = { host: server.host, port: 22, ...(identityFile === undefined ? {} : { identityFile }) };
          const users = fleet.hetzner.user === 'root' ? ['root'] : [fleet.hetzner.user, 'root'];
          for (let tries = 0; tries < SSH_ATTEMPTS; tries += 1) {
            for (const user of users) {
              try {
                await probe({ ...base, user });
                return;
              } catch {
                // not up yet; try the next user, then wait
              }
            }
            await sleep(SSH_RETRY_MS);
          }
          throw new Error(`no SSH login on ${server.host} after ${(SSH_ATTEMPTS * SSH_RETRY_MS) / 1000} seconds`);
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
