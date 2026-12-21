import { applyPrune } from '../../domain/prune/apply.js';
import { discoverServer } from '../../domain/prune/discover.js';
import { planPrune, type PruneItem, type PrunePlan, type SkippedItem } from '../../domain/prune/plan.js';
import { runPrune } from '../../domain/prune/run.js';
import { confirm } from '../prompt.js';
import { runRemoteCommandForTargets } from '../runner.js';
import { ui } from '../ui.js';

export interface PruneCommandOptions {
  readonly config?: string;
  readonly on?: string;
  readonly dryRun?: boolean;
  readonly yes?: boolean;
  readonly unmarked?: boolean;
  readonly json?: boolean;
}

interface ServerReport {
  readonly server: string;
  readonly remove: readonly PruneItem[];
  readonly unmarked: readonly PruneItem[];
  readonly skipped: readonly SkippedItem[];
}

function describeItem(item: PruneItem): string {
  switch (item.kind) {
    case 'app': {
      const processes = item.processes.length > 0 ? item.processes.join(', ') : '(none)';
      return `app ${item.name}  folder=${item.path}  processes=${processes}`;
    }
    case 'balancer':
      return `balancer ${item.name}`;
    case 'accessory':
      return `accessory ${item.name}  (${item.containerName}; data stays on the server)`;
  }
}

function printPlan(serverName: string, plan: PrunePlan): void {
  ui.heading(serverName);
  if (plan.remove.length === 0 && plan.unmarked.length === 0 && plan.skipped.length === 0) {
    console.log(`Nothing to prune on ${serverName}`);
    return;
  }
  if (plan.remove.length > 0) {
    ui.heading('Remove');
    for (const item of plan.remove) console.log(`  ${describeItem(item)}`);
  }
  if (plan.unmarked.length > 0) {
    ui.heading('Unmarked (not removed; pass --unmarked)');
    for (const item of plan.unmarked) console.log(`  ${describeItem(item)}`);
  }
  if (plan.skipped.length > 0) {
    ui.heading('Skipped');
    for (const item of plan.skipped) console.log(`  ${item.kind} ${item.name}: ${item.reason}`);
  }
}

export async function cmdPrune(cwd: string, options: PruneCommandOptions): Promise<void> {
  const reports: ServerReport[] = [];
  let failed = false;

  await runRemoteCommandForTargets(
    cwd,
    async ({ config, workspace, executor, serverName }) => {
      const found = await runPrune(discoverServer(workspace), {
        executor,
        host: config.ssh.host,
      });
      const plan = planPrune({
        config: workspace,
        serverName,
        project: workspace.project,
        found,
        includeUnmarked: options.unmarked === true,
      });

      if (options.json === true) {
        reports.push({
          server: serverName,
          remove: plan.remove,
          unmarked: plan.unmarked,
          skipped: plan.skipped,
        });
        return;
      }

      printPlan(serverName, plan);

      if (options.dryRun === true) return;
      if (plan.remove.length === 0) return;

      if (options.yes !== true) {
        if (process.stdin.isTTY !== true) {
          console.log('Nothing removed. Run again with --yes to remove.');
          return;
        }
        const answer = await confirm(`Remove ${plan.remove.length} item(s) on ${serverName}?`);
        if (!answer) {
          console.log('Nothing removed.');
          return;
        }
      }

      const results = await runPrune(applyPrune({ config: workspace, plan }), {
        executor,
        host: config.ssh.host,
      });
      for (const result of results) {
        if (result.status === 'removed') {
          ui.success(`Removed ${result.kind} '${result.name}'`);
        } else {
          failed = true;
          ui.error(`Failed to remove ${result.kind} '${result.name}': ${result.message}`);
        }
      }
    },
    {
      includeEmpty: true,
      serverName: options.on,
      secrets: 'optional',
      configPath: options.config,
    },
  );

  if (options.json === true) {
    process.stdout.write(`${JSON.stringify({ servers: reports }, null, 2)}\n`);
  }
  if (failed) process.exitCode = 1;
}
