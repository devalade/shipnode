/** The forms the release runner reads (`domain/deploy/dotenv.ts`), so both agree on what a file says. */
const ENTRY = /(?:^|\n)\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^\n]*)/g;

export function parseEnvironment(content: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const [, name, raw] of content.replace(/^\uFEFF/, '').matchAll(ENTRY)) {
    const value = raw.trim();
    const quoted = /^(['"`])([\s\S]*)\1$/.exec(value);
    values.set(name, quoted === null ? value.replace(/\s+#.*$/, '').trim() : quoted[2]);
  }
  return values;
}

/**
 * `new`: only in the folder. `changed`: another value on a server.
 * `server-only`: an upload would remove it, because it replaces the whole file.
 */
export type VariableState = 'same' | 'changed' | 'new' | 'server-only' | 'unknown';

export interface Variable {
  name: string;
  state: VariableState;
}

const ORDER: readonly VariableState[] = ['server-only', 'changed', 'new', 'unknown', 'same'];

/** The folder's variables against those of every server that answered. Values are compared, never returned. */
export function compareEnvironment(
  local: ReadonlyMap<string, string>,
  servers: readonly ReadonlyMap<string, string>[],
): Variable[] {
  const names = new Set([...local.keys(), ...servers.flatMap((server) => [...server.keys()])]);
  const stateOf = (name: string): VariableState => {
    if (servers.length === 0) {
      return 'unknown';
    }
    if (!local.has(name)) {
      return 'server-only';
    }
    if (servers.every((server) => !server.has(name))) {
      return 'new';
    }
    return servers.every((server) => server.get(name) === local.get(name)) ? 'same' : 'changed';
  };
  return [...names]
    .map((name) => ({ name, state: stateOf(name) }))
    .sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || a.name.localeCompare(b.name));
}
