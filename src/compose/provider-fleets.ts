import type { Composition } from './compile.js';
import { analyzeGraph } from './graph.js';
import { isResource, type AppResource, type FleetResource, type HetznerFleetOptions } from './resources.js';

/** What `shipnode scale` needs to know about a Hetzner fleet before the config can compile. */
export interface ProviderFleet {
  name: string;
  hetzner: HetznerFleetOptions;
  fixedServers: string[];
  minReplicas: number | undefined;
  balancer: boolean;
  apps: { name: string; replicas: number | undefined }[];
  /** The highest `replicas` among its apps; 0 when none says. */
  wantedServers: number;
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

/** Every fleet of the composition that has `.hetzner()`, sorted by name. Never throws. */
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
    const hetzner = fleet.definition.hetzner;
    if (hetzner === undefined) {
      continue;
    }
    const onFleet: { name: string; replicas: number | undefined }[] = [];
    for (const app of apps) {
      const target = app.definition.on;
      if (isResource(target) && target.kind === 'fleet' && target.id === fleet.id) {
        onFleet.push({ name: app.name, replicas: app.definition.replicas });
      }
    }
    onFleet.sort(byName);
    let wantedServers = 0;
    for (const app of onFleet) {
      if (app.replicas !== undefined && app.replicas > wantedServers) {
        wantedServers = app.replicas;
      }
    }
    result.push({
      name: fleet.name,
      hetzner,
      fixedServers: fleet.definition.servers.map((server) => server.name),
      minReplicas: fleet.definition.minReplicas,
      balancer: fleet.definition.balancer !== undefined,
      apps: onFleet,
      wantedServers,
    });
  }
  return result.sort(byName);
}
