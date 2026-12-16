import { Context, Effect } from 'effect';
import { execa } from 'execa';
import type { RemoteExecutor } from '../../remote/executor.js';
import { LocalCommandFailed, RemoteCommandFailed } from './errors.js';

/** The server, as seen by the orange runtime. */
export class Remote extends Context.Service<Remote, {
  readonly host: string;
  /** Run a command; fail with `RemoteCommandFailed` on a non-zero exit. */
  readonly run: (step: string, command: string) => Effect.Effect<string, RemoteCommandFailed>;
  /** Run a command and report whether it exited zero. Never fails. */
  readonly test: (command: string) => Effect.Effect<boolean>;
}>()('shipnode/orange/Remote') {}

/** The developer's machine (or CI): builds and uploads. */
export class Local extends Context.Service<Local, {
  readonly run: (
    file: string,
    args: ReadonlyArray<string>,
    options: { readonly cwd: string; readonly inherit?: boolean },
  ) => Effect.Effect<string, LocalCommandFailed>;
}>()('shipnode/orange/Local') {}

export function remoteFrom(executor: RemoteExecutor, host: string): Remote['Service'] {
  return {
    host,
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
    test: (command) =>
      Effect.promise(() => executor.exec(command)).pipe(Effect.map((result) => result.exitCode === 0)),
  };
}

export const localShell: Local['Service'] = {
  run: (file, args, { cwd, inherit }) =>
    Effect.tryPromise({
      try: async () => {
        const result = await execa(file, [...args], {
          cwd,
          stdio: inherit ? 'inherit' : 'pipe',
          all: !inherit,
        });
        return String(result.stdout ?? '');
      },
      catch: (error) => {
        const e = error as { all?: string; shortMessage?: string; message?: string };
        return new LocalCommandFailed({
          command: [file, ...args].join(' '),
          detail: (e.all || e.shortMessage || e.message || String(error)).trim(),
        });
      },
    }),
};
