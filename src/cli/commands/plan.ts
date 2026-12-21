import { isComposition, runCompose } from '../../compose/compile.js';
import { readProviderState } from '../../config/provider-state.js';
import { describeCompositionIssues, type CompositionIssue } from '../../compose/errors.js';
import { configErrorIssues, inspectComposition } from '../../compose/inspect.js';
import { importConfigModule, loadConfig } from '../../config/loader.js';
import { buildDeployPlan, resolveBuildCommands, type DeployPlan } from '../../domain/plan.js';
import { configForAppResult } from '../../domain/servers.js';
import {
  AmbiguousServerTargetError,
  MissingServerTargetError,
  UnknownAppError,
  UnknownServerTargetError,
  type AppTargetError,
  type ServerTargetError,
} from '../../shared/result-errors.js';
import type { ShipnodeConfig } from '../../shared/types.js';
import { ui } from '../ui.js';
import { printDryRunPlan } from './deploy.js';

type PlanResult =
  | { ok: true; plan: DeployPlan }
  | { ok: false; issues: CompositionIssue[] };

function targetIssue(error: AppTargetError | ServerTargetError, appName?: string): CompositionIssue {
  if (error instanceof UnknownAppError) {
    return { resource: `app:${appName ?? 'unknown'}`, message: error.message, hint: '' };
  }
  if (error instanceof UnknownServerTargetError) {
    return { resource: `server:${error.target}`, message: error.message, hint: '' };
  }
  if (error instanceof AmbiguousServerTargetError) {
    return { resource: 'server', message: error.message, hint: 'pick one with --on <server>' };
  }
  if (error instanceof MissingServerTargetError) {
    return { resource: 'config', message: error.message, hint: '' };
  }
  throw new Error('Unhandled target error');
}

async function loadPlan(
  cwd: string,
  options: { app?: string; skipBuild?: boolean; config?: string },
): Promise<PlanResult> {
  let config: ShipnodeConfig;
  try {
    const raw = await importConfigModule(cwd, options.config);
    if (isComposition(raw)) {
      // A fleet with a provider takes its servers from .shipnode/servers.json.
      const providerServers = (await readProviderState(cwd)).fleets;
      const view = inspectComposition(raw, { providerServers });
      if (!view.ok) {
        return { ok: false, issues: [...view.issues] };
      }
      config = runCompose(raw, { providerServers });
    } else {
      config = await loadConfig(cwd, options.config);
    }
  } catch (error) {
    return { ok: false, issues: configErrorIssues(error) };
  }

  let targetConfig = config;
  if (options.app !== undefined) {
    const selected = configForAppResult(config, options.app);
    if (selected.isErr()) {
      return { ok: false, issues: [targetIssue(selected.error, options.app)] };
    }
    targetConfig = selected.value;
  }

  const buildCommands = await resolveBuildCommands(targetConfig, cwd, config);
  const planResult = buildDeployPlan(targetConfig, {
    skipBuild: options.skipBuild ?? false,
    workspace: config,
    buildCommands,
  });
  if (planResult.isErr()) {
    return { ok: false, issues: [targetIssue(planResult.error)] };
  }
  return { ok: true, plan: planResult.value };
}

function printHumanIssues(issues: CompositionIssue[]): void {
  if (issues.length === 1) {
    const [issue] = issues;
    if (issue !== undefined) {
      ui.error(issue.hint.trim() === '' ? issue.message : describeCompositionIssues([issue]));
    }
    return;
  }
  ui.error(describeCompositionIssues(issues));
}

export async function cmdPlan(
  cwd: string,
  options: { json?: boolean; app?: string; skipBuild?: boolean; config?: string },
): Promise<void> {
  const result = await loadPlan(cwd, options);

  if (options.json) {
    if (result.ok) {
      process.stdout.write(`${JSON.stringify({ ok: true, plan: result.plan }, null, 2)}\n`);
    } else {
      process.stdout.write(`${JSON.stringify({ ok: false, issues: result.issues }, null, 2)}\n`);
      process.exitCode = 1;
    }
    return;
  }

  if (!result.ok) {
    printHumanIssues(result.issues);
    process.exitCode = 1;
    return;
  }

  printDryRunPlan(result.plan);
}
