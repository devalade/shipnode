import { Effect } from 'effect';
import type { ProviderFleet } from '../../compose/provider-fleets.js';
import type { HetznerServer } from '../hetzner/client.js';
import { decide } from './decide.js';
import { AutoscaleFailed } from './errors.js';
import { averageLoad } from './measure.js';
import { AutoscaleOps } from './services.js';

export interface AutoscaleDecision {
  fleet: string;
  /** Servers the fleet has now, fixed members included. */
  current: number;
  /** Servers it should have after this pass, fixed members included. */
  wanted: number;
  /** The mean load per core in percent; undefined when nothing was measured. */
  measured: number | undefined;
  answered: string[];
  silent: string[];
  reason: string;
}

export interface AutoscalePassInput {
  fleet: ProviderFleet;
  /** Every server name of the fleet: fixed members first, then the Hetzner ones. */
  servers: string[];
  /** The fleet's live Hetzner servers. */
  live: HetznerServer[];
}

function newest(live: readonly HetznerServer[]): string | undefined {
  let latest: string | undefined;
  let latestTime = Number.NEGATIVE_INFINITY;
  for (const server of live) {
    if (server.created === undefined) {
      continue;
    }
    const time = Date.parse(server.created);
    if (!Number.isNaN(time) && time > latestTime) {
      latestTime = time;
      latest = server.created;
    }
  }
  return latest;
}

/**
 * One look at a fleet: measure the replicas, decide the server count. It
 * changes nothing. A fleet below its minimum is not measured (a new or empty
 * fleet has nothing to measure); a fleet nobody answers for fails the pass.
 */
export function autoscalePass(
  input: AutoscalePassInput,
): Effect.Effect<AutoscaleDecision, AutoscaleFailed, AutoscaleOps> {
  const { fleet, servers, live } = input;
  return Effect.gen(function* () {
    const ops = yield* AutoscaleOps;
    const apps = fleet.apps.flatMap((app) => (app.autoscale === undefined ? [] : [{ name: app.name, ...app.autoscale }]));
    if (apps.length === 0) {
      return yield* Effect.fail(new AutoscaleFailed({
        fleet: fleet.name,
        message: 'no app on this fleet has .autoscale(); nothing changed',
      }));
    }
    const current = servers.length;
    const highestMin = Math.max(...apps.map((app) => app.min));
    if (current < highestMin) {
      return {
        fleet: fleet.name,
        current,
        wanted: highestMin,
        measured: undefined,
        answered: [],
        silent: [],
        reason: 'below min',
      };
    }

    const samples = yield* Effect.forEach(
      servers,
      (server) => ops.measure(server).pipe(Effect.map((percent) => ({ server, percent }))),
      { concurrency: 5 },
    );
    const average = averageLoad(samples);
    if (average === undefined) {
      return yield* Effect.fail(new AutoscaleFailed({
        fleet: fleet.name,
        message: 'no replica answered, nothing changed',
      }));
    }

    const now = yield* ops.now();
    const newestCreatedAt = newest(live);
    let best: { wanted: number; reason: string } | undefined;
    for (const app of apps) {
      const decision = decide({
        current,
        min: app.min,
        max: app.max,
        target: app.load,
        measured: average.percent,
        newestCreatedAt,
        now,
      });
      if (best === undefined || decision.wanted > best.wanted) {
        best = decision;
      }
    }
    if (best === undefined) {
      return yield* Effect.fail(new AutoscaleFailed({ fleet: fleet.name, message: 'nothing to decide; nothing changed' }));
    }
    // A server that does not answer may be down, and then the fleet is already
    // smaller than it looks. Never shrink on a partial picture.
    if (best.wanted < current && average.silent.length > 0) {
      best = {
        wanted: current,
        reason: `not scaling down: ${average.silent.length} server(s) did not answer`,
      };
    }
    return {
      fleet: fleet.name,
      current,
      wanted: best.wanted,
      measured: average.percent,
      answered: average.answered,
      silent: average.silent,
      reason: best.reason,
    };
  });
}
