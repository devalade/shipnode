import { Context, Effect } from 'effect';

/** Waiting, so tests do not have to. */
export class Sleep extends Context.Service<Sleep, {
  readonly sleep: (ms: number) => Effect.Effect<void>;
}>()('shipnode/provider/Sleep') {}

export function sleepFrom(sleep: (ms: number) => Promise<void>): Sleep['Service'] {
  return { sleep: (ms) => Effect.promise(() => sleep(ms)) };
}

export function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
