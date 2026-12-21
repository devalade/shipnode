import { Cause, Effect, Exit } from 'effect';
import {
  describeHetznerError,
  HetznerApiError,
  type HetznerError,
  HetznerNotFound,
  HetznerTimeout,
  HetznerTokenMissing,
  HetznerUnexpectedResponse,
} from './errors.js';
import { HetznerHttp, hetznerHttpFrom, realSleep, Sleep, sleepFrom } from './services.js';

function isHetznerError(value: unknown): value is HetznerError {
  return value instanceof HetznerTokenMissing
    || value instanceof HetznerApiError
    || value instanceof HetznerUnexpectedResponse
    || value instanceof HetznerTimeout
    || value instanceof HetznerNotFound;
}

export interface HetznerDeps {
  token: string;
  endpoint?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The seam between Effect and the Promise-based CLI. Typed failures become
 * ordinary Errors with one clear line; defects keep propagating.
 */
export async function runHetzner<A>(
  program: Effect.Effect<A, HetznerError, HetznerHttp | Sleep>,
  deps: HetznerDeps,
): Promise<A> {
  const http = hetznerHttpFrom({
    token: deps.token,
    ...(deps.endpoint === undefined ? {} : { endpoint: deps.endpoint }),
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
  });
  const exit = await Effect.runPromiseExit(
    program.pipe(
      Effect.provideService(HetznerHttp, http),
      Effect.provideService(Sleep, sleepFrom(deps.sleep ?? realSleep)),
    ),
  );
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  const error = Cause.squash(exit.cause);
  if (isHetznerError(error)) {
    throw new Error(describeHetznerError(error));
  }
  throw error;
}
