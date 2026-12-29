import { spawn } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';

/** Starts `shipnode <args>`, reports its output, and resolves to its exit code. */
export type Launch = (args: readonly string[], onOutput: (chunk: string) => void) => Promise<number>;

/**
 * Runs this same CLI as its own process.
 *
 * A click then does exactly what the typed command does, locks and health
 * checks included, and a command that ends with `process.exit` ends only itself.
 */
export function cliLauncher(cwd: string): Launch {
  return (args, onOutput) =>
    new Promise((resolve, reject) => {
      const { FORCE_COLOR: _color, ...env } = process.env;
      const child = spawn(process.execPath, [...process.execArgv, process.argv[1], ...args], {
        cwd,
        env: { ...env, NO_COLOR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.setEncoding('utf8').on('data', onOutput);
      child.stderr.setEncoding('utf8').on('data', onOutput);
      child.once('error', reject);
      child.once('close', (code) => resolve(code ?? 1));
    });
}

const MAX_LINES = 5000;

export interface CommandRequest {
  /** What the user sees: "Deploy api". */
  title: string;
  args: readonly string[];
  /** The app it is about, when it is about one. */
  app?: string;
  /** Changes a server. Only one of these runs at a time. */
  changes: boolean;
}

/** One command started from the dashboard, with its output so far. */
export class CommandRun {
  readonly startedAt: number;
  endedAt: number | null = null;
  exitCode: number | null = null;
  private readonly complete: string[] = [];
  private partial = '';
  private listener: ((chunk: string) => void) | null = null;
  readonly finished: Promise<void>;

  constructor(
    readonly request: CommandRequest,
    launch: Launch,
    private readonly now: () => number,
    onChange: () => void,
  ) {
    this.startedAt = now();
    this.finished = launch(request.args, (chunk) => {
      this.append(chunk);
      onChange();
    })
      .catch((cause: unknown) => {
        this.append(`\n${cause instanceof Error ? cause.message : String(cause)}\n`);
        return 1;
      })
      .then((code) => {
        this.exitCode = code;
        this.endedAt = this.now();
        onChange();
      });
  }

  get command(): string {
    return `shipnode ${this.request.args.join(' ')}`;
  }

  get running(): boolean {
    return this.endedAt === null;
  }

  get state(): 'running' | 'done' | 'failed' {
    if (this.running) {
      return 'running';
    }
    return this.exitCode === 0 ? 'done' : 'failed';
  }

  elapsedSeconds(): number {
    return Math.max(0, Math.round(((this.endedAt ?? this.now()) - this.startedAt) / 1000));
  }

  lines(): readonly string[] {
    return this.partial === '' ? this.complete : [...this.complete, clean(this.partial)];
  }

  /** Send the output so far and everything after it somewhere else, for a dashboard that closes first. */
  follow(write: (chunk: string) => void): void {
    write(this.lines().join('\n') + (this.partial === '' ? '\n' : ''));
    this.listener = write;
  }

  private append(chunk: string): void {
    this.listener?.(chunk);
    const pieces = (this.partial + chunk).split('\n');
    this.partial = pieces.pop() ?? '';
    this.complete.push(...pieces.map(clean));
    if (this.complete.length > MAX_LINES) {
      this.complete.splice(0, this.complete.length - MAX_LINES);
    }
  }
}

/** A line as a terminal would leave it: no escapes, and only what followed the last carriage return. */
function clean(line: string): string {
  const text = stripVTControlCharacters(line).replace(/\r$/, '');
  return text.slice(text.lastIndexOf('\r') + 1).replace(/\t/g, '  ');
}
