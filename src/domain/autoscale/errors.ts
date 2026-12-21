import { Data } from 'effect';

/** One pass of `shipnode autoscale` could not decide. Nothing was created or deleted by this step. */
export class AutoscaleFailed extends Data.TaggedError('AutoscaleFailed')<{
  readonly fleet: string;
  readonly message: string;
}> {}

/** One readable line per failure, for the CLI boundary. */
export function describeAutoscaleError(error: AutoscaleFailed): string {
  return `autoscale ${error.fleet}: ${error.message}`;
}
