/**
 * A seam for uploading files to a server.
 *
 * Strategies describe what to transfer; the implementation owns the wire
 * details (rsync flags, SSH remote shell, execa). Tests inject a fake transport
 * so a deploy needs no local rsync binary.
 */
export interface SyncRequest {
  /** Local paths to upload. A trailing slash on a directory syncs its contents. */
  sources: string[];
  /**
   * Remote directory on the server, as an absolute path. A trailing slash
   * preserves rsync's directory-contents semantics.
   */
  destination: string;
  cwd?: string;
  excludes?: string[];
  excludeFrom?: string;
  /** Passed verbatim as `--copy-dest=<dir>`; relative or absolute. */
  copyDests?: string[];
  checksum?: boolean;
  delete?: boolean;
  /** rsync `-R`: recreate the source paths relative to `cwd` on the remote. */
  relative?: boolean;
  dryRun?: boolean;
  itemize?: boolean;
  /** Inherit stdio and show `--progress` for interactive deploys. */
  stream?: boolean;
  /** rsync `--out-format=<value>`, for callers that parse transferred paths. */
  outFormat?: string;
  /** rsync `--files-from=<path>`: explicit file list instead of a tree scan. */
  filesFrom?: string;
  /** rsync `-r`; `--files-from` cancels the recursion implied by `-a`. */
  recursive?: boolean;
  /** Emit `-v` (default true). */
  verbose?: boolean;
  /** Emit `-z` (default true). */
  compress?: boolean;
}

export interface SyncResult {
  stdout: string;
}

export interface FileTransport {
  sync(request: SyncRequest): Promise<SyncResult>;
}
