import { Context, type Effect } from 'effect';
import type { ProviderFleet } from '../../compose/provider-fleets.js';
import type { ProviderServer } from '../../config/provider-state.js';
import type { HetznerServer } from '../hetzner/client.js';
import type { ScaleFailed } from './errors.js';

/**
 * Every side effect `applyScale` has, so a test can fake all of them: the
 * Hetzner API, the state file, SSH, and the setup/deploy commands.
 */
export class ScaleOps extends Context.Service<ScaleOps, {
  /** Servers at Hetzner carrying both labels of this project and fleet. */
  readonly listLive: (fleet: ProviderFleet) => Effect.Effect<HetznerServer[], ScaleFailed>;
  /** The id of the fleet's network; undefined when the fleet has none. */
  readonly networkId: (fleet: ProviderFleet) => Effect.Effect<number | undefined, ScaleFailed>;
  /** Create the server and wait until it runs with an address (and a private one on the network). */
  readonly create: (
    name: string,
    fleet: ProviderFleet,
    networkId: number | undefined,
  ) => Effect.Effect<HetznerServer, ScaleFailed>;
  /**
   * Take the pending label off a server that is set up, deployed and in the
   * balancer. It changes labels only; it never deletes anything.
   */
  readonly markReady: (server: HetznerServer) => Effect.Effect<void, ScaleFailed>;
  readonly destroy: (server: HetznerServer) => Effect.Effect<void, ScaleFailed>;
  /** Write the fleet's servers to `.shipnode/servers.json`. */
  readonly saveState: (fleet: string, servers: ProviderServer[]) => Effect.Effect<void, ScaleFailed>;
  /** App name -> server names, from the config on disk now. An app the config cannot place has no key. */
  readonly placements: () => Effect.Effect<Record<string, string[]>>;
  readonly waitForSsh: (server: ProviderServer, fleet: ProviderFleet) => Effect.Effect<void, ScaleFailed>;
  /** `shipnode setup --on <server>`. */
  readonly setup: (server: string) => Effect.Effect<void, ScaleFailed>;
  /** `shipnode deploy --app <app> --on <server>`. */
  readonly deploy: (app: string, server: string) => Effect.Effect<void, ScaleFailed>;
  /** Rewrite the app's balancer from the current config; nothing for an app without one. */
  readonly rebalance: (app: string) => Effect.Effect<void, ScaleFailed>;
  readonly confirm: (message: string) => Effect.Effect<boolean>;
  readonly log: (line: string) => Effect.Effect<void>;
}>()('shipnode/scale/ScaleOps') {}
