import { spawn } from 'node:child_process';
import { runApp } from '../../vendor/tui.js';
import { Dashboard, type DashboardOptions } from './dashboard.js';

/** Open a page in the browser of the person at the keyboard. */
export function openInBrowser(url: string): void {
  const [command, ...args] = process.platform === 'darwin'
    ? ['open', url]
    : process.platform === 'win32' ? ['explorer', url] : ['xdg-open', url];
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  // No browser here, as over SSH: the address is on screen.
  child.on('error', () => {});
  child.unref();
}

/**
 * Run the dashboard until the user quits.
 *
 * Quitting does not interrupt a command: its output moves to the normal
 * terminal and its exit code becomes this one's, as if it had been typed.
 */
export async function runDashboard(options: Omit<DashboardOptions, 'redraw' | 'quit'>): Promise<void> {
  const dashboard = new Dashboard({ ...options, redraw: () => app.redraw(), quit: () => app.stop() });
  const app = runApp({
    mouse: true,
    view: (frame) => dashboard.draw(frame),
    keys: (key) => dashboard.keys(key),
  });
  dashboard.start();
  try {
    await app.done();
  } finally {
    dashboard.stop();
  }
  const running = dashboard.active();
  if (running !== undefined) {
    process.stdout.write(`Still running: ${running.command}\n`);
    running.follow((chunk) => process.stdout.write(chunk));
    await running.finished;
    process.exitCode = running.exitCode ?? 1;
  }
}
