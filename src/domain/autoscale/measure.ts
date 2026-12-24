/**
 * The 1-minute and 5-minute load averages and the number of CPU cores of a
 * server, on one line: `1.80 1.40 2`.
 */
export const LOAD_COMMAND = "echo \"$(cut -d' ' -f1,2 /proc/loadavg) $(nproc)\"";

const DECIMAL = /^\d+(?:\.\d+)?$/;
const WHOLE = /^\d+$/;

/**
 * The load per core, in percent, from `LOAD_COMMAND`'s output: the higher of
 * the 1-minute and the 5-minute average.
 *
 * The higher of the two makes growing fast and shrinking slow. A fleet that
 * gets busy shows it in the 1-minute average after about a minute; the
 * 5-minute average needs six or seven. A fleet that goes quiet is only seen
 * as quiet once both have come down, so one calm minute removes nothing.
 *
 * Undefined unless the output is exactly three numbers: two loads that are
 * not negative, then 1 or more cores.
 */
export function parseLoad(output: string): number | undefined {
  const parts = output.trim().split(/\s+/);
  const [one, five, cores, extra] = parts;
  if (one === undefined || five === undefined || cores === undefined || extra !== undefined) {
    return undefined;
  }
  if (!DECIMAL.test(one) || !DECIMAL.test(five) || !WHOLE.test(cores)) {
    return undefined;
  }
  const load = Math.max(Number(one), Number(five));
  const count = Number(cores);
  if (!Number.isFinite(load) || !Number.isFinite(count) || count < 1) {
    return undefined;
  }
  return (load * 100) / count;
}

export const EVENT_LOOP_WINDOW_SECONDS = 30;

const EVENT_LOOP_METRIC = 'nodejs_eventloop_utilization{';

/** Reads the event loop use of the Watt runtime that systemd runs as `unit`. */
export function eventLoopCommand(unit: string): string {
  const read = "curl -fsS -m 10 -H 'accept: text/plain' --unix-socket /tmp/platformatic/runtimes/$P/socket http://localhost/api/v1/metrics";
  // Read twice: Watt's gauge covers the time since the previous read, so the first
  // read only starts the window and the second one measures it.
  return [
    `P=$(systemctl show ${unit} -p MainPID --value)`,
    `${read} >/dev/null`,
    `sleep ${EVENT_LOOP_WINDOW_SECONDS}`,
    `${read} | grep '^${EVENT_LOOP_METRIC}'`,
  ].join(' && ');
}

/**
 * The mean event loop use over the workers, in percent. Undefined when there is
 * no worker line, or any value is not a number from 0 to 1.
 */
export function parseEventLoop(output: string): number | undefined {
  let total = 0;
  let count = 0;
  for (const line of output.split('\n')) {
    if (!line.startsWith(EVENT_LOOP_METRIC)) {
      continue;
    }
    const text = line.slice(line.lastIndexOf('}') + 1).trim();
    const value = Number(text);
    if (text === '' || !Number.isFinite(value) || value < 0 || value > 1) {
      return undefined;
    }
    total += value;
    count += 1;
  }
  return count === 0 ? undefined : (total * 100) / count;
}

export interface LoadSample {
  server: string;
  percent: number | undefined;
}

export interface AverageLoad {
  percent: number;
  answered: string[];
  silent: string[];
}

/** The mean over the servers that gave a number; undefined when none did. */
export function averageLoad(samples: readonly LoadSample[]): AverageLoad | undefined {
  const answered: string[] = [];
  const silent: string[] = [];
  let total = 0;
  for (const sample of samples) {
    if (sample.percent === undefined || !Number.isFinite(sample.percent)) {
      silent.push(sample.server);
    } else {
      answered.push(sample.server);
      total += sample.percent;
    }
  }
  if (answered.length === 0) {
    return undefined;
  }
  return { percent: total / answered.length, answered, silent };
}
