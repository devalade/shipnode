import { execa } from 'execa';
import type { SshConfig } from '../../shared/types.js';
import type { FileTransport, SyncRequest, SyncResult } from '../../domain/remote/transport.js';
import { hostForRsync } from '../../domain/validation/ip.js';

/**
 * The `rsync -e` remote shell for a server. It carries the configured
 * `identityFile`, which rsync's own ssh would otherwise ignore: uploads then
 * only worked when the key happened to be in the agent or ~/.ssh/config.
 */
export function rsyncRemoteShell(ssh: Pick<SshConfig, 'port' | 'identityFile' | 'knownHostsFile'>): string {
  const identity = ssh.identityFile ? ` -i '${ssh.identityFile.replace(/'/g, `'\\''`)}' -o IdentitiesOnly=yes` : '';
  return `ssh -p ${ssh.port ?? 22}${identity}${knownHostsOption(ssh.knownHostsFile)}`;
}

/**
 * Trust the project's own `known_hosts` as well as the user's. Without it the
 * first upload to a server `scale` just created stops with "Host key
 * verification failed": nobody has logged in to that server before. The
 * user's files stay in the list, so every other server behaves as before.
 */
function knownHostsOption(file: string | undefined): string {
  if (file === undefined || /["\n]/.test(file)) {
    return '';
  }
  const value = `UserKnownHostsFile="${file}" ~/.ssh/known_hosts ~/.ssh/known_hosts2`;
  return ` -o '${value.replace(/'/g, `'\\''`)}'`;
}

type RsyncTarget = Pick<SshConfig, 'host' | 'user' | 'port' | 'identityFile' | 'knownHostsFile'>;

/** Real file uploads over rsync/SSH. */
export class RsyncTransport implements FileTransport {
  /**
   * `quiet` uploads without the file list and progress a `stream` request
   * shows. A failed upload still reports rsync's error. See ADR-0033.
   */
  constructor(private readonly ssh: RsyncTarget, private readonly settings: { quiet?: boolean } = {}) {}

  async sync(wanted: SyncRequest): Promise<SyncResult> {
    const request: SyncRequest =
      this.settings.quiet === true && wanted.stream === true ? { ...wanted, stream: false, verbose: false } : wanted;
    const args = this.buildArgs(request);
    const options: { cwd?: string; stdio?: 'inherit' } = {};
    if (request.cwd !== undefined) options.cwd = request.cwd;
    if (request.stream) options.stdio = 'inherit';

    const result = await execa('rsync', args, options);
    return { stdout: result.stdout ?? '' };
  }

  private buildArgs(request: SyncRequest): string[] {
    const verbose = request.verbose ?? true;
    const compress = request.compress ?? true;
    const args: string[] = [`-a${verbose ? 'v' : ''}${compress ? 'z' : ''}`];

    if (request.stream) args.push('--progress');
    if (request.checksum) args.push('--checksum');
    for (const dir of request.copyDests ?? []) args.push(`--copy-dest=${dir}`);
    if (request.delete) args.push('--delete');
    if (request.relative) args.push('-R');
    if (request.dryRun) args.push('--dry-run');
    if (request.itemize) args.push('--itemize-changes');
    if (request.outFormat !== undefined) args.push(`--out-format=${request.outFormat}`);

    args.push('-e', rsyncRemoteShell(this.ssh));
    for (const exclude of request.excludes ?? []) args.push('--exclude', exclude);
    if (request.excludeFrom !== undefined) args.push('--exclude-from', request.excludeFrom);
    if (request.recursive) args.push('-r');
    if (request.filesFrom !== undefined) args.push('--files-from', request.filesFrom);

    args.push(...request.sources);
    args.push(`${this.ssh.user}@${hostForRsync(this.ssh.host)}:${request.destination}`);
    return args;
  }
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
