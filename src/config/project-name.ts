import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'path';

function sanitize(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '-');
}

export function projectNameFrom(packageName: string | undefined, directory: string): string {
  if (packageName !== undefined) {
    const unscoped = packageName.replace(/^@[^/]+\//, '');
    const named = sanitize(unscoped);
    if (named.length > 0) {
      return named;
    }
  }
  const fromDirectory = sanitize(basename(directory));
  return fromDirectory.length > 0 ? fromDirectory : 'app';
}

export async function readProjectName(cwd: string): Promise<string> {
  try {
    const content = await readFile(resolve(cwd, 'package.json'), 'utf-8');
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed === 'object' && parsed !== null && 'name' in parsed) {
      const name = parsed.name;
      if (typeof name === 'string') {
        return projectNameFrom(name, cwd);
      }
    }
  } catch {
    // Missing or unreadable package.json falls back to the directory name.
  }
  return projectNameFrom(undefined, cwd);
}
