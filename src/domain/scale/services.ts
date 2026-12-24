import { Context, type Effect } from 'effect';
import type { ProviderFleet } from '../../compose/provider-fleets.js';
import type { ProviderServer } from '../../config/provider-state.js';
import type { ProvidedServer } from '../provider/contract.js';
import type { ScaleFailed } from './errors.js';

/**
 * Every side effect `applyScale` has, so a test can fake all of them: the
 * provider, the state file, SSH, and the setup/deploy commands.
 */
export class ScaleOps extends Context.Service<ScaleOps, {
  /** The servers the fleet's provider lists as owned by this project and fleet. */
  readonly listLive: (fleet: ProviderFleet) => Effect.Effect<ProvidedServer[], ScaleFailed>;
  /** Create the server and wait until it runs with an address. */
  readonly create: (name: string, fleet: ProviderFleet) => Effect.Effect<ProvidedServer, ScaleFailed>;
  /**
   * Take the pending mark off a server that is set up, deployed and in the
   * balancer. It changes that mark only; it never deletes anything.
   */
  readonly markReady: (server: ProvidedServer, fleet: ProviderFleet) => Effect.Effect<void, ScaleFailed>;
  readonly destroy: (server: ProvidedServer, fleet: ProviderFleet) => Effect.Effect<void, ScaleFailed>;
  /** Take a server about to be deleted out of its balancers' rotation and wait for its requests. Never fails: a dead server has nothing to drain. */
  readonly drain: (server: ProvidedServer, fleet: ProviderFleet) => Effect.Effect<void>;
  /** Whether the fleet's provider can store the dead-pass count. */
  readonly canCountSilence: (fleet: ProviderFleet) => Effect.Effect<boolean, ScaleFailed>;
  /** Store the dead-pass count of a server at the provider; 0 removes it. */
  readonly setSilentPasses: (server: ProvidedServer, passes: number, fleet: ProviderFleet) => Effect.Effect<void, ScaleFailed>;
  /** Write the fleet's servers to `.shipnode/servers.json`. */
  readonly saveState: (fleet: string, servers: ProviderServer[]) => Effect.Effect<void, ScaleFailed>;
  /** App name -> server names, from the config on disk now. An app the config cannot place has no key. */
  readonly placements: () => Effect.Effect<Record<string, string[]>>;
  readonly waitForSsh: (server: ProviderServer, fleet: ProviderFleet) => Effect.Effect<void, ScaleFailed>;
  /** `shipnode setup --on <server>`. */
  readonly setup: (server: string) => Effect.Effect<void, ScaleFailed>;
  /** Turn on the server's firewall with the workspace's rules, then prove SSH login still works. */
  readonly firewall: (server: string) => Effect.Effect<void, ScaleFailed>;
  /** `shipnode deploy --app <app> --on <server>`. */
  readonly deploy: (app: string, server: string) => Effect.Effect<void, ScaleFailed>;
  /** Rewrite the app's balancer from the current config; nothing for an app without one. */
  readonly rebalance: (app: string) => Effect.Effect<void, ScaleFailed>;
  readonly confirm: (message: string) => Effect.Effect<boolean>;
  readonly log: (line: string) => Effect.Effect<void>;
}>()('shipnode/scale/ScaleOps') {}
