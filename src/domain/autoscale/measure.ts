/** The 5-minute load average and the number of CPU cores of a server, on one line: `1.40 2`. */
export const LOAD_COMMAND = "echo \"$(cut -d' ' -f2 /proc/loadavg) $(nproc)\"";

const DECIMAL = /^\d+(?:\.\d+)?$/;
const WHOLE = /^\d+$/;

/**
 * The load per core, in percent, from `LOAD_COMMAND`'s output. Undefined unless
 * the output is exactly two numbers: a load that is not negative, then 1 or more cores.
 */
export function parseLoad(output: string): number | undefined {
  const parts = output.trim().split(/\s+/);
  const [load, cores, extra] = parts;
  if (load === undefined || cores === undefined || extra !== undefined) {
    return undefined;
  }
  if (!DECIMAL.test(load) || !WHOLE.test(cores)) {
    return undefined;
  }
  const load5 = Number(load);
  const count = Number(cores);
  if (!Number.isFinite(load5) || !Number.isFinite(count) || count < 1) {
    return undefined;
  }
  return (load5 * 100) / count;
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
