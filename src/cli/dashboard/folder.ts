import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** What a deploy from this folder would send. */
export interface FolderState {
  branch: string;
  commit: string;
  subject: string;
  /** Changed and untracked files. A deploy uploads the folder, so they go too. */
  uncommitted: number;
}

export interface CommitInfo {
  subject: string;
  author: string;
}

/** The git side of the project folder. Every method answers null outside a repository. */
export interface Folder {
  state(): Promise<FolderState | null>;
  commit(id: string): Promise<CommitInfo | null>;
  /** Commits in the folder that `id` does not have. */
  commitsSince(id: string): Promise<number | null>;
}

/** Release records come from the server, so a commit is checked before it becomes an argument. */
const COMMIT = /^[0-9a-f]{4,40}$/;

export function gitFolder(cwd: string): Folder {
  const git = async (...args: string[]): Promise<string | null> => {
    try {
      return (await run('git', args, { cwd, timeout: 5000 })).stdout.trimEnd();
    } catch {
      return null;
    }
  };
  return {
    async state() {
      const [head, branch, status] = await Promise.all([
        git('log', '-1', '--format=%h%x1f%s'),
        git('rev-parse', '--abbrev-ref', 'HEAD'),
        git('status', '--porcelain', '--', '.'),
      ]);
      if (head === null) {
        return null;
      }
      const [commit = '', subject = ''] = head.split('\x1f');
      const uncommitted = status === null || status === '' ? 0 : status.split('\n').length;
      return { branch: branch ?? 'HEAD', commit, subject, uncommitted };
    },
    async commit(id) {
      const line = COMMIT.test(id) ? await git('log', '-1', '--format=%s%x1f%an', id) : null;
      if (line === null) {
        return null;
      }
      const [subject = '', author = ''] = line.split('\x1f');
      return { subject, author };
    },
    async commitsSince(id) {
      const count = COMMIT.test(id) ? await git('rev-list', '--count', `${id}..HEAD`) : null;
      return count === null ? null : Number(count);
    },
  };
}
