import type { ServerProvider } from '../domain/provider/contract.js';
import type { Composition } from './compile.js';
import { analyzeGraph } from './graph.js';
import {
  isResource,
  type AppResource,
  type AutoscaleOptions,
  type FleetResource,
} from './resources.js';

/** What `shipnode scale` needs to know about a provider fleet before the config can compile. */
export interface ProviderFleet {
  name: string;
  provider: ServerProvider;
  fixedServers: string[];
  minReplicas: number | undefined;
  balancer: boolean;
  /** The server named by `.balancer(server(...))`; absent for `.balancer()`, which means the first member. */
  balancerServer?: string;
  apps: { name: string; replicas: number | undefined; autoscale: AutoscaleOptions | undefined; watt?: true }[];
}

/**
 * The passes a server has to be dead before it is replaced: the highest over the
 * autoscaled apps, and only when every one of them sets it.
 */
export function replaceAfterOf(fleet: ProviderFleet): number | undefined {
  let highest: number | undefined;
  for (const app of fleet.apps) {
    if (app.autoscale === undefined) {
      continue;
    }
    if (app.autoscale.replaceAfter === undefined) {
      return undefined;
    }
    highest = Math.max(highest ?? 0, app.autoscale.replaceAfter);
  }
  return highest;
}

/**
 * How many servers the fleet needs, in total, given how many it has now
 * (`currentTotal` = fixed members + live provider servers): the highest over its
 * apps of `replicas`, or for an autoscaled app the current count held inside
 * [min, max]. 0 when no app says.
 */
export function wantedServers(fleet: ProviderFleet, currentTotal: number): number {
  let wanted = 0;
  for (const app of fleet.apps) {
    if (app.replicas !== undefined && app.replicas > wanted) {
      wanted = app.replicas;
    }
    if (app.autoscale !== undefined) {
      const held = Math.min(Math.max(currentTotal, app.autoscale.min), app.autoscale.max);
      if (held > wanted) {
        wanted = held;
      }
    }
  }
  return wanted;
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

/** Every fleet of the composition that has `.provider()`, sorted by name. Never throws. */
export function listProviderFleets(value: Composition): ProviderFleet[] {
  const { graph } = analyzeGraph(value.resources);
  const fleets: FleetResource[] = [];
  const apps: AppResource[] = [];
  for (const resource of graph.resources) {
    if (resource.kind === 'fleet') {
      fleets.push(resource);
    } else if (resource.kind === 'app') {
      apps.push(resource);
    }
  }
  const result: ProviderFleet[] = [];
  for (const fleet of fleets) {
    const provider = fleet.definition.provider;
    if (provider === undefined) {
      continue;
    }
    const onFleet: ProviderFleet['apps'] = [];
    for (const app of apps) {
      const target = app.definition.on;
      if (isResource(target) && target.kind === 'fleet' && target.id === fleet.id) {
        onFleet.push({
          name: app.name,
          replicas: app.definition.replicas,
          autoscale: app.definition.autoscale === undefined ? undefined : { ...app.definition.autoscale },
          ...(app.definition.runtime === 'watt' ? { watt: true as const } : {}),
        });
      }
    }
    onFleet.sort(byName);
    result.push({
      name: fleet.name,
      provider,
      fixedServers: fleet.definition.servers.map((server) => server.name),
      minReplicas: fleet.definition.minReplicas,
      balancer: fleet.definition.balancer !== undefined,
      ...(typeof fleet.definition.balancer === 'object' ? { balancerServer: fleet.definition.balancer.name } : {}),
      apps: onFleet,
    });
  }
  return result.sort(byName);
}
