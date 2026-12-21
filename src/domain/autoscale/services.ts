import { Context, type Effect } from 'effect';

/** What one autoscale pass needs from the outside, so a test can fake all of it. */
export class AutoscaleOps extends Context.Service<AutoscaleOps, {
  /**
   * The 5-minute load per core of a server, in percent. Undefined when the
   * server cannot be reached or its answer does not parse. Never fails.
   */
  readonly measure: (server: string) => Effect.Effect<number | undefined, never>;
  readonly now: () => Effect.Effect<Date, never>;
  readonly log: (line: string) => Effect.Effect<void, never>;
}>()('shipnode/autoscale/AutoscaleOps') {}
