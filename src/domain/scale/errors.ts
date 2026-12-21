import { Data } from 'effect';

/** One step of `shipnode scale` failed. Nothing is rolled back: what was created stays recorded. */
export class ScaleFailed extends Data.TaggedError('ScaleFailed')<{
  readonly step: string;
  readonly server?: string | undefined;
  readonly message: string;
}> {}

/** One readable line per failure, for the CLI boundary. */
export function describeScaleError(error: ScaleFailed): string {
  const where = error.server === undefined ? '' : ` on ${error.server}`;
  return `scale: ${error.step}${where} failed: ${error.message}`;
}
