import { Context, type Effect } from 'effect';

export interface ServerMeasure {
  /** The 5-minute load per core, in percent. */
  load: number;
  /** Event loop use in percent per Watt app asked for; undefined when it could not be read. */
  eventLoop: Record<string, number | undefined>;
}

/** What one autoscale pass needs from the outside, so a test can fake all of it. */
export class AutoscaleOps extends Context.Service<AutoscaleOps, {
  /**
   * The load of a server and the event loop use of the Watt apps on it.
   * Undefined when the server cannot be reached or its load does not parse.
   * Never fails.
   */
  readonly measure: (server: string, wattApps: readonly string[]) => Effect.Effect<ServerMeasure | undefined, never>;
  /**
   * False only when TCP connects to port 22 and to port 80 of the server both
   * fail. True when it cannot be told. Never fails.
   */
  readonly reachable: (server: string) => Effect.Effect<boolean, never>;
  readonly now: () => Effect.Effect<Date, never>;
  readonly log: (line: string) => Effect.Effect<void, never>;
}>()('shipnode/autoscale/AutoscaleOps') {}
