import { Effect } from 'effect';
import type { ProviderFleet } from '../../compose/provider-fleets.js';
import { stateFromServers } from '../../config/provider-state.js';
import type { ProvidedServer } from '../provider/contract.js';
import { ScaleFailed } from './errors.js';
import type { ScalePlan } from './plan.js';
import { ScaleOps } from './services.js';

export interface ScaleOptions {
  /** Delete without asking. */
  yes: boolean;
  /** Take servers out of the fleet but leave them at the provider. */
  keepServers: boolean;
  /** Set servers up and deploy to them; false only creates and records. */
  deploy: boolean;
}

export interface ScaleReport {
  created: string[];
  removed: string[];
  /** Servers that left the fleet but still exist at the provider. */
  left: string[];
  deployed: { app: string; server: string }[];
  /** Servers made ready in this run (pending label removed), created ones included. */
  finished: string[];
  /** Apps that no longer run on a server that still exists: `shipnode prune` cleans them. */
  orphaned: { app: string; server: string }[];
}

export interface ApplyScaleInput {
  plan: ScalePlan;
  fleet: ProviderFleet;
  options: ScaleOptions;
}

/**
 * Make the fleet match the plan. The order is the safety of the whole command:
 *
 * - UP: a server is recorded the moment it exists, before it is set up, so a
 *   later failure never loses track of a billable server.
 * - DOWN: a removed server leaves the state file, then the balancer, and only
 *   then is destroyed. A failure before that step deletes nothing.
 * - Only servers in `plan.remove` are ever destroyed. A pending server is never
 *   destroyed because it is pending: it is finished, or left pending.
 * - SETUP comes after every create: it loads the config, which only compiles
 *   once the fleet has the servers its apps ask for.
 * - FIREWALL follows each new or pending server's setup, before anything is
 *   deployed to it. Reshaped older servers are left as they are.
 * - RESHAPE: an app that goes from one server to several is set up and deployed
 *   again on the server it already had, so that server becomes a replica.
 * - READY: a server is created pending. Only after setup, firewall, deploy and
 *   balancer all worked is the pending label taken off. Any failure leaves it pending,
 *   and the next run finishes it first.
 *
 * A failing step fails the whole Effect. Nothing is rolled back.
 */
export function applyScale(input: ApplyScaleInput): Effect.Effect<ScaleReport, ScaleFailed, ScaleOps> {
  const { plan, fleet, options } = input;
  return Effect.gen(function* () {
    const ops = yield* ScaleOps;
    const report: ScaleReport = { created: [], removed: [], left: [], deployed: [], finished: [], orphaned: [] };
    const creating = plan.create.length > 0;
    const removing = plan.remove.length > 0;
    const finishing = plan.finish.length > 0;

    if (!creating && !removing && !finishing && plan.adopt.length === 0 && plan.stale.length === 0) {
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
    const removeIds = new Set(plan.remove.map((server) => server.id));
    for (const server of plan.finish) {
      if (removeIds.has(server.id) || !keptIds.has(server.id)) {
        return yield* Effect.fail(new ScaleFailed({
          step: 'plan',
          server: server.name,
          message: 'the plan finishes a server it does not keep; nothing was changed',
        }));
      }
    }

    const before = yield* ops.placements();

    // Nothing is created or removed: repair the state file from what is live.
    // A pending server must be recorded before it is set up, too.
    if ((!creating && !removing) || (finishing && options.deploy)) {
      yield* ops.saveState(fleet.name, stateFromServers(plan.keep));
    }

    // UP: create every missing server first, recording each the moment it exists.
    // Setup comes after, because it loads the config, and the config only
    // compiles once the fleet has the servers its apps ask for: setting up the
    // first of two new servers failed with "asks for 2 replicas but the fleet has 1".
    const live: ProvidedServer[] = [...plan.keep];
    const createdServers: ProvidedServer[] = [];
    for (const name of plan.create) {
      const server = yield* ops.create(name, fleet);
      live.push(server);
      createdServers.push(server);
      report.created.push(name);
      yield* ops.saveState(fleet.name, stateFromServers(live));
    }

    // SET UP, one server at a time: the ones left pending by earlier runs, then the new ones.
    if (options.deploy) {
      const recorded = stateFromServers(live);
      for (const server of [...plan.finish, ...createdServers]) {
        const entry = recorded.find((candidate) => candidate.id === server.id);
        if (entry === undefined) {
          return yield* Effect.fail(new ScaleFailed({
            step: createdServers.includes(server) ? 'create' : 'finish',
            server: server.name,
            message: 'the provider gave the server no public address, so it cannot be set up',
          }));
        }
        yield* ops.waitForSsh(entry, fleet);
        yield* ops.setup(server.name);
        yield* ops.firewall(server.name);
      }
    }

    // DOWN: out of the state file first, so the config no longer places anything on them.
    // `live` holds the servers created above too: a replacement creates and removes at once.
    if (removing) {
      yield* ops.saveState(fleet.name, stateFromServers(live.filter((server) => !removeIds.has(server.id))));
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

    // RESHAPE: an app that ran on one server and now runs on several changed
    // role there. Alone it served its domain itself; in a fleet it is a replica
    // behind the balancer, which needs Caddy and a replica site. So that one
    // older server is set up and deployed again. "Older" means not created or
    // finished by this run, which holds on a retry too: until the run succeeds
    // the new servers stay pending, so the next run reshapes again.
    const newNames = new Set([...plan.finish, ...createdServers].map((server) => server.name));
    const reshapes: { app: string; server: string }[] = [];
    if (options.deploy && newNames.size > 0) {
      for (const app of fleet.apps) {
        const now = after[app.name] ?? [];
        const older = now.filter((server) => !newNames.has(server));
        const only = older[0];
        if (now.length >= 2 && older.length === 1 && only !== undefined) {
          reshapes.push({ app: app.name, server: only });
          changedApps.add(app.name);
        }
      }
      for (const server of new Set(reshapes.map((reshape) => reshape.server))) {
        yield* ops.setup(server);
      }
    }

    if (options.deploy) {
      for (const gain of gains) {
        yield* ops.deploy(gain.app, gain.server);
        report.deployed.push(gain);
      }
      // Servers finished in this run get every app the config places on them.
      for (const pending of plan.finish) {
        for (const app of fleet.apps) {
          const placed = after[app.name] ?? [];
          const already = gains.some((gain) => gain.app === app.name && gain.server === pending.name);
          if (placed.includes(pending.name) && !already) {
            const item = { app: app.name, server: pending.name };
            yield* ops.deploy(item.app, item.server);
            report.deployed.push(item);
          }
        }
      }
      // Last, so the new replicas are up before the older server changes role.
      for (const reshape of reshapes) {
        if (!gains.some((gain) => gain.app === reshape.app && gain.server === reshape.server)) {
          yield* ops.deploy(reshape.app, reshape.server);
          report.deployed.push(reshape);
        }
      }
    }

    // A server that left the fleet must leave the balancer before it is deleted,
    // whether or not the user asked for deploys. New servers only join a
    // balancer once they are set up and deployed.
    if (removing) {
      for (const server of plan.remove) {
        yield* ops.drain(server, fleet);
      }
    }
    if (options.deploy || removing) {
      for (const app of fleet.apps) {
        if (creating || removing || finishing || changedApps.has(app.name)) {
          yield* ops.rebalance(app.name);
        }
      }
    }

    // READY only after setup, deploy and balancer all worked. With deploy off nothing
    // was set up, so every new server stays pending for the next run.
    if (options.deploy) {
      for (const ready of [...plan.finish, ...createdServers]) {
        yield* ops.markReady(ready, fleet);
        report.finished.push(ready.name);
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
          : yield* ops.confirm(`Delete ${names.length} server(s) at ${fleet.provider.name}: ${names.join(', ')}? This cannot be undone.`);
        if (go) {
          for (const server of plan.remove) {
            yield* ops.destroy(server, fleet);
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
