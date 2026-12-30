import { loadConfig } from '../../config/loader.js';
import { cliLauncher } from '../dashboard/command-run.js';
import { gitFolder } from '../dashboard/folder.js';
import { openInBrowser, runDashboard } from '../dashboard/index.js';
import { connectFleet, planObserveHosts } from '../observe.js';
import { ui } from '../ui.js';

export async function cmdDashboard(
  cwd: string,
  options: { app?: string; config?: string; interval?: string },
): Promise<void> {
  const fail = (message: string): void => {
    ui.error(message);
    process.exit(1);
  };
  if (!(process.stdin.isTTY && process.stdout.isTTY)) {
    fail('The dashboard needs a terminal. For scripts, use shipnode status --json.');
    return;
  }
  const config = await loadConfig(cwd, options.config, { secrets: 'optional' });
  if (options.app !== undefined && !config.apps.some((app) => app.name === options.app)) {
    fail(`Unknown app '${options.app}'. Known apps: ${config.apps.map((app) => app.name).join(', ')}`);
    return;
  }
  const plan = planObserveHosts(config, { balancers: true });
  if (plan.isErr()) {
    fail(plan.error.message);
    return;
  }
  if (plan.value.length === 0) {
    fail('Nothing to show: no server runs an app or accessory.');
    return;
  }

  const fleet = await connectFleet(config, plan.value, { reconnect: true });
  try {
    await runDashboard({
      fleet,
      interval: Math.max(1, Number.parseInt(options.interval ?? '3', 10) || 3),
      cwd,
      configPath: options.config,
      app: options.app,
      backups: config.backup !== undefined,
      launch: cliLauncher(cwd),
      folder: gitFolder(cwd),
      openUrl: openInBrowser,
    });
  } finally {
    fleet.close();
  }
}
