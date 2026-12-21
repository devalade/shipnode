import { Effect } from 'effect';
import type { ProviderFleet } from '../../compose/provider-fleets.js';
import { stateFromServers } from '../../config/provider-state.js';
import type { HetznerServer } from '../hetzner/client.js';
import { ScaleFailed } from './errors.js';
import type { ScalePlan } from './plan.js';
import { ScaleOps } from './services.js';

export interface ScaleOptions {
  /** Delete without asking. */
  yes: boolean;
  /** Take servers out of the fleet but leave them at Hetzner. */
  keepServers: boolean;
  /** Set servers up and deploy to them; false only creates and records. */
  deploy: boolean;
}

export interface ScaleReport {
  created: string[];
  removed: string[];
  /** Servers that left the fleet but still exist at Hetzner. */
  left: string[];
  deployed: { app: string; server: string }[];
  /** Apps that no longer run on a server that still exists: `shipnode prune` cleans them. */
  orphaned: { app: string; server: string }[];
}

export interface ApplyScaleInput {
  plan: ScalePlan;
  fleet: ProviderFleet;
  networkId: number | undefined;
  options: ScaleOptions;
}

/**
 * Make the fleet match the plan. The order is the safety of the whole command:
 *
 * - UP: a server is recorded the moment it exists, before it is set up, so a
 *   later failure never loses track of a billable server.
 * - DOWN: a removed server leaves the state file, then the balancer, and only
 *   then is destroyed. A failure before that step deletes nothing.
 * - Only servers in `plan.remove` are ever destroyed.
 *
 * A failing step fails the whole Effect. Nothing is rolled back.
 */
export function applyScale(input: ApplyScaleInput): Effect.Effect<ScaleReport, ScaleFailed, ScaleOps> {
  const { plan, fleet, networkId, options } = input;
  return Effect.gen(function* () {
    const ops = yield* ScaleOps;
    const report: ScaleReport = { created: [], removed: [], left: [], deployed: [], orphaned: [] };
    const creating = plan.create.length > 0;
    const removing = plan.remove.length > 0;

    if (!creating && !removing && plan.adopt.length === 0 && plan.stale.length === 0) {
      return report;
    }

    const keptIds = new Set(plan.keep.map((server) => server.id));
    for (const server of plan.remove) {
      if (keptIds.has(server.id)) {
        return yield* Effect.fail(new ScaleFailed({
          step: 'plan',
          server: server.name,
          message: 'the plan both keeps and removes this server; nothing was changed',
        }));
      }
    }

    const before = yield* ops.placements();

    // Nothing is created or removed: repair the state file from what is live.
    if (!creating && !removing) {
      yield* ops.saveState(fleet.name, stateFromServers(plan.keep, networkId));
    }

    // UP, one server at a time.
    const live: HetznerServer[] = [...plan.keep];
    for (const name of plan.create) {
      const server = yield* ops.create(name, fleet, networkId);
      live.push(server);
      report.created.push(name);
      const recorded = stateFromServers(live, networkId);
      yield* ops.saveState(fleet.name, recorded);
      if (options.deploy) {
        const entry = recorded.find((candidate) => candidate.id === server.id);
        if (entry === undefined) {
          return yield* Effect.fail(new ScaleFailed({
            step: 'create',
            server: name,
            message: 'Hetzner gave the server no public address, so it cannot be set up',
          }));
        }
        yield* ops.waitForSsh(entry, fleet);
        yield* ops.setup(name);
      }
    }

    // DOWN: out of the state file first, so the config no longer places anything on them.
    if (removing) {
      yield* ops.saveState(fleet.name, stateFromServers(plan.keep, networkId));
    }

    // What moved, according to the config the state file now describes.
    const after = yield* ops.placements();
    const removedNames = new Set(plan.remove.map((server) => server.name));
    const changedApps = new Set<string>();
    const gains: { app: string; server: string }[] = [];
    for (const app of fleet.apps) {
      const was = before[app.name] ?? [];
      const now = after[app.name];
      if (now === undefined) {
        yield* ops.log(`Cannot tell where ${app.name} runs now; the config does not compile. Skipped.`);
        continue;
      }
      for (const server of now) {
        if (!was.includes(server)) {
          gains.push({ app: app.name, server });
          changedApps.add(app.name);
        }
      }
      for (const server of was) {
        if (!now.includes(server)) {
          changedApps.add(app.name);
          if (!removedNames.has(server)) {
            report.orphaned.push({ app: app.name, server });
          }
        }
      }
    }

    if (options.deploy) {
      for (const gain of gains) {
        yield* ops.deploy(gain.app, gain.server);
        report.deployed.push(gain);
      }
    }

    // A server that left the fleet must leave the balancer before it is deleted,
    // whether or not the user asked for deploys. New servers only join a
    // balancer once they are set up and deployed.
    if (options.deploy || removing) {
      for (const app of fleet.apps) {
        if (creating || removing || changedApps.has(app.name)) {
          yield* ops.rebalance(app.name);
        }
      }
    }

    // DELETE last: only servers of the plan, only after everything above worked.
    if (removing) {
      const names = plan.remove.map((server) => server.name);
      if (options.keepServers) {
        report.left.push(...names);
      } else {
        const go = options.yes
          ? true
          : yield* ops.confirm(`Delete ${names.length} server(s) at Hetzner: ${names.join(', ')}? This cannot be undone.`);
        if (go) {
          for (const server of plan.remove) {
            yield* ops.destroy(server);
            report.removed.push(server.name);
          }
        } else {
          report.left.push(...names);
        }
      }
    }

    return report;
  });
}
