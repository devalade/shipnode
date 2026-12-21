import { Effect } from 'effect';
import type { ProviderFleet } from '../../compose/provider-fleets.js';
import type { ProvidedServer } from '../provider/contract.js';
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
  /** Servers created earlier and not ready yet: counted, never measured, never silent. */
  pending: string[];
  reason: string;
  /** One per autoscaled Watt app: its mean event loop use in percent, and its target. */
  eventLoop: { app: string; percent: number | undefined; target: number }[];
}

export interface AutoscalePassInput {
  fleet: ProviderFleet;
  /** Every server name of the fleet: fixed members first, then the provider's. */
  servers: string[];
  /** The fleet's live servers at the provider. */
  live: ProvidedServer[];
  /** Names of the servers still pending (not set up, deployed and in the balancer yet). */
  pending: string[];
}

function newest(live: readonly ProvidedServer[]): string | undefined {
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
  const { fleet, servers, live, pending } = input;
  return Effect.gen(function* () {
    const ops = yield* AutoscaleOps;
    const apps = fleet.apps.flatMap((app) =>
      app.autoscale === undefined ? [] : [{ name: app.name, watt: app.watt === true, ...app.autoscale }],
    );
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
        pending,
        reason: 'below min',
        eventLoop: [],
      };
    }

    // A pending server has no app to measure yet; it still counts towards `current`.
    const measurable = servers.filter((server) => !pending.includes(server));
    if (measurable.length === 0) {
      return yield* Effect.fail(new AutoscaleFailed({
        fleet: fleet.name,
        message: 'no ready replica to measure, nothing changed',
      }));
    }

    const wattApps = apps.filter((app) => app.watt).map((app) => app.name);
    const samples = yield* Effect.forEach(
      measurable,
      (server) => ops.measure(server, wattApps).pipe(Effect.map((measure) => ({ server, measure }))),
      { concurrency: 5 },
    );
    const average = averageLoad(samples.map(({ server, measure }) => ({ server, percent: measure?.load })));
    if (average === undefined) {
      return yield* Effect.fail(new AutoscaleFailed({
        fleet: fleet.name,
        message: 'no replica answered, nothing changed',
      }));
    }

    const now = yield* ops.now();
    const newestCreatedAt = newest(live);
    let best: { wanted: number; reason: string } | undefined;
    const eventLoop: AutoscaleDecision['eventLoop'] = [];
    for (const app of apps) {
      let percent: number | undefined = average.percent;
      let unread = 0;
      if (app.watt) {
        const values = samples.flatMap(({ measure }) => {
          const value = measure?.eventLoop[app.name];
          return value === undefined ? [] : [value];
        });
        percent = values.length === 0 ? undefined : values.reduce((sum, value) => sum + value, 0) / values.length;
        unread = average.answered.length - values.length;
        eventLoop.push({ app: app.name, percent, target: app.load });
      }
      let decision: { wanted: number; reason: string };
      if (percent === undefined) {
        decision = {
          wanted: Math.min(Math.max(current, app.min), app.max),
          reason: `${app.name}: event loop use could not be read`,
        };
      } else {
        decision = decide({
          current,
          min: app.min,
          max: app.max,
          target: app.load,
          measured: percent,
          newestCreatedAt,
          now,
        });
        if (unread > 0 && decision.wanted < current) {
          decision = {
            wanted: current,
            reason: `not scaling down: ${app.name}'s event loop use could not be read on ${unread} server(s)`,
          };
        }
      }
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
      pending,
      reason: best.reason,
      eventLoop,
    };
  });
}
