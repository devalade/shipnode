import { Cause, Effect, Exit } from 'effect';
import type { RemoteExecutor } from '../remote/executor.js';
import { describePruneError, type PruneError, RemoteCommandFailed } from './errors.js';
import { Remote, remoteFrom } from './services.js';

function isPruneError(value: unknown): value is PruneError {
  if (typeof value !== 'object' || value === null || !('_tag' in value)) return false;
  return value._tag === 'RemoteCommandFailed';
}

/**
 * The seam between Effect and the Promise-based CLI. Typed failures become
 * ordinary Errors for the runner; defects keep propagating.
 */
export async function runPrune<A>(
  program: Effect.Effect<A, PruneError, Remote>,
  services: { readonly executor: RemoteExecutor; readonly host: string },
): Promise<A> {
  const exit = await Effect.runPromiseExit(
    program.pipe(
      Effect.provideService(Remote, remoteFrom(services.executor, services.host)),
    ),
  );
  if (Exit.isSuccess(exit)) return exit.value;
  const error = Cause.squash(exit.cause);
  if (error instanceof RemoteCommandFailed || isPruneError(error)) {
    throw new Error(describePruneError(error));
  }
  throw error;
}
