import chalk from 'chalk';
import type { DeployEvent, DeployEventListener } from '../domain/deploy/events.js';

/** `--verbose`, or `SHIPNODE_VERBOSE=1` for commands that deploy on their own (scale, autoscale). */
export function wantsVerbose(flag: boolean | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (flag === true) {
    return true;
  }
  const value = env.SHIPNODE_VERBOSE;
  return value !== undefined && value !== '' && value !== '0' && value !== 'false';
}

const STEP_LABELS: Partial<Record<DeployEvent['type'], (event: DeployEvent) => string>> = {
  stage: () => 'Uploading the release',
  setup: () => 'Preparing the release',
  hook: (event) => `Running the ${event.hook ?? ''} hook`,
  switch: () => 'Switching to the new release',
  start: (event) => (event.color === undefined ? 'Starting the app' : `Starting the app (${event.color})`),
  health: () => 'Checking health',
  traffic: (event) => `Moving traffic to ${event.color ?? 'the new release'}`,
};

function seconds(from: number, to: number): string {
  return `${((to - from) / 1000).toFixed(1)}s`;
}

/**
 * One line per deploy step, with how long the step before it took.
 *
 * A deploy without `--verbose` shows no remote output, so these lines are what
 * tells the user where a deploy is and which step is slow. See ADR-0033.
 */
export function deployProgress(write: (line: string) => void = (line) => process.stdout.write(line + '\n')): DeployEventListener {
  let open: { label: string; at: number } | undefined;
  let appStart = 0;

  const close = (at: number, mark = chalk.green('✓')): void => {
    if (open !== undefined) {
      write(`  ${mark} ${open.label} ${chalk.dim(seconds(open.at, at))}`);
      open = undefined;
    }
  };

  return (event) => {
    if (event.type === 'app:start') {
      appStart = event.at;
      return;
    }
    if (event.type === 'app:fail' || event.type === 'deploy:fail') {
      close(event.at, chalk.red('✗'));
      return;
    }
    if (event.type === 'app:finish') {
      close(event.at);
      write(`  ${chalk.green('✓')} ${event.app ?? 'app'} deployed ${chalk.dim(seconds(appStart, event.at))}`);
      return;
    }
    const label = STEP_LABELS[event.type];
    if (label !== undefined) {
      close(event.at);
      open = { label: label(event), at: event.at };
    }
  };
}
