import type { SshConfig } from '../../shared/types.js';

/**
 * The `rsync -e` remote shell for a server. It carries the configured
 * `identityFile`, which rsync's own ssh would otherwise ignore: uploads then
 * only worked when the key happened to be in the agent or ~/.ssh/config.
 */
export function rsyncRemoteShell(ssh: Pick<SshConfig, 'port' | 'identityFile'>): string {
  const identity = ssh.identityFile ? ` -i '${ssh.identityFile.replace(/'/g, `'\\''`)}' -o IdentitiesOnly=yes` : '';
  return `ssh -p ${ssh.port ?? 22}${identity}`;
}

// From releases/<id>, reuse matching files without hard-linking mutable
// build inputs to the live release. Check content even for equal mtimes.
// Sibling app copy-dests are relative to the same release layout
// (<remotePath>/<app>/releases/<id>), so ../../../<sibling>/current resolves
// to the sibling's live release. Rsync ignores missing copy-dest dirs.
export function releaseCopyArgs(
  hasPreviousRelease = false,
  siblingApps: readonly string[] = [],
): string[] {
  const dirs = hasPreviousRelease ? ['../../current'] : [];
  for (const app of siblingApps.slice(0, 19)) {
    dirs.push(`../../../${app}/current`);
  }
  if (dirs.length === 0) {
    return [];
  }
  return ['--checksum', ...dirs.map((dir) => `--copy-dest=${dir}`)];
}
