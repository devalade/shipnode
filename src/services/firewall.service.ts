import type { RemoteExecutor } from '../domain/remote/executor.js';
import { fleetFirewallRules } from '../domain/networking.js';
import type { FirewallRule } from '../domain/networking.js';
import * as sec from '../infrastructure/provisioning/security.js';
import type { ExecResult, ShipnodeConfig } from '../shared/types.js';

/** One ufw command as it was actually run, with the rule it came from. */
export interface UfwAttempt {
  command: string;
  rule?: FirewallRule;
  result: ExecResult;
}

export interface UfwOutcome {
  /** Rules ufw accepted — the only ones the operator may be told are in place. */
  applied: FirewallRule[];
  failures: { label: string; detail: string }[];
  summary: string;
}

export interface FirewallOutcome extends UfwOutcome {
  /** True when DOCKER-USER rules were needed and every one went in. */
  dockerRestricted: boolean;
  dockerFailures: string[];
}

export function describeRule(rule: FirewallRule): string {
  return `${rule.port}/tcp${rule.from ? ` from ${rule.from}` : ''}`;
}

function detailOf(result: ExecResult): string {
  return (result.stderr || result.stdout).trim() || `exited ${result.exitCode} with no output`;
}

/**
 * Turn what ufw actually did into what the operator is told.
 *
 * `executor.exec` resolves on a non-zero exit, so a rule ufw refuses — an
 * `allow from <value>` whose value is not an IP or CIDR, say — used to be
 * discarded silently while the run still printed `allowed 5432/tcp from
 * <value>`. A port meant to be restricted to its consumers would then be left
 * open and reported as closed. Only exit code 0 counts as applied; re-running
 * harden over an existing rule prints "Skipping adding existing rule" and exits
 * 0, so idempotent re-runs still count as successes.
 */
export function summarizeUfwRun(attempts: UfwAttempt[]): UfwOutcome {
  const applied: FirewallRule[] = [];
  const failures: { label: string; detail: string }[] = [];

  for (const attempt of attempts) {
    if (attempt.result.exitCode === 0) {
      if (attempt.rule) {
        applied.push(attempt.rule);
      }
      continue;
    }
    failures.push({
      label: attempt.rule ? `${describeRule(attempt.rule)} — ${attempt.rule.comment}` : attempt.command,
      detail: detailOf(attempt.result),
    });
  }

  const total = attempts.filter((a) => a.rule).length;
  let summary: string;
  if (failures.length > 0) {
    summary = `UFW: configured with errors (${applied.length}/${total} workspace rule(s) applied, ${failures.length} command(s) failed)`;
  } else if (total === 0) {
    summary = 'UFW: configured (SSH, 80, 443 allowed)';
  } else {
    summary = `UFW: configured (SSH, 80, 443, plus ${total} workspace rule(s))`;
  }

  return { applied, failures, summary };
}

export async function isUfwMissing(executor: RemoteExecutor): Promise<boolean> {
  const result = await executor.exec(sec.ufwCheckInstalledCommand());
  return result.stdout.includes('NOT_INSTALLED');
}

export async function installUfw(executor: RemoteExecutor): Promise<void> {
  const result = await executor.exec(sec.ufwInstallCommand());
  if (result.exitCode !== 0) {
    throw new Error(`could not install ufw: ${detailOf(result)}`);
  }
}

/** Install ufw if needed, then apply the defaults and this server's workspace rules. */
export async function applyFirewall(
  executor: RemoteExecutor,
  workspace: ShipnodeConfig,
  serverName: string,
): Promise<FirewallOutcome> {
  if (await isUfwMissing(executor)) {
    await installUfw(executor);
  }

  // Rules derived from the workspace, not from this server alone: which
  // holes this box needs depends on where the apps that consume it run.
  const extra = fleetFirewallRules(workspace, serverName);
  const plan = sec.ufwConfigurePlan(extra);
  const attempts: UfwAttempt[] = [];
  let defaultFailed = false;
  let enableSkipped = false;
  for (const [index, step] of plan.entries()) {
    // The last step is `enable`. Turning ufw on without its defaults could lock out SSH.
    if (index === plan.length - 1 && defaultFailed) {
      enableSkipped = true;
      break;
    }
    const result = await executor.exec(step.command);
    if (step.rule === undefined && result.exitCode !== 0) {
      defaultFailed = true;
    }
    attempts.push({ command: step.command, rule: step.rule, result });
  }
  const outcome = summarizeUfwRun(attempts);

  // Accessory ports are Docker's, and Docker's own FORWARD rules are
  // consulted before ufw's — so the rules above are accepted, appear in
  // `ufw status`, and restrict nothing. DOCKER-USER is what actually holds.
  const dockerRules = sec.dockerUserRules(extra);
  const dockerFailures: string[] = [];
  for (const command of dockerRules) {
    const result = await executor.exec(command);
    if (result.exitCode !== 0) {
      dockerFailures.push(detailOf(result));
    }
  }

  return {
    ...outcome,
    summary: enableSkipped ? 'UFW: not enabled, because a default rule failed' : outcome.summary,
    dockerRestricted: dockerRules.length > 0 && dockerFailures.length === 0,
    dockerFailures,
  };
}
