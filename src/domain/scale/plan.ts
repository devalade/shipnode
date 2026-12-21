import { wantedServers, type ProviderFleet } from '../../compose/provider-fleets.js';
import type { ProviderServer } from '../../config/provider-state.js';
import { isPending, serverIndex, serverName, type HetznerServer } from '../hetzner/client.js';

export interface ScalePlan {
  fleet: string;
  /** How many servers Hetzner has to provide: what the apps ask for, minus the fixed members. */
  wantedHetzner: number;
  keep: HetznerServer[];
  /** Servers in `keep` created earlier and never made ready (setup, deploy or balancer unfinished), by name. */
  finish: HetznerServer[];
  /** Names of the servers to create. */
  create: string[];
  /** The servers to delete, highest index first. */
  remove: HetznerServer[];
  /** Live servers the state file does not know. */
  adopt: HetznerServer[];
  /** State file entries with no live server. */
  stale: ProviderServer[];
}

export interface ScaleInput {
  project: string;
  fleet: ProviderFleet;
  /** The fleet's entries in `.shipnode/servers.json`. */
  recorded: ProviderServer[];
  /** Servers at Hetzner carrying both labels of this project and fleet. */
  live: HetznerServer[];
  /**
   * How many servers the fleet should have in total (fixed members included).
   * Without it the apps' `replicas` and autoscale limits decide, and an autoscaled
   * fleet inside its limits keeps the count it has.
   */
  wantedTotal?: number;
}

function byName(a: { name: string }, b: { name: string }): number {
  if (a.name < b.name) {
    return -1;
  }
  if (a.name > b.name) {
    return 1;
  }
  return 0;
}

/**
 * Hetzner is the source of truth: `live` is the current fleet. The plan closes the
 * gap between it and what the config asks for. Pure: it calls nothing.
 */
export function planScale(input: ScaleInput): ScalePlan {
  const { project, fleet, recorded, live } = input;
  const wantedTotal = input.wantedTotal ?? wantedServers(fleet, fleet.fixedServers.length + live.length);
  const wantedHetzner = Math.max(0, wantedTotal - fleet.fixedServers.length);

  const liveIds = new Set(live.map((server) => server.id));
  const recordedIds = new Set(recorded.map((server) => server.id));
  const adopt = live.filter((server) => !recordedIds.has(server.id));
  const stale = recorded.filter((server) => !liveIds.has(server.id));

  const create: string[] = [];
  let remove: HetznerServer[] = [];

  if (live.length < wantedHetzner) {
    const used = new Set(live.map((server) => server.name));
    for (let index = 1; create.length < wantedHetzner - live.length; index += 1) {
      const name = serverName(project, fleet.name, index);
      if (!used.has(name)) {
        create.push(name);
      }
    }
  } else if (live.length > wantedHetzner) {
    // Highest index first; a name without an index goes last.
    const order = [...live].sort((a, b) => {
      const indexA = serverIndex(a.name, project, fleet.name);
      const indexB = serverIndex(b.name, project, fleet.name);
      if (indexA !== undefined && indexB !== undefined) {
        return indexA === indexB ? byName(a, b) : indexB - indexA;
      }
      if (indexA !== undefined) {
        return -1;
      }
      if (indexB !== undefined) {
        return 1;
      }
      return byName(a, b);
    });
    remove = order.slice(0, live.length - wantedHetzner);
  }

  const removeIds = new Set(remove.map((server) => server.id));
  const keep = live.filter((server) => !removeIds.has(server.id));
  return {
    fleet: fleet.name,
    wantedHetzner,
    keep,
    finish: keep.filter(isPending).sort(byName),
    create,
    remove,
    adopt,
    stale,
  };
}
