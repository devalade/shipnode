import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * `~/.ssh/id_ed25519` → `/home/me/.ssh/id_ed25519`. A shell expands `~`; a
 * path written in a config file never passes through one, so Node saw a
 * directory literally named `~` and the key was reported missing.
 */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === '~') {
    return home;
  }
  if (path.startsWith('~/')) {
    return join(home, path.slice(2));
  }
  return path;
}
