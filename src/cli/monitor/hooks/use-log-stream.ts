import { useEffect, useRef, useState } from 'react';
import { planLogSources } from '../../../domain/observe/log-source.js';
import type { LogLine } from '../../../domain/observe/log-line.js';
import { LogStream, type LogBinding, type SourceHealth } from '../../../services/observe/log-stream.js';
import type { FleetHost } from '../../observe.js';

export interface LogStreamData {
  lines: readonly LogLine[];
  health: readonly SourceHealth[];
  /** Total sources being followed; 0 once planning finished with nothing to follow. */
  sources: number;
  /** Servers whose sources could not be planned (host unreachable, units unresolved). */
  skipped: string[];
  clear: () => void;
}

/**
 * Follow every server's logs from the moment they are first wanted.
 *
 * Streaming starts lazily - a dashboard that never opens logs never opens the
 * channels - and then stays on for the rest of the session, so toggling the
 * view off and on does not drop the buffer or replay the backlog.
 */
export function useLogStream(hosts: readonly FleetHost[], wanted: boolean): LogStreamData {
  const streamRef = useRef<LogStream | null>(null);
  const startedRef = useRef(false);
  const generation = hosts.map((host) => host.generation ?? 0).join(',');
  const enabled = wanted || startedRef.current;
  const [lines, setLines] = useState<readonly LogLine[]>([]);
  const [health, setHealth] = useState<readonly SourceHealth[]>([]);
  const [skipped, setSkipped] = useState<string[]>([]);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    startedRef.current = true;
    let cancelled = false;

    void (async () => {
      const bindings: LogBinding[] = [];
      const failed: string[] = [];
      await Promise.all(
        hosts.map(async (host) => {
          const executor = host.executor;
          if (executor === null) {
            failed.push(host.name);
            return;
          }
          for (const app of host.apps) {
            try {
              const sources = await planLogSources(executor, host.name, host.config.remotePath, app);
              for (const source of sources) bindings.push({ executor, source });
            } catch {
              failed.push(host.name);
            }
          }
        }),
      );
      if (cancelled) return;

      // Promise.all finished in completion order; sort so colours and cycling are stable.
      bindings.sort((a, b) => a.source.server.localeCompare(b.source.server) || a.source.app.localeCompare(b.source.app));
      const stream = streamRef.current?.rebind(bindings) ?? new LogStream({ bindings });
      streamRef.current = stream;
      setLines(stream.lines());
      stream.subscribe(() => {
        if (cancelled) {
          return;
        }
        setLines(stream.lines());
        setHealth(stream.health());
      });
      setSkipped([...new Set(failed)]);
      setHealth(stream.health());
      stream.start();
    })();

    return () => {
      cancelled = true;
      const stream = streamRef.current;
      if (stream) {
        void stream.stop().catch(() => {
          // The underlying SSH connection may already be gone.
        });
      }
    };
  }, [enabled, hosts, generation]);

  return {
    lines,
    health,
    sources: health.length,
    skipped,
    clear: () => streamRef.current?.clear(),
  };
}
