import { Context, Effect } from 'effect';
import type { ExecResult } from '../../shared/types.js';
import type { RemoteExecutor } from '../remote/executor.js';
import { RemoteCommandFailed } from './errors.js';

/** The server, as seen by prune. */
export class Remote extends Context.Service<Remote, {
  readonly host: string;
  /** Run a command and return its result, whatever the exit code. */
  readonly exec: (command: string) => Effect.Effect<ExecResult, never>;
  /** Run a command; fail with `RemoteCommandFailed` on a non-zero exit. */
  readonly run: (step: string, command: string) => Effect.Effect<string, RemoteCommandFailed>;
}>()('shipnode/prune/Remote') {}

export function remoteFrom(executor: RemoteExecutor, host: string): Remote['Service'] {
  return {
    host,
    exec: (command) => Effect.promise(() => executor.exec(command)),
    run: (step, command) =>
      Effect.promise(() => executor.exec(command)).pipe(
        Effect.flatMap((result) =>
          result.exitCode === 0
            ? Effect.succeed(result.stdout)
            : Effect.fail(new RemoteCommandFailed({
                step,
                detail: (result.stderr || result.stdout).trim() || `exit code ${result.exitCode}`,
              })),
        ),
      ),
  };
}
