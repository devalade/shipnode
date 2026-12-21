import { Effect } from 'effect';
import { expandHome } from '../../shared/home-path.js';
import { PROJECT_LABEL } from '../../shared/ownership.js';
import type { ProvidedServer, ProviderContext, ProviderSession, ServerProvider } from '../provider/contract.js';
import {
  createServer,
  deleteServer,
  FLEET_LABEL,
  findNetworkId,
  fleetLabels,
  isPending,
  isValidLabelValue,
  listServers,
  PENDING_LABEL,
  SILENT_LABEL,
  updateLabels,
  waitForServer,
  type HetznerServer,
} from './client.js';
import { runHetzner, type HetznerDeps } from './run.js';
import { endpointFromEnv, tokenFromEnv } from './services.js';

export interface HetznerOptions {
  /** The server type, for example `cpx22`. There is no default: Hetzner changes its line-up. */
  type: string;
  /** The location, for example `nbg1`. There is no default. */
  location: string;
  /** Names of SSH keys already uploaded to the Hetzner project. */
  sshKeys: string[];
  /** Defaults to `ubuntu-24.04`. */
  image?: string;
  /** The name of an existing Hetzner network the servers join. */
  network?: string;
  /** The login user on created servers. Defaults to `deploy`. */
  user?: string;
  identityFile?: string;
}

export interface HetznerProviderDeps {
  /** For tests: replaces fetch. */
  fetch?: typeof fetch;
  /** For tests: replaces the sleep between polls. */
  sleep?: (ms: number) => Promise<void>;
}

function labelValueProblem(what: string, value: string): string {
  return `hetzner: the ${what} name "${value}" cannot be a Hetzner label value (1 to 63 letters, digits, '.', '_' or '-', starting and ending with a letter or digit)`;
}

function ownedBy(server: HetznerServer, context: ProviderContext): boolean {
  return server.labels[PROJECT_LABEL] === context.project && server.labels[FLEET_LABEL] === context.fleet;
}

/**
 * Servers on Hetzner Cloud. Ownership is two labels, `shipnode.project` and
 * `shipnode.fleet`; "pending" is a third label, `shipnode.pending`. The token is
 * read from `HCLOUD_TOKEN` in `connect` and lives only in the session's closure.
 */
export function hetzner(options: HetznerOptions, providerDeps: HetznerProviderDeps = {}): ServerProvider {
  const image = options.image ?? 'ubuntu-24.04';
  // Copied: a later change to the caller's array must not change the provider.
  const sshKeys = [...options.sshKeys];
  const ssh: ServerProvider['ssh'] = {
    user: options.user ?? 'deploy',
    ...(options.identityFile === undefined ? {} : { identityFile: expandHome(options.identityFile) }),
  };

  return {
    name: 'hetzner',
    ssh,

    problems: () => {
      const problems: string[] = [];
      if (options.type.length === 0 || options.location.length === 0) {
        problems.push('hetzner() needs a type and a location');
      }
      if (sshKeys.length === 0) {
        problems.push('hetzner() needs at least one SSH key name');
      }
      return problems;
    },

    connect: async (context): Promise<ProviderSession> => {
      const token = await runHetzner(tokenFromEnv(context.env), { token: '' });
      if (!isValidLabelValue(context.project)) {
        throw new Error(labelValueProblem('project', context.project));
      }
      if (!isValidLabelValue(context.fleet)) {
        throw new Error(labelValueProblem('fleet', context.fleet));
      }

      const endpoint = endpointFromEnv(context.env);
      const deps: HetznerDeps = {
        token,
        ...(endpoint === undefined ? {} : { endpoint }),
        ...(providerDeps.fetch === undefined ? {} : { fetch: providerDeps.fetch }),
        ...(providerDeps.sleep === undefined ? {} : { sleep: providerDeps.sleep }),
      };

      // The network id, found once per session, and only when the fleet has a network.
      let network: Promise<number | undefined> | undefined;
      const networkId = (): Promise<number | undefined> => {
        const name = options.network;
        if (name === undefined) {
          return Promise.resolve(undefined);
        }
        network ??= runHetzner(findNetworkId(name), deps).catch((error: unknown) => {
          network = undefined;
          throw error;
        });
        return network;
      };

      // Every server this session returned, with the labels Hetzner reported. destroy
      // and markReady act on these, never on what the caller hands in.
      const known = new Map<string, HetznerServer>();
      const provided = (server: HetznerServer, id: number | undefined): ProvidedServer => {
        known.set(String(server.id), server);
        const privateIp = id === undefined ? undefined : server.privateIps.find((entry) => entry.network === id)?.ip;
        const silent = Number(server.labels[SILENT_LABEL]);
        return {
          ...(Number.isInteger(silent) && silent > 0 ? { silentPasses: silent } : {}),
          id: String(server.id),
          name: server.name,
          host: server.ipv4,
          privateAddress: privateIp,
          created: server.created,
          pending: isPending(server),
        };
      };

      // The server this session knows for `server.id`, when it still carries both labels.
      const owned = (server: ProvidedServer, verb: string): HetznerServer => {
        const remembered = known.get(server.id);
        if (remembered === undefined) {
          throw new Error(`refusing to ${verb} ${server.name}: this session did not list or create it`);
        }
        if (!ownedBy(remembered, context)) {
          throw new Error(`refusing to ${verb} ${server.name}: it does not carry this project's labels`);
        }
        return remembered;
      };

      return {
        list: async () => {
          const found = await runHetzner(listServers(fleetLabels(context.project, context.fleet)), deps);
          // Whatever the API answered, only servers with both labels are ever ours.
          const mine = found.filter((server) => ownedBy(server, context));
          const id = await networkId();
          return mine.map((server) => provided(server, id));
        },

        create: async (name) => {
          const id = await networkId();
          try {
            const created = await runHetzner(
              Effect.gen(function* () {
                const { server } = yield* createServer({
                  name,
                  type: options.type,
                  image,
                  location: options.location,
                  sshKeys,
                  // Pending until it is set up, deployed and in the balancer.
                  labels: { ...fleetLabels(context.project, context.fleet), [PENDING_LABEL]: 'true' },
                  ...(id === undefined ? {} : { networkId: id }),
                });
                return yield* waitForServer(server.id, id === undefined ? {} : { needPrivateIpOn: id });
              }),
              deps,
            );
            return provided(created, id);
          } catch (cause) {
            const message = cause instanceof Error ? cause.message : String(cause);
            throw new Error(
              `${message}. If Hetzner created the server, it carries the fleet labels and the next shipnode scale adopts it`,
            );
          }
        },

        markReady: async (server) => {
          const remembered = owned(server, 'change');
          const labels: Record<string, string> = {};
          for (const [key, value] of Object.entries(remembered.labels)) {
            if (key !== PENDING_LABEL) {
              labels[key] = value;
            }
          }
          const updated = await runHetzner(updateLabels(remembered.id, labels), deps);
          known.set(server.id, updated);
        },

        setSilentPasses: async (server, passes) => {
          const remembered = owned(server, 'change');
          // Hetzner replaces the whole label set, so every other label is sent back.
          const labels: Record<string, string> = {};
          for (const [key, value] of Object.entries(remembered.labels)) {
            if (key !== SILENT_LABEL) {
              labels[key] = value;
            }
          }
          if (passes > 0) {
            labels[SILENT_LABEL] = String(passes);
          }
          const updated = await runHetzner(updateLabels(remembered.id, labels), deps);
          known.set(server.id, updated);
        },

        destroy: async (server) => {
          const remembered = owned(server, 'delete');
          await runHetzner(deleteServer(remembered.id), deps);
        },
      };
    },
  };
}
