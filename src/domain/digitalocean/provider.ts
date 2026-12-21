import { Effect } from 'effect';
import { expandHome } from '../../shared/home-path.js';
import type { ProvidedServer, ProviderContext, ProviderSession, ServerProvider } from '../provider/contract.js';
import {
  addTag,
  createDroplet,
  deleteDroplet,
  findSshKeyIds,
  fleetTag,
  isSilentTag,
  isValidTagName,
  listDroplets,
  PENDING_TAG,
  removeTag,
  SILENT_TAG_PREFIX,
  silentCount,
  waitForDroplet,
  type DigitalOceanDroplet,
} from './client.js';
import { runDigitalOcean, type DigitalOceanDeps } from './run.js';
import { endpointFromEnv, tokenFromEnv } from './services.js';

export interface DigitalOceanOptions {
  /** The droplet size, for example `s-2vcpu-4gb`. There is no default. */
  size: string;
  /** The region, for example `fra1`. There is no default. */
  region: string;
  /** Names of SSH keys already added to the DigitalOcean account. */
  sshKeys: string[];
  /** Defaults to `ubuntu-24-04-x64`. */
  image?: string;
  /** The UUID of an existing VPC the servers join. Only then is a private address reported. */
  vpc?: string;
  /** The login user on created servers. Defaults to `deploy`. */
  user?: string;
  identityFile?: string;
}

export interface DigitalOceanProviderDeps {
  /** For tests: replaces fetch. */
  fetch?: typeof fetch;
  /** For tests: replaces the sleep between polls. */
  sleep?: (ms: number) => Promise<void>;
}

function tagNameProblem(what: string, value: string): string {
  return `digitalocean: the ${what} name "${value}" cannot be used: a DigitalOcean tag needs lowercase letters, digits, '-' or '_' (at most 63 characters).`;
}

/**
 * Droplets on DigitalOcean. Ownership is one tag, `shipnode:fleet:<project>:<fleet>`;
 * "pending" is a second tag, `shipnode:pending`. The token is read from
 * `DIGITALOCEAN_ACCESS_TOKEN` in `connect` and lives only in the session's closure.
 */
export function digitalocean(
  options: DigitalOceanOptions,
  providerDeps: DigitalOceanProviderDeps = {},
): ServerProvider {
  const image = options.image ?? 'ubuntu-24-04-x64';
  // Copied: a later change to the caller's array must not change the provider.
  const sshKeys = [...options.sshKeys];
  const vpc = options.vpc;
  const ssh: ServerProvider['ssh'] = {
    user: options.user ?? 'deploy',
    ...(options.identityFile === undefined ? {} : { identityFile: expandHome(options.identityFile) }),
  };

  return {
    name: 'digitalocean',
    ssh,

    problems: () => {
      const problems: string[] = [];
      if (options.size.length === 0 || options.region.length === 0) {
        problems.push('digitalocean() needs a size and a region');
      }
      if (sshKeys.length === 0) {
        problems.push('digitalocean() needs at least one SSH key name');
      }
      return problems;
    },

    connect: async (context: ProviderContext): Promise<ProviderSession> => {
      const token = await runDigitalOcean(tokenFromEnv(context.env), { token: '' });
      if (!isValidTagName(context.project)) {
        throw new Error(tagNameProblem('project', context.project));
      }
      if (!isValidTagName(context.fleet)) {
        throw new Error(tagNameProblem('fleet', context.fleet));
      }

      const endpoint = endpointFromEnv(context.env);
      const deps: DigitalOceanDeps = {
        token,
        ...(endpoint === undefined ? {} : { endpoint }),
        ...(providerDeps.fetch === undefined ? {} : { fetch: providerDeps.fetch }),
        ...(providerDeps.sleep === undefined ? {} : { sleep: providerDeps.sleep }),
      };
      const ownerTag = fleetTag(context.project, context.fleet);

      // The SSH key ids, found once per session.
      let keys: Promise<number[]> | undefined;
      const sshKeyIds = (): Promise<number[]> => {
        keys ??= runDigitalOcean(findSshKeyIds(sshKeys), deps).catch((error: unknown) => {
          keys = undefined;
          throw error;
        });
        return keys;
      };

      // Every droplet this session returned, with the tags DigitalOcean reported. destroy
      // and markReady act on these, never on what the caller hands in.
      const known = new Map<string, DigitalOceanDroplet>();
      const provided = (droplet: DigitalOceanDroplet): ProvidedServer => {
        known.set(String(droplet.id), droplet);
        const silent = silentCount(droplet.tags);
        return {
          ...(silent > 0 ? { silentPasses: silent } : {}),
          id: String(droplet.id),
          name: droplet.name,
          host: droplet.ipv4,
          privateAddress: vpc !== undefined && droplet.vpcUuid === vpc ? droplet.privateIpv4 : undefined,
          created: droplet.created,
          pending: droplet.tags.includes(PENDING_TAG),
        };
      };

      // The droplet this session knows for `server.id`, when it still carries the ownership tag.
      const owned = (server: ProvidedServer, verb: string): DigitalOceanDroplet => {
        const remembered = known.get(server.id);
        if (remembered === undefined) {
          throw new Error(`refusing to ${verb} ${server.name}: this session did not list or create it`);
        }
        if (!remembered.tags.includes(ownerTag)) {
          throw new Error(`refusing to ${verb} ${server.name}: it does not carry this project's tag`);
        }
        return remembered;
      };

      const untag = async (droplet: DigitalOceanDroplet, tag: string): Promise<DigitalOceanDroplet> => {
        await runDigitalOcean(removeTag(droplet.id, tag), deps);
        const updated = { ...droplet, tags: droplet.tags.filter((entry) => entry !== tag) };
        known.set(String(droplet.id), updated);
        return updated;
      };

      return {
        list: async () => {
          const found = await runDigitalOcean(listDroplets(ownerTag), deps);
          // Whatever the API answered, only droplets with the ownership tag are ever ours.
          return found.filter((droplet) => droplet.tags.includes(ownerTag)).map(provided);
        },

        create: async (name) => {
          const ids = await sshKeyIds();
          // Pending until it is set up, deployed and in the balancer.
          const tags = [ownerTag, PENDING_TAG];
          try {
            const droplet = await runDigitalOcean(
              Effect.gen(function* () {
                const { id } = yield* createDroplet({
                  name,
                  region: options.region,
                  size: options.size,
                  image,
                  sshKeys: ids,
                  tags,
                  ...(vpc === undefined ? {} : { vpc }),
                });
                return yield* waitForDroplet(id, vpc === undefined ? {} : { needPrivateIpIn: vpc });
              }),
              deps,
            );
            // The tags field can lag behind creation, so the tags that were sent count too.
            return provided({ ...droplet, tags: [...new Set([...tags, ...droplet.tags])] });
          } catch (cause) {
            const message = cause instanceof Error ? cause.message : String(cause);
            throw new Error(
              `${message}. If DigitalOcean created the server, it carries the fleet tag and the next shipnode scale adopts it`,
            );
          }
        },

        markReady: async (server) => {
          await untag(owned(server, 'change'), PENDING_TAG);
        },

        setSilentPasses: async (server, passes) => {
          let remembered = owned(server, 'change');
          const wanted = passes > 0 ? `${SILENT_TAG_PREFIX}${passes}` : undefined;
          // Added before the others go, so the count is never lost halfway.
          if (wanted !== undefined && !remembered.tags.includes(wanted)) {
            await runDigitalOcean(addTag(remembered.id, wanted), deps);
            remembered = { ...remembered, tags: [...remembered.tags, wanted] };
            known.set(server.id, remembered);
          }
          for (const tag of remembered.tags.filter((entry) => isSilentTag(entry) && entry !== wanted)) {
            remembered = await untag(remembered, tag);
          }
        },

        destroy: async (server) => {
          const remembered = owned(server, 'delete');
          await runDigitalOcean(deleteDroplet(remembered.id), deps);
        },
      };
    },
  };
}
