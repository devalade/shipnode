import { readProviderState } from '../../config/provider-state.js';
import { isComposition } from '../../compose/compile.js';
import { describeCompositionIssues } from '../../compose/errors.js';
import { inspectComposition, inspectConfig, type GraphView } from '../../compose/inspect.js';
import { importConfigModule, loadConfig } from '../../config/loader.js';
import { ConfigError } from '../../shared/errors.js';

function printHuman(view: GraphView): void {
  if (!view.ok) {
    if (view.issues.length > 0) {
      console.log(describeCompositionIssues(view.issues));
    }
    return;
  }

  const byId = new Map(view.resources.map((resource) => [resource.id, resource]));
  for (const id of view.order) {
    const resource = byId.get(id);
    if (resource === undefined) {
      continue;
    }
    const dependencies = view.edges
      .filter((edge) => edge.from === id)
      .map((edge) => edge.to);
    console.log(
      `${resource.id}  on ${resource.placement.join(', ')}  → ${dependencies.join(', ')}`,
    );
  }
}

export async function cmdGraph(
  cwd: string,
  options: { json?: boolean; config?: string },
): Promise<void> {
  let view: GraphView;
  try {
    const raw = await importConfigModule(cwd, options.config);
    if (isComposition(raw)) {
      const inspected = inspectComposition(raw, { providerServers: (await readProviderState(cwd)).fleets });
      if (inspected.ok) {
        view = inspected;
      } else {
        const config = await loadConfig(cwd, options.config, { secrets: 'optional' });
        view = inspectConfig(config);
      }
    } else {
      const config = await loadConfig(cwd, options.config, { secrets: 'optional' });
      view = inspectConfig(config);
    }
  } catch (error) {
    if (error instanceof ConfigError) {
      view = {
        ok: false,
        issues: [{ resource: 'config', message: error.message, hint: '' }],
      };
    } else {
      throw error;
    }
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(view, null, 2)}\n`);
  } else {
    printHuman(view);
  }

  if (!view.ok) {
    process.exitCode = 1;
  }
}
