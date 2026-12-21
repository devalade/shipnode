import { replaceAfterOf, type ProviderFleet } from '../../compose/provider-fleets.js';
import { loadProviderFleets } from '../../config/loader.js';
import { readProjectName } from '../../config/project-name.js';
import { readProviderState, stateFromServers, type ProviderServer } from '../../config/provider-state.js';
import { autoscalePass, type AutoscaleDecision } from '../../domain/autoscale/pass.js';
import { checkSilent, chooseReplacement, type Replacement } from '../../domain/autoscale/replace.js';
import { liveAutoscaleOps, runAutoscale } from '../../domain/autoscale/run.js';
import { applyScale, type ScaleReport } from '../../domain/scale/apply.js';
import { planScale, type ScalePlan } from '../../domain/scale/plan.js';
import { liveScaleOps, runScale } from '../../domain/scale/run.js';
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
  /** The dead server this pass replaces, or would replace. */
  readonly replace?: string | undefined;
  /** Pending servers a real run would finish first. */
  readonly finish: string[];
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

/** What was measured against which target: the server load, the event loop use of Watt apps, or both. */
function measurements(fleet: ProviderFleet, decision: AutoscaleDecision): string {
  const load = decision.measured === undefined ? 'load not measured' : `load ${round(decision.measured)}%`;
  if (decision.eventLoop.length === 0) {
    return `${load} (target ${limits(fleet).targets.join('/')}%)`;
  }
  const byLoad = limits({ ...fleet, apps: fleet.apps.filter((app) => app.watt !== true) }).targets;
  const parts = byLoad.length === 0 ? [] : [`${load} (target ${byLoad.join('/')}%)`];
  for (const item of decision.eventLoop) {
    const percent = item.percent === undefined ? 'not read' : `${round(item.percent)}%`;
    parts.push(`${item.app} event loop ${percent} (target ${item.target}%)`);
  }
  return parts.join(', ');
}

function describe(fleet: ProviderFleet, decision: AutoscaleDecision): string {
  const notReady = decision.pending.length === 0 ? '' : ` (${decision.pending.length} not ready yet)`;
  return `fleet ${decision.fleet}: ${decision.current} server(s), ${measurements(fleet, decision)}, wants ${decision.wanted}: ${decision.reason}${notReady}`;
}

function printReport(report: ScaleReport): void {
  for (const name of report.created) {
    ui.success(`Created ${name}`);
  }
  for (const name of report.finished) {
    ui.success(`Ready ${name}`);
  }
  for (const name of report.removed) {
    ui.success(`Deleted ${name}`);
  }
  for (const name of report.left) {
    ui.warn(`${name} left the fleet but still exists at the provider (and costs money). Delete it in the provider's console; until then the next scale will list it again.`);
  }
  for (const item of report.deployed) {
    ui.success(`Deployed ${item.app} on ${item.server}`);
  }
  for (const item of report.orphaned) {
    ui.warn(`app ${item.app} no longer runs on ${item.server}: run shipnode prune`);
  }
}

function printPreview(plan: ScalePlan, finish: readonly string[]): void {
  if (finish.length > 0) {
    console.log(`  would finish: ${finish.join(', ')}`);
  }
  if (plan.create.length > 0) {
    console.log(`  would create: ${plan.create.join(', ')}`);
  }
  if (plan.remove.length > 0) {
    console.log(`  would delete: ${plan.remove.map((server) => server.name).join(', ')}`);
  }
  if (plan.create.length === 0 && plan.remove.length === 0 && finish.length === 0) {
    console.log('  nothing to do');
  }
}

async function run(cwd: string, fleetName: string | undefined, options: AutoscaleCommandOptions): Promise<void> {
  const all = await loadProviderFleets(cwd, options.config);
  const fleets = all.filter(autoscaled);
  if (fleets.length === 0) {
    failWith('No autoscaled app in this config. Add .autoscale({ min, max, load }) to an app on a fleet with a provider.');
    return;
  }
  const selected = fleetName === undefined ? fleets : fleets.filter((fleet) => fleet.name === fleetName);
  if (selected.length === 0) {
    failWith(`No autoscaled fleet named '${fleetName ?? ''}'. Known fleets: ${fleets.map((fleet) => fleet.name).join(', ')}`);
    return;
  }

  const project = await readProjectName(cwd);
  const scaleOps = liveScaleOps({
    cwd,
    configPath: options.config,
    project,
    env: process.env,
  });
  const preview = options.dryRun === true || options.json === true;
  const quiet = options.json === true;
  const say = (line: string): void => {
    if (!quiet) {
      console.log(line);
    }
  };
  const stored = preview ? await readProviderState(cwd) : undefined;
  const results: FleetResult[] = [];

  // Checked for every fleet before anything changes.
  for (const fleet of selected) {
    if (replaceAfterOf(fleet) !== undefined && !(await runScale(scaleOps.canCountSilence(fleet), scaleOps))) {
      throw new Error(
        `fleet ${fleet.name}: replaceAfter needs a provider that counts dead passes, and ${fleet.provider.name} has no setSilentPasses; nothing was changed`,
      );
    }
  }

  for (const fleet of selected) {
    // One per fleet: it loads the config once, after this fleet's state is written.
    const autoOps = liveAutoscaleOps({ cwd, configPath: options.config });
    const replaceAfter = replaceAfterOf(fleet);
    let finishedNow: string[] = [];
    let live = await runScale(scaleOps.listLive(fleet), scaleOps);
    let servers = [...fleet.fixedServers, ...live.map((server) => server.name)];

    // The config on disk must match the provider before anything is measured. A preview writes nothing.
    let recorded: ProviderServer[];
    if (stored === undefined) {
      recorded = stateFromServers(live);
      await runScale(scaleOps.saveState(fleet.name, recorded), scaleOps);

      // A server created earlier and never made ready is finished before anything is measured.
      // The plan keeps the count as it is: this step never creates or deletes a server.
      if (options.deploy !== false && live.some((server) => server.pending)) {
        const finishPlan = planScale({ project, fleet, recorded, live, wantedTotal: servers.length });
        const finished = await runScale(
          applyScale({ plan: finishPlan, fleet, options: { yes: true, keepServers: false, deploy: true } }),
          scaleOps,
        );
        printReport(finished);
        finishedNow = finished.finished;
        live = await runScale(scaleOps.listLive(fleet), scaleOps);
        servers = [...fleet.fixedServers, ...live.map((server) => server.name)];
        recorded = stateFromServers(live);
      }
    } else {
      recorded = stored.fleets[fleet.name] ?? [];
      const placed = await runScale(scaleOps.placements(), scaleOps);
      const needsMeasuring = servers.length >= limits(fleet).min;
      const compiles = fleet.apps.every((app) => app.autoscale === undefined || placed[app.name] !== undefined);
      if (needsMeasuring && !compiles) {
        const skipped = 'the config does not compile with .shipnode/servers.json as it is; run: shipnode scale --sync';
        say(`fleet ${fleet.name}: ${skipped}`);
        results.push({ fleet: fleet.name, decision: undefined, create: [], remove: [], finish: [], skipped });
        continue;
      }
    }

    const pending = live.filter((server) => server.pending).map((server) => server.name);
    if (preview && pending.length > 0 && pending.length === servers.length && options.deploy !== false) {
      // Nothing can be measured yet; say what a real run would do instead of only failing.
      say(`fleet ${fleet.name}: ${servers.length} server(s), none ready yet`);
      say(`  would finish: ${pending.join(', ')}`);
    }
    const decision = await runAutoscale(autoscalePass({ fleet, servers, live, pending }), autoOps);
    say(describe(fleet, decision));
    for (const name of decision.silent) {
      say(`no answer from ${name}`);
    }

    let replacement: Replacement | undefined;
    if (replaceAfter !== undefined) {
      const silent = await runAutoscale(
        checkSilent({ live, silent: decision.silent, replaceAfter, count: !preview }),
        autoOps,
      );
      if (!preview) {
        for (const server of live) {
          if (decision.answered.includes(server.name) && (server.silentPasses ?? 0) > 0) {
            await runScale(scaleOps.setSilentPasses(server, 0, fleet), scaleOps);
          }
        }
        for (const item of silent) {
          if (item.dead) {
            await runScale(scaleOps.setSilentPasses(item.server, item.passes, fleet), scaleOps);
            say(`${item.server.name} does not answer (pass ${item.passes} of ${replaceAfter} before it is replaced)`);
          } else {
            say(`${item.server.name} is up but refuses SSH`);
          }
        }
      }
      const choice = chooseReplacement({
        project,
        fleet,
        live,
        silent,
        answered: decision.answered,
        replaceAfter,
        finished: finishedNow.length > 0 || (preview && options.deploy !== false && pending.length > 0),
      });
      if (choice.balancer !== undefined) {
        say(`${choice.balancer} is dead and hosts the balancer: it is never replaced, fix it by hand`);
      }
      if (choice.replacement !== undefined && options.deploy === false) {
        say(`${choice.replacement.old.name} is not replaced with --no-deploy`);
      } else {
        replacement = choice.replacement;
      }
    }

    const plan = replacement?.plan ?? planScale({ project, fleet, recorded, live, wantedTotal: decision.wanted });
    if (replacement === undefined && plan.remove.length > 0 && plan.keep.length + fleet.fixedServers.length < limits(fleet).min) {
      throw new Error(`refusing to take fleet ${fleet.name} below its minimum of ${limits(fleet).min} servers; nothing was changed`);
    }
    // A preview finishes nothing; it says what a real run would finish first.
    const finish = preview && options.deploy !== false ? pending : [];
    results.push({
      fleet: fleet.name,
      decision,
      create: plan.create,
      remove: plan.remove.map((server) => server.name),
      replace: replacement?.old.name,
      finish,
      skipped: undefined,
    });

    if (preview) {
      if (!quiet) {
        if (replacement !== undefined) {
          console.log(`  would replace: ${replacement.old.name}`);
        }
        printPreview(plan, finish);
      }
      continue;
    }
    if (plan.create.length === 0 && plan.remove.length === 0) {
      say('  nothing to do');
      continue;
    }
    const report = await runScale(
      applyScale({ plan, fleet, options: { yes: true, keepServers: false, deploy: options.deploy !== false } }),
      scaleOps,
    );
    printReport(report);
    const created = plan.create[0] ?? finishedNow[0];
    if (replacement !== undefined && created !== undefined && report.removed.includes(replacement.old.name)) {
      ui.success(`Replaced ${replacement.old.name} with ${created}`);
    }
  }

  if (quiet) {
    const fleetsJson = results.map((result) => ({
      fleet: result.fleet,
      servers: result.decision?.current,
      load: result.decision?.measured,
      eventLoop: result.decision?.eventLoop,
      wants: result.decision?.wanted,
      reason: result.decision?.reason,
      answered: result.decision?.answered,
      silent: result.decision?.silent,
      create: result.create,
      remove: result.remove,
      replace: result.replace,
      finish: result.finish,
      pending: result.decision?.pending,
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
