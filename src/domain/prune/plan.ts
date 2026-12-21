import type { ShipnodeConfig } from '../../shared/types.js';
import { ENGINE_CONTAINER } from '../runtime/orange/engine.js';
import { getAccessoriesForServer, getAppsForServer } from '../servers.js';
import type { Discovery } from './discover.js';

export type PruneKind = 'app' | 'balancer' | 'accessory';
export type PruneOwnership = 'mine' | 'unmarked';

interface PruneItemBase {
  readonly kind: PruneKind;
  readonly name: string;
  readonly ownership: PruneOwnership;
}

export interface PruneAppItem extends PruneItemBase {
  readonly kind: 'app';
  readonly path: string;
  readonly processes: readonly string[];
}

export interface PruneBalancerItem extends PruneItemBase {
  readonly kind: 'balancer';
  readonly appName: string;
  readonly fileName: string;
}

export interface PruneAccessoryItem extends PruneItemBase {
  readonly kind: 'accessory';
  readonly containerName: string;
}

export type PruneItem = PruneAppItem | PruneBalancerItem | PruneAccessoryItem;

export interface SkippedItem {
  readonly kind: PruneKind;
  readonly name: string;
  readonly reason: string;
}

export interface PrunePlan {
  readonly remove: readonly PruneItem[];
  readonly unmarked: readonly PruneItem[];
  readonly skipped: readonly SkippedItem[];
}

type MarkerOwnership = 'mine' | 'other' | 'unmarked';

const SAFE_NAME = /^[A-Za-z0-9._-]+$/;

export function isSafeResourceName(name: string): boolean {
  return SAFE_NAME.test(name) && name !== '.' && name !== '..';
}

export function isSafeRemotePath(remotePath: string): boolean {
  return remotePath.startsWith('/') && remotePath !== '/' && !remotePath.includes('..');
}

function ownershipOf(marker: string | undefined, project: string | undefined): MarkerOwnership {
  if (marker === undefined || marker.length === 0) return 'unmarked';
  if (project === undefined) return 'other';
  return marker === project ? 'mine' : 'other';
}

export function planPrune(input: {
  readonly config: ShipnodeConfig;
  readonly serverName: string;
  readonly project: string | undefined;
  readonly found: Discovery;
  readonly includeUnmarked: boolean;
}): PrunePlan {
  const { config, serverName, project, found, includeUnmarked } = input;
  const remove: PruneItem[] = [];
  const unmarked: PruneItem[] = [];
  const skipped: SkippedItem[] = [];

  const place = (ownership: 'mine' | 'unmarked', item: PruneItem): void => {
    if (ownership === 'unmarked' && !includeUnmarked) {
      unmarked.push(item);
      return;
    }
    remove.push(item);
  };

  const configuredApps = new Set(getAppsForServer(config, serverName).map((app) => app.name));
  const remotePathSafe = isSafeRemotePath(config.remotePath);

  for (const app of found.apps) {
    if (configuredApps.has(app.name)) continue;
    const ownership = ownershipOf(app.project, project);
    if (ownership === 'other') continue;
    if (!isSafeResourceName(app.name)) {
      skipped.push({ kind: 'app', name: app.name, reason: 'unsafe name' });
      continue;
    }
    if (!remotePathSafe) {
      skipped.push({ kind: 'app', name: app.name, reason: 'unsafe remotePath' });
      continue;
    }
    if (app.systemdReferenced) {
      skipped.push({ kind: 'app', name: app.name, reason: 'a systemd unit still points at it' });
      continue;
    }

    const appPath = `${config.remotePath}/${app.name}`;
    const processes = found.pm2
      .filter((proc) =>
        proc.pmCwd !== undefined &&
        (proc.pmCwd === appPath || proc.pmCwd.startsWith(`${appPath}/`)),
      )
      .map((proc) => proc.name);
    const itemOwnership = ownership === 'unmarked' ? 'unmarked' : 'mine';
    place(itemOwnership, {
      kind: 'app',
      name: app.name,
      ownership: itemOwnership,
      path: appPath,
      processes,
    });
  }

  for (const balancer of found.balancers) {
    const configured = config.apps.some(
      (app) => app.name === balancer.appName && app.balancer?.on === serverName,
    );
    if (configured) continue;
    const ownership = ownershipOf(balancer.project, project);
    if (ownership === 'other') continue;
    if (!isSafeResourceName(balancer.appName) ||
      balancer.fileName !== `${balancer.appName}-balancer.caddy`) {
      skipped.push({ kind: 'balancer', name: balancer.fileName, reason: 'unsafe name' });
      continue;
    }
    const itemOwnership = ownership === 'unmarked' ? 'unmarked' : 'mine';
    place(itemOwnership, {
      kind: 'balancer',
      name: balancer.fileName,
      ownership: itemOwnership,
      appName: balancer.appName,
      fileName: balancer.fileName,
    });
  }

  const configuredAccessories = getAccessoriesForServer(config, serverName);
  for (const accessory of found.accessories) {
    const containerName = `shipnode-${accessory.name}`;
    if (containerName === ENGINE_CONTAINER) continue;
    if (Object.prototype.hasOwnProperty.call(configuredAccessories, accessory.name)) continue;
    const ownership = ownershipOf(accessory.project, project);
    if (ownership === 'other') continue;
    if (!isSafeResourceName(accessory.name)) {
      skipped.push({ kind: 'accessory', name: accessory.name, reason: 'unsafe name' });
      continue;
    }
    const itemOwnership = ownership === 'unmarked' ? 'unmarked' : 'mine';
    place(itemOwnership, {
      kind: 'accessory',
      name: accessory.name,
      ownership: itemOwnership,
      containerName,
    });
  }

  return { remove, unmarked, skipped };
}
