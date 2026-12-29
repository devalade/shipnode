import { runApp } from '../../vendor/tui.js';
import type { FleetConnection } from '../observe.js';
import { Dashboard } from './dashboard.js';

interface MonitorOptions {
  fleet: FleetConnection;
  interval: number;
  /** Start with this app selected in the overview. */
  focusApp?: string;
}

/** Run the dashboard until the user quits. */
export async function runMonitor(options: MonitorOptions): Promise<void> {
  const dashboard = new Dashboard({
    ...options,
    redraw: () => app.redraw(),
    quit: () => app.stop(),
    bell: () => process.stdout.write('\x07'),
  });
  const app = runApp({
    mouse: { motion: false },
    view: (frame) => dashboard.draw(frame),
    keys: (key) => dashboard.keys(key),
  });
  dashboard.start();
  try {
    await app.done();
  } finally {
    dashboard.stop();
  }
}
