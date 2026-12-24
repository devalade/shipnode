import chalk from 'chalk';
import { RemoteExecutor, type ExecOptions } from '../../domain/remote/executor.js';
import type { ExecResult } from '../../shared/types.js';

/**
 * Hides the password of any URL with credentials (`postgres://user:pass@host`).
 * Deploy output ends up in terminals, CI logs and chat messages.
 */
export function maskSecrets(line: string): string {
  return line.replace(/([a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]*):[^\s@'"]+@/gi, '$1:***@');
}

/**
 * Prints what remote commands print.
 *
 * With `verbose` every command's output is shown. Without it only the output
 * of a command that failed is shown: a deploy then reads as its steps, and the
 * reason for a failure is still on screen. See ADR-0033.
 */
export class LoggingExecutor extends RemoteExecutor {
  constructor(private inner: RemoteExecutor, private settings: { verbose?: boolean } = {}) { super(); }

  async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    const result = await this.inner.exec(command, options);
    if (options?.quiet === true) {
      return result;
    }
    if (this.settings.verbose !== true && result.exitCode === 0) {
      return result;
    }
    if (result.stdout) {
      for (const line of result.stdout.split('\n')) {
        if (line.trim()) process.stdout.write(chalk.dim('  remote: ' + maskSecrets(line)) + '\n');
      }
    }
    if (result.stderr) {
      for (const line of result.stderr.split('\n')) {
        if (line.trim()) process.stderr.write(chalk.yellow('  remote: ' + maskSecrets(line)) + '\n');
      }
    }
    return result;
  }
}
