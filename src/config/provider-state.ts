import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Predicate } from 'effect';
import type { ProvidedServer } from '../domain/provider/contract.js';

export interface ProviderServer {
  name: string;
  /** The provider's id for the server, as text. */
  id: string;
  host: string;
  privateAddress?: string;
}

export interface ProviderState {
  version: 1;
  fleets: Record<string, ProviderServer[]>;
}

export const PROVIDER_STATE_PATH = '.shipnode/servers.json';

function invalid(reason: string): Error {
  return new Error(
    `${PROVIDER_STATE_PATH} is ${reason}. Rebuild it from the provider: shipnode scale <fleet> --sync`,
  );
}

/** Ids were numbers in files written before ADR 0024; they are read as text. */
function parseId(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined;
}

function parseServer(value: unknown): ProviderServer | undefined {
  if (!Predicate.isObject(value)) {
    return undefined;
  }
  const id = parseId(value.id);
  if (typeof value.name !== 'string' || id === undefined || typeof value.host !== 'string') {
    return undefined;
  }
  if (value.privateAddress === undefined) {
    return { name: value.name, id, host: value.host };
  }
  if (typeof value.privateAddress !== 'string') {
    return undefined;
  }
  return { name: value.name, id, host: value.host, privateAddress: value.privateAddress };
}

function parseState(value: unknown): ProviderState | undefined {
  if (!Predicate.isObject(value) || value.version !== 1 || !Predicate.isObject(value.fleets)) {
    return undefined;
  }
  const fleets: Record<string, ProviderServer[]> = {};
  for (const [name, list] of Object.entries(value.fleets)) {
    if (!Array.isArray(list)) {
      return undefined;
    }
    const servers: ProviderServer[] = [];
    for (const entry of list) {
      const server = parseServer(entry);
      if (server === undefined) {
        return undefined;
      }
      servers.push(server);
    }
    fleets[name] = servers;
  }
  return { version: 1, fleets };
}

function byName(a: { name: string }, b: { name: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** The local copy of the servers the provider provides. A missing file is an empty state. */
export async function readProviderState(cwd: string): Promise<ProviderState> {
  let text: string;
  try {
    text = await readFile(join(cwd, PROVIDER_STATE_PATH), 'utf8');
  } catch (error) {
    if (Predicate.isObject(error) && error.code === 'ENOENT') {
      return { version: 1, fleets: {} };
    }
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw invalid('not valid JSON');
  }
  const state = parseState(json);
  if (state === undefined) {
    throw invalid('not in the expected shape');
  }
  return state;
}

/** Write the state atomically, with fleets and servers in a stable order. */
export async function writeProviderState(cwd: string, state: ProviderState): Promise<void> {
  const target = join(cwd, PROVIDER_STATE_PATH);
  const dir = join(cwd, '.shipnode');
  await mkdir(dir, { recursive: true });
  const fleets: Record<string, ProviderServer[]> = {};
  for (const name of Object.keys(state.fleets).sort()) {
    fleets[name] = [...(state.fleets[name] ?? [])].sort(byName);
  }
  const temp = join(dir, `servers.json.${process.pid}.tmp`);
  await writeFile(temp, `${JSON.stringify({ version: 1, fleets }, null, 2)}\n`, 'utf8');
  await rename(temp, target);
}

/** A copy of `state` with `fleet` set to `servers`; an empty list removes the fleet. */
export function withFleet(state: ProviderState, fleet: string, servers: ProviderServer[]): ProviderState {
  const fleets: Record<string, ProviderServer[]> = {};
  for (const [name, list] of Object.entries(state.fleets)) {
    if (name !== fleet) {
      fleets[name] = list.map((server) => ({ ...server }));
    }
  }
  if (servers.length > 0) {
    fleets[fleet] = servers.map((server) => ({ ...server }));
  }
  return { version: 1, fleets };
}

/** What the config needs from the provider's list: the public address and the private one. */
export function stateFromServers(servers: ProvidedServer[]): ProviderServer[] {
  const result: ProviderServer[] = [];
  for (const server of servers) {
    if (server.host === undefined) {
      continue;
    }
    result.push({
      name: server.name,
      id: server.id,
      host: server.host,
      ...(server.privateAddress === undefined ? {} : { privateAddress: server.privateAddress }),
    });
  }
  return result;
}
