import { Effect } from 'effect';
import { resolveNodeVersion } from '../../shared/constants.js';
import type { ShipnodeConfig } from '../../shared/types.js';
import { MISE, shellQuote } from '../observe/script.js';
import { ENGINE_CONTAINER } from '../runtime/orange/engine.js';
import {
  isSafeRemotePath,
  isSafeResourceName,
  type PruneAccessoryItem,
  type PruneAppItem,
  type PruneBalancerItem,
  type PruneKind,
  type PrunePlan,
} from './plan.js';
import { Remote } from './services.js';
import { reloadCaddyCommand } from '../../services/caddy.service.js';

export type ApplyKind = PruneKind | 'caddy';

export type ApplyResult =
  | { readonly kind: ApplyKind; readonly name: string; readonly status: 'removed' }
  | { readonly kind: ApplyKind; readonly name: string; readonly status: 'failed'; readonly message: string };

interface StepOutcome {
  readonly detail: string | undefined;
  readonly output: string;
}

const REMOVED = 'REMOVED';

/**
 * Remove a Caddy site file and say whether there was one. Caddy is reloaded
 * only when a site really went away: a server whose apps have no domain may
 * have no Caddy at all, and a reload there would fail a prune that succeeded.
 */
export function removeSiteCommand(path: string): string {
  const quoted = shellQuote(path);
  return `if sudo test -e ${quoted}; then sudo rm -f ${quoted} && echo ${REMOVED}; fi`;
}

function runCollected(remote: Remote['Service'], step: string, command: string): Effect.Effect<StepOutcome, never> {
  return remote.run(step, command).pipe(
    Effect.map((output) => ({ detail: undefined, output })),
    Effect.catch((error) => Effect.succeed({ detail: error.detail, output: '' })),
  );
}

interface AppOutcome {
  readonly result: ApplyResult;
  readonly caddyRemoved: boolean;
}

function applyApp(config: ShipnodeConfig, item: PruneAppItem): Effect.Effect<AppOutcome, never, Remote> {
  return Effect.gen(function* () {
    const remote = yield* Remote;
    if (!isSafeResourceName(item.name)) {
      return {
        result: { kind: 'app', name: item.name, status: 'failed', message: 'refusing to remove unsafe app name' },
        caddyRemoved: false,
      };
    }
    if (!isSafeRemotePath(config.remotePath)) {
      return {
        result: { kind: 'app', name: item.name, status: 'failed', message: 'refusing to remove unsafe app path' },
        caddyRemoved: false,
      };
    }

    const failures: string[] = [];
    const nodeVersion = resolveNodeVersion(config.nodeVersion);
    const pm2 = (args: string): string =>
      `${MISE}; mise exec "node@${nodeVersion}" -- pm2 ${args}`;

    let deletedAny = false;
    for (const processName of item.processes) {
      const outcome = yield* runCollected(
        remote,
        `pm2 delete ${processName}`,
        pm2(`delete ${shellQuote(processName)}`),
      );
      if (outcome.detail === undefined) {
        deletedAny = true;
      } else {
        failures.push(`pm2 delete ${processName}: ${outcome.detail}`);
      }
    }
    if (deletedAny) {
      const outcome = yield* runCollected(remote, 'pm2 save', pm2('save'));
      if (outcome.detail !== undefined) failures.push(`pm2 save: ${outcome.detail}`);
    }

    const caddyPath = `/etc/caddy/conf.d/${item.name}.caddy`;
    const caddyOutcome = yield* runCollected(
      remote,
      `remove Caddy site ${item.name}`,
      removeSiteCommand(caddyPath),
    );
    const caddyRemoved = caddyOutcome.output.includes(REMOVED);
    if (caddyOutcome.detail !== undefined) {
      failures.push(`remove ${caddyPath}: ${caddyOutcome.detail}`);
    }

    // Re-check immediately before building the destructive command.
    if (!isSafeRemotePath(config.remotePath) || !isSafeResourceName(item.name)) {
      failures.push('refusing to remove unsafe app path');
    } else {
      const appPath = `${config.remotePath}/${item.name}`;
      const outcome = yield* runCollected(
        remote,
        `remove app folder ${item.name}`,
        `sudo rm -rf ${shellQuote(appPath)}`,
      );
      if (outcome.detail !== undefined) failures.push(`remove ${appPath}: ${outcome.detail}`);
    }

    return {
      result: failures.length === 0
        ? { kind: 'app', name: item.name, status: 'removed' }
        : { kind: 'app', name: item.name, status: 'failed', message: failures.join('; ') },
      caddyRemoved,
    };
  });
}

function applyBalancer(item: PruneBalancerItem): Effect.Effect<{ result: ApplyResult; caddyRemoved: boolean }, never, Remote> {
  return Effect.gen(function* () {
    const remote = yield* Remote;
    if (!isSafeResourceName(item.appName) ||
      item.fileName !== `${item.appName}-balancer.caddy`) {
      return {
        result: { kind: 'balancer', name: item.name, status: 'failed', message: 'refusing to remove unsafe balancer path' },
        caddyRemoved: false,
      };
    }
    const caddyPath = `/etc/caddy/conf.d/${item.fileName}`;
    const outcome = yield* runCollected(
      remote,
      `remove balancer site ${item.fileName}`,
      removeSiteCommand(caddyPath),
    );
    return {
      result: outcome.detail === undefined
        ? { kind: 'balancer', name: item.name, status: 'removed' }
        : { kind: 'balancer', name: item.name, status: 'failed', message: `remove ${caddyPath}: ${outcome.detail}` },
      caddyRemoved: outcome.output.includes(REMOVED),
    };
  });
}

function applyAccessory(item: PruneAccessoryItem): Effect.Effect<ApplyResult, never, Remote> {
  return Effect.gen(function* () {
    const remote = yield* Remote;
    if (!isSafeResourceName(item.name)) {
      return { kind: 'accessory', name: item.name, status: 'failed', message: 'refusing to remove unsafe accessory name' };
    }
    const containerName = `shipnode-${item.name}`;
    if (containerName === ENGINE_CONTAINER) {
      return { kind: 'accessory', name: item.name, status: 'failed', message: 'refusing to remove the OpenOrange engine container' };
    }
    const outcome = yield* runCollected(
      remote,
      `remove accessory ${item.name}`,
      `sudo docker rm -f ${shellQuote(containerName)}`,
    );
    return outcome.detail === undefined
      ? { kind: 'accessory', name: item.name, status: 'removed' }
      : { kind: 'accessory', name: item.name, status: 'failed', message: `remove ${containerName}: ${outcome.detail}` };
  });
}

/**
 * Remove only what the plan says to remove, in order: apps, balancer sites,
 * accessories, then one Caddy validate and reload when a site was removed.
 */
export function applyPrune(input: {
  readonly config: ShipnodeConfig;
  readonly plan: PrunePlan;
}): Effect.Effect<ApplyResult[], never, Remote> {
  const { config, plan } = input;
  return Effect.gen(function* () {
    const remote = yield* Remote;
    const results: ApplyResult[] = [];
    let caddyRemoved = false;

    for (const item of plan.remove) {
      if (item.kind !== 'app') continue;
      const outcome = yield* applyApp(config, item);
      results.push(outcome.result);
      if (outcome.caddyRemoved) caddyRemoved = true;
    }
    for (const item of plan.remove) {
      if (item.kind !== 'balancer') continue;
      const outcome = yield* applyBalancer(item);
      results.push(outcome.result);
      if (outcome.caddyRemoved) caddyRemoved = true;
    }
    for (const item of plan.remove) {
      if (item.kind !== 'accessory') continue;
      results.push(yield* applyAccessory(item));
    }

    if (caddyRemoved) {
      const validate = yield* runCollected(
        remote,
        'validate Caddy config',
        `SUDO=""; [ "$EUID" -ne 0 ] && SUDO="sudo"; $SUDO caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`,
      );
      if (validate.detail !== undefined) {
        results.push({ kind: 'caddy', name: 'caddy', status: 'failed', message: `caddy validate: ${validate.detail}` });
      } else {
        const reload = yield* runCollected(
          remote,
          'reload Caddy',
          `SUDO=""; [ "$EUID" -ne 0 ] && SUDO="sudo"; ${reloadCaddyCommand()}`,
        );
        if (reload.detail !== undefined) {
          results.push({ kind: 'caddy', name: 'caddy', status: 'failed', message: `systemctl reload caddy: ${reload.detail}` });
        }
      }
    }

    return results;
  });
}
