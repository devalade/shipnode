import type { ProviderFleet } from '../../compose/provider-fleets.js';
import { loadProviderFleets } from '../../config/loader.js';
import { readProjectName } from '../../config/project-name.js';
import { readProviderState, stateFromServers } from '../../config/provider-state.js';
import { runHetzner } from '../../domain/hetzner/run.js';
import { endpointFromEnv, tokenFromEnv } from '../../domain/hetzner/services.js';
import { applyScale, type ScaleReport } from '../../domain/scale/apply.js';
import { planScale, type ScalePlan } from '../../domain/scale/plan.js';
import { liveScaleOps, runScale } from '../../domain/scale/run.js';
import type { HetznerServer } from '../../domain/hetzner/client.js';
import { ui } from '../ui.js';

export interface ScaleCommandOptions {
  readonly config?: string;
  readonly dryRun?: boolean;
  readonly yes?: boolean;
  readonly keepServers?: boolean;
  readonly sync?: boolean;
  /** commander turns `--no-deploy` into `deploy === false`. */
  readonly deploy?: boolean;
  readonly json?: boolean;
}

interface FleetState {
  readonly fleet: ProviderFleet;
  readonly live: HetznerServer[];
  readonly plan: ScalePlan;
}

function names(servers: readonly { name: string }[]): string {
  return servers.map((server) => server.name).join(', ');
}

function hasWork(plan: ScalePlan): boolean {
  return plan.create.length > 0
    || plan.remove.length > 0
    || plan.finish.length > 0
    || plan.adopt.length > 0
    || plan.stale.length > 0;
}

function printPlan(state: FleetState): void {
  const { fleet, live, plan } = state;
  console.log(`fleet ${fleet.name}: wants ${plan.wantedHetzner} Hetzner server(s), has ${live.length}`);
  if (plan.create.length > 0) {
    console.log(`  create: ${plan.create.join(', ')}`);
  }
  if (plan.remove.length > 0) {
    console.log(`  remove: ${names(plan.remove)}`);
  }
  if (plan.finish.length > 0) {
    console.log(`  finish (created earlier, not ready yet): ${names(plan.finish)}`);
  }
  if (plan.adopt.length > 0) {
    console.log(`  adopt (at Hetzner, not in .shipnode/servers.json): ${names(plan.adopt)}`);
  }
  if (plan.stale.length > 0) {
    console.log(`  stale (in .shipnode/servers.json, not at Hetzner): ${names(plan.stale)}`);
  }
  if (!hasWork(plan)) {
    console.log('  nothing to do');
  }
}

function summary(server: HetznerServer): { id: number; name: string; ipv4: string | undefined } {
  return { id: server.id, name: server.name, ipv4: server.ipv4 };
}

function printJson(states: readonly FleetState[]): void {
  const fleets = states.map(({ fleet, live, plan }) => ({
    fleet: fleet.name,
    wantsHetznerServers: plan.wantedHetzner,
    has: live.length,
    create: plan.create,
    remove: plan.remove.map(summary),
    finish: plan.finish.map((server) => server.name),
    adopt: plan.adopt.map(summary),
    stale: plan.stale,
  }));
  process.stdout.write(`${JSON.stringify({ fleets }, null, 2)}\n`);
}

function printReport(report: ScaleReport, deploy: boolean): void {
  for (const name of report.created) {
    ui.success(`Created ${name}`);
  }
  for (const name of report.finished) {
    ui.success(`Ready ${name}`);
  }
  if (!deploy) {
    for (const name of report.created) {
      ui.warn(`${name} is not set up yet. Run shipnode scale again without --no-deploy to finish it.`);
    }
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

function failWith(message: string): void {
  ui.error(message);
  process.exitCode = 1;
}

async function run(cwd: string, fleetName: string | undefined, options: ScaleCommandOptions): Promise<void> {
  const fleets = await loadProviderFleets(cwd, options.config);
  if (fleets.length === 0) {
    failWith('No Hetzner fleet in this config. Add .hetzner({...}) to a fleet.');
    return;
  }
  const selected = fleetName === undefined ? fleets : fleets.filter((fleet) => fleet.name === fleetName);
  if (selected.length === 0) {
    failWith(`No Hetzner fleet named '${fleetName ?? ''}'. Known fleets: ${fleets.map((fleet) => fleet.name).join(', ')}`);
    return;
  }

  // Deleting servers because an app forgot to say how many it needs would be a disaster.
  for (const fleet of selected) {
    const silent = fleet.apps.filter((app) => app.replicas === undefined && app.autoscale === undefined);
    if (silent.length > 0) {
      failWith(`App ${silent.map((app) => app.name).join(', ')} on fleet '${fleet.name}' has no .replicas(n) or .autoscale({ ... }). Say how many servers it needs; nothing was changed.`);
      return;
    }
  }

  let token: string;
  try {
    token = await runHetzner(tokenFromEnv(process.env), { token: '' });
  } catch (error) {
    failWith(error instanceof Error ? error.message : String(error));
    return;
  }

  const project = await readProjectName(cwd);
  const ops = liveScaleOps({
    cwd,
    configPath: options.config,
    project,
    token,
    endpoint: endpointFromEnv(process.env),
  });
  const stored = await readProviderState(cwd);

  const states: FleetState[] = [];
  for (const fleet of selected) {
    const live = await runScale(ops.listLive(fleet), ops);
    const plan = planScale({ project, fleet, recorded: stored.fleets[fleet.name] ?? [], live });
    states.push({ fleet, live, plan });
  }

  const preview = options.dryRun === true || options.json === true;

  if (options.json === true) {
    printJson(states);
    return;
  }

  if (options.sync === true) {
    for (const { fleet, live } of states) {
      const servers = stateFromServers(live, await runScale(ops.networkId(fleet), ops));
      if (preview) {
        console.log(`fleet ${fleet.name}: would record ${servers.length} server(s): ${names(servers)}`);
        continue;
      }
      await runScale(ops.saveState(fleet.name, servers), ops);
      console.log(`fleet ${fleet.name}: recorded ${servers.length} server(s) in .shipnode/servers.json: ${names(servers)}`);
    }
    return;
  }

  for (const state of states) {
    printPlan(state);
  }
  if (preview) {
    return;
  }

  // Before any change at all: deleting needs a yes, spoken or in a terminal.
  const yes = options.yes === true;
  const keepServers = options.keepServers === true;
  const deleting = states.some((state) => state.plan.remove.length > 0);
  if (deleting && !yes && !keepServers && process.stdin.isTTY !== true) {
    console.log('Nothing changed. Run again with --yes to delete servers, or --keep-servers to keep them.');
    return;
  }

  for (const { fleet, plan } of states) {
    if (!hasWork(plan)) {
      continue;
    }
    const networkId = await runScale(ops.networkId(fleet), ops);
    const report = await runScale(
      applyScale({ plan, fleet, networkId, options: { yes, keepServers, deploy: options.deploy !== false } }),
      ops,
    );
    printReport(report, options.deploy !== false);
  }
}

export async function cmdScale(
  cwd: string,
  fleetName: string | undefined,
  options: ScaleCommandOptions,
): Promise<void> {
  try {
    await run(cwd, fleetName, options);
  } catch (error) {
    failWith(error instanceof Error ? error.message : String(error));
  }
}
