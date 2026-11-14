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
