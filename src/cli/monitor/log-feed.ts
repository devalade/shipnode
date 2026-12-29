import { planLogSources, sharePm2Follower } from '../../domain/observe/log-source.js';
import type { LogLine } from '../../domain/observe/log-line.js';
import { LogStream, type LogBinding, type SourceHealth } from '../../services/observe/log-stream.js';
import type { FleetHost } from '../observe.js';

/**
 * Every server's logs, followed from the moment they are first wanted.
 *
 * Streaming starts lazily - a dashboard that never opens logs never opens the
 * channels - and then stays on for the rest of the session, so leaving the view
 * and coming back does not drop the buffer or replay the backlog.
 */
export class LogFeed {
  private stream: LogStream | null = null;
  private wanted = false;
  private planned = false;
  private generation = '';
  /** Which plan is the latest; an older one that finishes late is dropped. */
  private attempt = 0;

  constructor(
    private readonly hosts: readonly FleetHost[],
    private readonly onChange: () => void,
  ) {}

  lines(): readonly LogLine[] {
    return this.stream?.lines() ?? [];
  }

  health(): readonly SourceHealth[] {
    return this.stream?.health() ?? [];
  }

  /** False until it is known what there is to follow. */
  get ready(): boolean {
    return this.planned;
  }

  clear(): void {
    this.stream?.clear();
  }

  open(): void {
    if (this.wanted) {
      return;
    }
    this.wanted = true;
    this.sync();
  }

  /** Follow again when a host came back on a new connection. Cheap to call on every poll. */
  sync(): void {
    const generation = this.hosts.map((host) => host.generation ?? 0).join(',');
    if (!this.wanted || generation === this.generation) {
      return;
    }
    this.generation = generation;
    void this.follow().catch(() => {
      // A source that cannot be planned is skipped below; nothing else here rejects.
    });
  }

  close(): void {
    this.attempt += 1;
    void this.stream?.stop().catch(() => {
      // The SSH connection underneath may already be gone.
    });
  }

  private async follow(): Promise<void> {
    this.close();
    const attempt = this.attempt;
    const bindings = (await Promise.all(this.hosts.map(planHost))).flat();
    if (attempt !== this.attempt) {
      return;
    }
    // Sorted, so colours and cycling are stable whichever host answered first.
    bindings.sort((a, b) => a.source.server.localeCompare(b.source.server) || a.source.app.localeCompare(b.source.app));
    const stream = this.stream?.rebind(bindings) ?? new LogStream({ bindings });
    this.stream = stream;
    this.planned = true;
    stream.subscribe(this.onChange);
    stream.start();
    this.onChange();
  }
}

async function planHost(host: FleetHost): Promise<LogBinding[]> {
  const { executor } = host;
  if (executor === null) {
    return [];
  }
  const planned = await Promise.all(
    host.apps.map(async (app) => {
      try {
        return await planLogSources(executor, host.name, host.config.remotePath, app);
      } catch {
        return [];
      }
    }),
  );
  return sharePm2Follower(planned.flat()).map((source) => ({ executor, source }));
}
