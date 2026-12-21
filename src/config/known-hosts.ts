import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Predicate } from 'effect';

/**
 * The SSH host keys of the servers `shipnode scale` created, in OpenSSH
 * `known_hosts` format. Nobody has ever logged in to a server a provider just
 * created, so its key is in no `~/.ssh/known_hosts` and the system `ssh` that
 * rsync runs refuses it. `scale` records the key on first contact and the
 * uploads read this file next to the user's own. See ADR 0025.
 */
export const KNOWN_HOSTS_PATH = '.shipnode/known_hosts';

/** One `known_hosts` line for a raw SSH public key blob: `host type base64`. */
export function knownHostsLine(host: string, key: Buffer): string {
  if (key.length < 4) {
    throw new Error(`the host key of ${host} is not an SSH public key`);
  }
  const length = key.readUInt32BE(0);
  const type = key.subarray(4, 4 + length).toString('ascii');
  if (length === 0 || key.length < 4 + length || !/^[a-z0-9@.-]+$/.test(type)) {
    throw new Error(`the host key of ${host} is not an SSH public key`);
  }
  return `${host} ${type} ${key.toString('base64')}`;
}

function hostOf(line: string): string {
  return line.trim().split(/\s+/)[0] ?? '';
}

function lines(text: string): string[] {
  return text.split('\n').filter((line) => line.trim() !== '');
}

function render(entries: string[]): string {
  return entries.length === 0 ? '' : `${entries.join('\n')}\n`;
}

/** The file with `line` as the only entry for `host`: a reused address never keeps an old key. */
export function withHostKey(text: string, host: string, line: string): string {
  return render([...lines(text).filter((entry) => hostOf(entry) !== host), line]);
}

/** The file without the entries of hosts that are no longer servers of the project. */
export function onlyHosts(text: string, hosts: ReadonlySet<string>): string {
  return render(lines(text).filter((entry) => hosts.has(hostOf(entry))));
}

async function read(cwd: string): Promise<string | undefined> {
  try {
    return await readFile(join(cwd, KNOWN_HOSTS_PATH), 'utf8');
  } catch (error) {
    if (Predicate.isObject(error) && error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

async function write(cwd: string, text: string): Promise<void> {
  const target = join(cwd, KNOWN_HOSTS_PATH);
  await mkdir(join(cwd, '.shipnode'), { recursive: true });
  const temporary = `${target}.tmp`;
  await writeFile(temporary, text, 'utf8');
  await rename(temporary, target);
}

/** Record the key a new server presented on first contact, replacing any entry for that address. */
export async function recordHostKey(cwd: string, host: string, key: Buffer): Promise<void> {
  const text = (await read(cwd)) ?? '';
  await write(cwd, withHostKey(text, host, knownHostsLine(host, key)));
}

/** Drop the keys of addresses that are no longer in the state file. A missing file stays missing. */
export async function pruneHostKeys(cwd: string, hosts: ReadonlySet<string>): Promise<void> {
  const text = await read(cwd);
  if (text === undefined) {
    return;
  }
  const kept = onlyHosts(text, hosts);
  if (kept !== text) {
    await write(cwd, kept);
  }
}
