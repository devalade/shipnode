import { loadConfig } from '../../config/loader.js';
import { observeStateJson, printObserveStatus, takeSnapshot } from '../observe.js';
import { ui } from '../ui.js';

function writeStatusErrorJson(message: string): void {
  const payload = {
    ok: false,
    issues: [{ resource: 'status', message, hint: '' }],
  };
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exitCode = 1;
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
      process.stdout.write(observeStateJson(snapshot.value));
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
}
