import { loadConfig } from '../../config/loader.js';
import { printObserveStatus, takeSnapshot } from '../observe.js';
import { ui } from '../ui.js';
import type { ObserveState } from '../../services/observe/session.js';
import type { ShipnodeConfig } from '../../shared/types.js';

function writeStatusErrorJson(message: string): void {
  const payload = {
    ok: false,
    issues: [{ resource: 'status', message, hint: '' }],
  };
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exitCode = 1;
}

function statusJson(state: ObserveState, config: ShipnodeConfig): string {
  const fleets = state.fleets.map((fleet) => {
    const app = config.apps.find((candidate) => candidate.name === fleet.app);
    if (app === undefined) {
      return fleet;
    }
    const extra: { balancer?: { on: string }; minReplicas?: number } = {};
    if (app.balancer !== undefined) {
      extra.balancer = { on: app.balancer.on };
    }
    if (app.minReplicas !== undefined) {
      extra.minReplicas = app.minReplicas;
    }
    if (Object.keys(extra).length === 0) {
      return fleet;
    }
    return { ...fleet, ...extra };
  });
  return `${JSON.stringify(
    {
      servers: state.servers,
      fleets,
      events: state.events,
      lastUpdate: state.lastUpdate,
    },
    null,
    2,
  )}\n`;
}

function printBalancers(state: ObserveState, config: ShipnodeConfig): void {
  for (const fleet of state.fleets) {
    const app = config.apps.find((candidate) => candidate.name === fleet.app);
    if (app?.balancer === undefined || app.domain === undefined) {
      continue;
    }
    ui.info(`balancer  ${app.balancer.on}  https://${app.domain}`);
  }
}

function printMinReplicas(state: ObserveState, config: ShipnodeConfig): void {
  for (const fleet of state.fleets) {
    const app = config.apps.find((candidate) => candidate.name === fleet.app);
    if (app?.minReplicas === undefined) {
      continue;
    }
    ui.info(`min replicas  ${app.minReplicas}`);
  }
}

export async function cmdStatus(
  cwd: string,
  options: { config?: string; app?: string; on?: string; json?: boolean },
): Promise<void> {
  if (options.json === true) {
    try {
      const config = await loadConfig(cwd, options.config, { secrets: 'optional' });
      const snapshot = await takeSnapshot(config, { app: options.app, on: options.on });
      if (snapshot.isErr()) {
        writeStatusErrorJson(snapshot.error.message);
        return;
      }
      process.stdout.write(statusJson(snapshot.value, config));
    } catch (error) {
      writeStatusErrorJson(error instanceof Error ? error.message : String(error));
    }
    return;
  }

  const config = await loadConfig(cwd, options.config, { secrets: 'optional' });
  const snapshot = await takeSnapshot(config, { app: options.app, on: options.on });
  if (snapshot.isErr()) {
    ui.error(snapshot.error.message);
    process.exit(1);
    return;
  }
  printObserveStatus(snapshot.value, { narrowed: options.on !== undefined });
  printBalancers(snapshot.value, config);
  printMinReplicas(snapshot.value, config);
}
