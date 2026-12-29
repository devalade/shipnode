import { runApp } from '../../vendor/tui.js';
import type { FleetConnection } from '../observe.js';
import { Monitor } from './monitor.js';

interface RunMonitorOptions {
  fleet: FleetConnection;
  interval: number;
  /** Start with this app selected in the overview. */
  focusApp?: string;
}

/** Run the monitor until the user quits. */
export async function runMonitor(options: RunMonitorOptions): Promise<void> {
  const monitor = new Monitor({
    ...options,
    redraw: () => app.redraw(),
    quit: () => app.stop(),
    bell: () => process.stdout.write('\x07'),
  });
  const app = runApp({
    mouse: { motion: false },
    view: (frame) => monitor.draw(frame),
    keys: (key) => monitor.keys(key),
  });
  monitor.start();
  try {
    await app.done();
  } finally {
    monitor.stop();
  }
}
