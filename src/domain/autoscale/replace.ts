import { Effect } from 'effect';
import type { ProviderFleet } from '../../compose/provider-fleets.js';
import { stateFromServers } from '../../config/provider-state.js';
import type { ProvidedServer } from '../provider/contract.js';
import { serverName } from '../provider/naming.js';
import type { ScalePlan } from '../scale/plan.js';
import { AutoscaleOps } from './services.js';

/** A provider server that did not answer the load measurement. */
export interface SilentServer {
  server: ProvidedServer;
  /** False when the machine is up and only SSH fails. */
  dead: boolean;
  /** The dead-pass count, this pass included when it was counted. */
  passes: number;
}

export function checkSilent(input: {
  live: ProvidedServer[];
  silent: readonly string[];
  replaceAfter: number;
  /** False in a preview: the stored count is reported as it is. */
  count: boolean;
}): Effect.Effect<SilentServer[], never, AutoscaleOps> {
  const { live, silent, replaceAfter, count } = input;
  return Effect.gen(function* () {
    const ops = yield* AutoscaleOps;
    return yield* Effect.forEach(
      live.filter((server) => !server.pending && silent.includes(server.name)),
      (server) =>
        ops.reachable(server.name).pipe(
          Effect.map((up) => {
            const stored = server.silentPasses ?? 0;
            const passes = !up && count ? Math.min(stored + 1, replaceAfter) : stored;
            return { server, dead: !up, passes };
          }),
        ),
      { concurrency: 5 },
    );
  });
}

/** The server whose address DNS points at, when the fleet has a balancer. */
function balancerHost(fleet: ProviderFleet, live: ProvidedServer[]): string | undefined {
  if (!fleet.balancer) {
    return undefined;
  }
  const first = stateFromServers(live).map((server) => server.name).sort()[0];
  return fleet.balancerServer ?? fleet.fixedServers[0] ?? first;
}

/**
 * The lowest unused name. With `.balancer()` and no fixed member the balancer is
 * the first name in order, so the new name must sort after it.
 */
function replacementName(project: string, fleet: ProviderFleet, live: ProvidedServer[]): string {
  const host = balancerHost(fleet, live);
  const after = fleet.balancerServer === undefined && fleet.fixedServers.length === 0 ? host : undefined;
  const used = new Set(live.map((server) => server.name));
  let index = 1;
  let name = serverName(project, fleet.name, index);
  while (used.has(name) || (after !== undefined && name < after)) {
    index += 1;
    name = serverName(project, fleet.name, index);
  }
  return name;
}

export interface Replacement {
  old: ProvidedServer;
  plan: ScalePlan;
}

export interface ReplacementChoice {
  /** A dead server that is never replaced because it hosts the balancer. */
  balancer: string | undefined;
  replacement: Replacement | undefined;
}

/** At most one dead server per pass, and only while another server of the fleet answers. Pure. */
export function chooseReplacement(input: {
  project: string;
  fleet: ProviderFleet;
  live: ProvidedServer[];
  silent: readonly SilentServer[];
  answered: readonly string[];
  replaceAfter: number;
  /** Pending servers were finished just before this pass. */
  finished: boolean;
}): ReplacementChoice {
  const { project, fleet, live, silent, answered, replaceAfter, finished } = input;
  const dead = silent.filter((item) => item.dead);
  const due = dead
    .filter((item) => item.passes >= replaceAfter)
    .map((item) => item.server)
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  const host = balancerHost(fleet, live);
  const balancer = due.find((server) => server.name === host)?.name;
  const old = due.find((server) => server.name !== host && !fleet.fixedServers.includes(server.name));
  if (old === undefined || !answered.some((name) => name !== old.name)) {
    return { balancer, replacement: undefined };
  }

  const limits = fleet.apps.flatMap((app) => (app.autoscale === undefined ? [] : [app.autoscale]));
  const min = Math.max(...limits.map((limit) => limit.min));
  const max = Math.max(...limits.map((limit) => limit.max));
  // A replacement an earlier pass started is already there: only the dead one goes.
  const alive = fleet.fixedServers.length + live.length - dead.length;
  const removeOnly = alive >= min && (finished || alive >= max);
  const keep = live.filter((server) => server.id !== old.id);
  return {
    balancer,
    replacement: {
      old,
      plan: {
        fleet: fleet.name,
        wantedProvided: removeOnly ? keep.length : live.length,
        keep,
        finish: keep.filter((server) => server.pending),
        create: removeOnly ? [] : [replacementName(project, fleet, live)],
        remove: [old],
        adopt: [],
        stale: [],
      },
    },
  };
}
