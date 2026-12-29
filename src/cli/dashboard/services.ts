import type { AccessoryConfig } from '../../shared/types.js';
import type { ServerSnapshot } from '../../domain/observe/snapshot.js';
import type { FleetHost } from '../observe.js';
import { accessoryState, type AccessoryState } from '../monitor/fleet-model.js';

/** A database or another container the config runs next to the apps. */
export interface Service {
  name: string;
  server: string;
  image: string;
  state: AccessoryState;
  /** `shipnode accessory queries` works on it. */
  tracksQueries: boolean;
  /** The replicated `postgres()` it is a node of. */
  cluster?: string;
}

export function buildServices(hosts: readonly FleetHost[], servers: readonly ServerSnapshot[]): Service[] {
  return hosts.flatMap((host) =>
    host.accessoryNames.map((name): Service => {
      const config: AccessoryConfig | undefined = host.config.accessories?.[name];
      const snapshot = servers.find((server) => server.server === host.name);
      return {
        name,
        server: host.name,
        image: config?.image ?? snapshot?.accessories?.find((accessory) => accessory.name === name)?.image ?? '',
        state: snapshot === undefined
          ? { tone: 'muted', text: 'waiting' }
          : snapshot.error === undefined ? accessoryState(snapshot, name) : { tone: 'warn', text: 'server unreachable' },
        tracksQueries: config?.postgresTuning !== undefined,
        cluster: config?.cluster?.cluster,
      };
    }),
  );
}
