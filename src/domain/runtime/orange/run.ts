import { Cause, Effect, Exit } from 'effect';
import { DeployError } from '../../../shared/errors.js';
import { describeOrangeError, type OrangeError } from './errors.js';
import { Local, Remote } from './services.js';

const ORANGE_TAGS = new Set([
  'LocalCommandFailed', 'RemoteCommandFailed', 'OrangeNotInstalled',
  'UnsupportedBinding', 'DockerMissing', 'EngineUnhealthy',
]);

function isOrangeError(value: unknown): value is OrangeError {
  return typeof value === 'object' && value !== null && ORANGE_TAGS.has((value as { _tag?: string })._tag ?? '');
}

/**
 * The seam between Effect and the Promise-based orchestrator. Typed failures
 * become a `DeployError` for the deploy `stage` they happened in; defects keep
 * propagating as they are.
 */
export async function runOrange<A>(
  program: Effect.Effect<A, OrangeError, Remote | Local>,
  services: { remote: Remote['Service']; local: Local['Service'] },
  stage: string,
): Promise<A> {
  const exit = await Effect.runPromiseExit(
    program.pipe(
      Effect.provideService(Remote, services.remote),
      Effect.provideService(Local, services.local),
    ),
  );
  if (Exit.isSuccess(exit)) return exit.value;
  const error = Cause.squash(exit.cause);
  if (isOrangeError(error)) throw new DeployError(describeOrangeError(error), stage);
  throw error;
}
