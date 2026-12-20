import { Effect } from 'effect';
import { cp, mkdtemp, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OrangeNotInstalled, UnsupportedBinding } from './errors.js';
import { Local } from './services.js';
import { hostForRsync } from '../../validation/ip.js';

/**
 * Bindings OpenOrange does not implement. `IMAGES` and `VECTORIZE` throw at
 * call time and `ARTIFACTS` is not in its binding list, so a deploy that
 * carries them would boot and then fail on the first request that needs one.
 */
const UNSUPPORTED_BINDING_KEYS = ['images', 'vectorize', 'artifacts'] as const;

export function findUnsupportedBindings(wranglerConfig: string): string[] {
  const withoutComments = wranglerConfig
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:"])\/\/.*$/gm, '$1');
  return UNSUPPORTED_BINDING_KEYS.filter((key) => new RegExp(`"${key}"\\s*:`).test(withoutComments));
}

/** Where the runtime, worker and config sit inside a staged release. */
export const ORANGE_WORKER_DIR = 'worker';
export const ORANGE_BIN = 'dist/bin.js';

export interface PackageInput {
  readonly cwd: string;
  readonly config: string;
  /** Shell command for the app build; skipped when undefined. */
  readonly build?: string;
}

/**
 * Build the app, package it with `orange deploy --dry-run`, and lay the result
 * out as a release directory:
 *
 *   <release>/package.json, pnpm-lock.yaml, dist/   the OpenOrange runtime
 *   <release>/worker/                               the Worker and its config
 *
 * The runtime sits at the root so the release installs like any Node app; the
 * Worker has no dependencies of its own at run time (Vite bundled them).
 */
export const packageRelease = (input: PackageInput) =>
  Effect.gen(function* () {
    const local = yield* Local;

    const orange = join(input.cwd, 'node_modules', '.bin', 'orange');
    if (!existsSync(orange)) return yield* Effect.fail(new OrangeNotInstalled({ cwd: input.cwd }));

    const configText = yield* Effect.promise(() => readFile(join(input.cwd, input.config), 'utf8'));
    const unsupported = findUnsupportedBindings(configText);
    if (unsupported.length > 0) return yield* Effect.fail(new UnsupportedBinding({ bindings: unsupported }));

    if (input.build) {
      yield* local.run('sh', ['-c', input.build], { cwd: input.cwd, inherit: true });
    }

    const out = yield* Effect.promise(() => mkdtemp(join(tmpdir(), 'shipnode-orange-')));
    yield* local.run(orange, ['deploy', '--dry-run', '-c', input.config, '--outdir', out], { cwd: input.cwd });

    const release = join(out, 'release');
    yield* Effect.promise(async () => {
      await cp(join(out, 'context', 'orange'), release, { recursive: true });
      await cp(join(out, 'context', 'worker'), join(release, ORANGE_WORKER_DIR), { recursive: true });
    });
    return release;
  });

export interface UploadInput {
  readonly release: string;
  readonly user: string;
  readonly host: string;
  /** The `rsync -e` remote shell, with the server's identity file. */
  readonly remoteShell: string;
  readonly workDir: string;
}

export const uploadRelease = (input: UploadInput) =>
  Effect.gen(function* () {
    const local = yield* Local;
    yield* local.run('rsync', [
      '-az', '--delete',
      '-e', input.remoteShell,
      `${input.release}/`,
      `${input.user}@${hostForRsync(input.host)}:${input.workDir}/`,
    ], { cwd: input.release });
  });
