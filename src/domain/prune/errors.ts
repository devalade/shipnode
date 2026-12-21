import { Data } from 'effect';

/** A command on the server exited non-zero. */
export class RemoteCommandFailed extends Data.TaggedError('RemoteCommandFailed')<{
  readonly step: string;
  readonly detail: string;
}> {}

export type PruneError = RemoteCommandFailed;

/** One readable line per failure, for the CLI boundary. */
export function describePruneError(error: PruneError): string {
  return `${error.step} failed on the server:\n${error.detail}`;
}
