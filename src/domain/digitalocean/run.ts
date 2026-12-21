import { Cause, Effect, Exit } from 'effect';
import { realSleep, Sleep, sleepFrom } from '../provider/sleep.js';
import {
  describeDigitalOceanError,
  DigitalOceanApiError,
  type DigitalOceanError,
  DigitalOceanNotFound,
  DigitalOceanTimeout,
  DigitalOceanTokenMissing,
  DigitalOceanUnexpectedResponse,
} from './errors.js';
import { DigitalOceanHttp, digitalOceanHttpFrom } from './services.js';

function isDigitalOceanError(value: unknown): value is DigitalOceanError {
  return value instanceof DigitalOceanTokenMissing
    || value instanceof DigitalOceanApiError
    || value instanceof DigitalOceanUnexpectedResponse
    || value instanceof DigitalOceanTimeout
    || value instanceof DigitalOceanNotFound;
}

export interface DigitalOceanDeps {
  token: string;
  endpoint?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The seam between Effect and the Promise-based CLI. Typed failures become
 * ordinary Errors with one clear line; defects keep propagating.
 */
export async function runDigitalOcean<A>(
  program: Effect.Effect<A, DigitalOceanError, DigitalOceanHttp | Sleep>,
  deps: DigitalOceanDeps,
): Promise<A> {
  const http = digitalOceanHttpFrom({
    token: deps.token,
    ...(deps.endpoint === undefined ? {} : { endpoint: deps.endpoint }),
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
  });
  const exit = await Effect.runPromiseExit(
    program.pipe(
      Effect.provideService(DigitalOceanHttp, http),
      Effect.provideService(Sleep, sleepFrom(deps.sleep ?? realSleep)),
    ),
  );
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  const error = Cause.squash(exit.cause);
  if (isDigitalOceanError(error)) {
    throw new Error(describeDigitalOceanError(error));
  }
  throw error;
}
