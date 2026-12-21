import type { ProviderFleet } from '../../compose/provider-fleets.js';
import { loadProviderFleets } from '../../config/loader.js';
import { readProjectName } from '../../config/project-name.js';
import { readProviderState, stateFromServers, type ProviderServer } from '../../config/provider-state.js';
import { autoscalePass, type AutoscaleDecision } from '../../domain/autoscale/pass.js';
import { liveAutoscaleOps, runAutoscale } from '../../domain/autoscale/run.js';
import { FLEET_LABEL, type HetznerServer } from '../../domain/hetzner/client.js';
import { runHetzner } from '../../domain/hetzner/run.js';
import { endpointFromEnv, tokenFromEnv } from '../../domain/hetzner/services.js';
import { applyScale, type ScaleReport } from '../../domain/scale/apply.js';
import { planScale, type ScalePlan } from '../../domain/scale/plan.js';
import { liveScaleOps, runScale } from '../../domain/scale/run.js';
import { PROJECT_LABEL } from '../../shared/ownership.js';
import { ui } from '../ui.js';

export interface AutoscaleCommandOptions {
  readonly config?: string;
  readonly dryRun?: boolean;
  readonly json?: boolean;
  /** commander turns `--no-deploy` into `deploy === false`. */
  readonly deploy?: boolean;
}

interface FleetResult {
  readonly fleet: string;
  readonly decision: AutoscaleDecision | undefined;
  readonly create: string[];
  readonly remove: string[];
  /** Why nothing was measured or decided, when that is so. */
  readonly skipped: string | undefined;
}

function failWith(message: string): void {
  ui.error(message);
  process.exitCode = 1;
}

function autoscaled(fleet: ProviderFleet): boolean {
  return fleet.apps.some((app) => app.autoscale !== undefined);
}

function limits(fleet: ProviderFleet): { min: number; targets: number[] } {
  let min = 0;
  const targets: number[] = [];
  for (const app of fleet.apps) {
    if (app.autoscale === undefined) {
      continue;
    }
    min = Math.max(min, app.autoscale.min);
    if (!targets.includes(app.autoscale.load)) {
      targets.push(app.autoscale.load);
    }
  }
  return { min, targets };
}

function round(value: number): string {
  return String(Math.round(value * 10) / 10);
}

function describe(fleet: ProviderFleet, decision: AutoscaleDecision): string {
  const target = limits(fleet).targets.join('/');
  const load = decision.measured === undefined ? 'load not measured' : `load ${round(decision.measured)}%`;
  return `fleet ${decision.fleet}: ${decision.current} server(s), ${load} (target ${target}%), wants ${decision.wanted}: ${decision.reason}`;
}

/** Only servers carrying this project's and this fleet's labels are ever counted, measured or deleted. */
function ownedBy(project: string, fleet: ProviderFleet): (server: HetznerServer) => boolean {
  return (server) => server.labels[PROJECT_LABEL] === project && server.labels[FLEET_LABEL] === fleet.name;
}

function printReport(report: ScaleReport): void {
  for (const name of report.created) {
    ui.success(`Created ${name}`);
  }
  for (const name of report.removed) {
    ui.success(`Deleted ${name}`);
  }
  for (const name of report.left) {
    ui.warn(`${name} left the fleet but still exists at Hetzner (and costs money). Delete it in the Hetzner console; until then the next scale will list it again.`);
  }
  for (const item of report.deployed) {
    ui.success(`Deployed ${item.app} on ${item.server}`);
  }
  for (const item of report.orphaned) {
    ui.warn(`app ${item.app} no longer runs on ${item.server}: run shipnode prune`);
  }
  for (const name of report.created) {
    ui.warn(`New servers have no firewall. Run: shipnode harden --on ${name}`);
  }
}

function printPreview(plan: ScalePlan): void {
  if (plan.create.length > 0) {
    console.log(`  would create: ${plan.create.join(', ')}`);
  }
  if (plan.remove.length > 0) {
    console.log(`  would delete: ${plan.remove.map((server) => server.name).join(', ')}`);
  }
  if (plan.create.length === 0 && plan.remove.length === 0) {
    console.log('  nothing to do');
  }
}

async function run(cwd: string, fleetName: string | undefined, options: AutoscaleCommandOptions): Promise<void> {
  const all = await loadProviderFleets(cwd, options.config);
  const fleets = all.filter(autoscaled);
  if (fleets.length === 0) {
    failWith('No autoscaled app in this config. Add .autoscale({ min, max, load }) to an app on a Hetzner fleet.');
    return;
  }
  const selected = fleetName === undefined ? fleets : fleets.filter((fleet) => fleet.name === fleetName);
  if (selected.length === 0) {
    failWith(`No autoscaled fleet named '${fleetName ?? ''}'. Known fleets: ${fleets.map((fleet) => fleet.name).join(', ')}`);
    return;
  }

  let token: string;
  try {
    token = await runHetzner(tokenFromEnv(process.env), { token: '' });
  } catch (error) {
    failWith(error instanceof Error ? error.message : String(error));
    return;
  }

  const project = await readProjectName(cwd);
  const scaleOps = liveScaleOps({
    cwd,
    configPath: options.config,
    project,
    token,
    endpoint: endpointFromEnv(process.env),
  });
  const autoOps = liveAutoscaleOps({ cwd, configPath: options.config });
  const preview = options.dryRun === true || options.json === true;
  const quiet = options.json === true;
  const say = (line: string): void => {
    if (!quiet) {
      console.log(line);
    }
  };
  const stored = preview ? await readProviderState(cwd) : undefined;
  const results: FleetResult[] = [];

  for (const fleet of selected) {
    const live = (await runScale(scaleOps.listLive(fleet), scaleOps)).filter(ownedBy(project, fleet));
    const servers = [...fleet.fixedServers, ...live.map((server) => server.name)];

    // The config on disk must match Hetzner before anything is measured. A preview writes nothing.
    let recorded: ProviderServer[];
    if (stored === undefined) {
      const networkId = await runScale(scaleOps.networkId(fleet), scaleOps);
      recorded = stateFromServers(live, networkId);
      await runScale(scaleOps.saveState(fleet.name, recorded), scaleOps);
    } else {
      recorded = stored.fleets[fleet.name] ?? [];
      const placed = await runScale(scaleOps.placements(), scaleOps);
      const needsMeasuring = servers.length >= limits(fleet).min;
      const compiles = fleet.apps.every((app) => app.autoscale === undefined || placed[app.name] !== undefined);
      if (needsMeasuring && !compiles) {
        const skipped = 'the config does not compile with .shipnode/servers.json as it is; run: shipnode scale --sync';
        say(`fleet ${fleet.name}: ${skipped}`);
        results.push({ fleet: fleet.name, decision: undefined, create: [], remove: [], skipped });
        continue;
      }
    }

    const decision = await runAutoscale(autoscalePass({ fleet, servers, live }), autoOps);
    say(describe(fleet, decision));
    for (const name of decision.silent) {
      say(`no answer from ${name}`);
    }

    const plan = planScale({ project, fleet, recorded, live, wantedTotal: decision.wanted });
    if (plan.remove.length > 0 && plan.keep.length + fleet.fixedServers.length < limits(fleet).min) {
      throw new Error(`refusing to take fleet ${fleet.name} below its minimum of ${limits(fleet).min} servers; nothing was changed`);
    }
    results.push({
      fleet: fleet.name,
      decision,
      create: plan.create,
      remove: plan.remove.map((server) => server.name),
      skipped: undefined,
    });

    if (preview) {
      if (!quiet) {
        printPreview(plan);
      }
      continue;
    }
    if (plan.create.length === 0 && plan.remove.length === 0) {
      say('  nothing to do');
      continue;
    }
    const networkId = await runScale(scaleOps.networkId(fleet), scaleOps);
    const report = await runScale(
      applyScale({ plan, fleet, networkId, options: { yes: true, keepServers: false, deploy: options.deploy !== false } }),
      scaleOps,
    );
    printReport(report);
  }

  if (quiet) {
    const fleetsJson = results.map((result) => ({
      fleet: result.fleet,
      servers: result.decision?.current,
      load: result.decision?.measured,
      wants: result.decision?.wanted,
      reason: result.decision?.reason,
      answered: result.decision?.answered,
      silent: result.decision?.silent,
      create: result.create,
      remove: result.remove,
      skipped: result.skipped,
    }));
    process.stdout.write(`${JSON.stringify({ fleets: fleetsJson }, null, 2)}\n`);
  }
}

export async function cmdAutoscale(
  cwd: string,
  fleetName: string | undefined,
  options: AutoscaleCommandOptions,
): Promise<void> {
  try {
    await run(cwd, fleetName, options);
  } catch (error) {
    failWith(error instanceof Error ? error.message : String(error));
  }
}
