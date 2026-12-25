import type { RemoteExecutor } from '../domain/remote/executor.js';
import type { ShipnodeConfig, SshConfig } from '../shared/types.js';
import { UNRESOLVED_SECRET } from '../shared/secrets.js';
import { compileComposition, importConfigModule, loadConfig } from '../config/loader.js';
import { isComposition } from '../compose/compile.js';
import { readProviderState } from '../config/provider-state.js';
import { SshConnection } from '../infrastructure/ssh/connection.js';
import { ui } from '../cli/ui.js';

const SECRET_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const SECRET_VALUE_PATTERN = /^[0-9a-f]{48}$/;

export function secretFetchCommand(name: string): string {
  if (!SECRET_NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid secret name '${name}': only letters, digits, underscores and dashes are allowed.`,
    );
  }
  return `sudo sh -c 'umask 077; d=/etc/shipnode/secrets; f="$d/${name}"; mkdir -p "$d"; [ -s "$f" ] || head -c 24 /dev/urandom | od -An -tx1 | tr -d " \\n" > "$f"; cat "$f"'`;
}

/** Read a secret without creating it. Prints nothing when it does not exist. */
export function secretReadCommand(name: string): string {
  if (!SECRET_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid secret name '${name}'.`);
  }
  return `sudo sh -c 'f="/etc/shipnode/secrets/${name}"; [ -s "$f" ] && cat "$f" || true'`;
}

/** Store a secret another server generated. */
export function secretWriteCommand(name: string, value: string): string {
  if (!SECRET_NAME_PATTERN.test(name) || !SECRET_VALUE_PATTERN.test(value)) {
    throw new Error(`Invalid secret '${name}'.`);
  }
  return `sudo sh -c 'umask 077; d=/etc/shipnode/secrets; mkdir -p "$d"; printf %s ${value} > "$d/${name}"'`;
}

export interface PendingSecret {
  accessory: string;
  server: string;
  /** The other servers of a replicated database: each holds a copy of the same secret. */
  peers?: string[];
}

export function pendingGeneratedSecrets(
  config: ShipnodeConfig,
): PendingSecret[] {
  const pending: PendingSecret[] = [];
  const serverNames = Object.keys(config.servers);
  for (const [name, accessory] of Object.entries(config.accessories ?? {})) {
    const password = accessory.env?.['POSTGRES_PASSWORD'];
    const redisPassword = accessory.env?.['REDISCLI_AUTH'];
    if (password !== UNRESOLVED_SECRET && redisPassword !== UNRESOLVED_SECRET) {
      continue;
    }
    let server = accessory.on;
    if (server === undefined && serverNames.length === 1) {
      server = serverNames[0];
    }
    if (server === undefined) {
      throw new Error(
        `Accessory '${name}' has a generated secret but does not say which server holds it.`,
      );
    }
    if (accessory.cluster !== undefined) {
      // Every node shares the first node's secret; it is read once, for all.
      if (accessory.cluster.first) {
        const peers = accessory.cluster.peers.flatMap((peer) => {
          const on = config.accessories?.[peer]?.on;
          return on === undefined ? [] : [on];
        });
        pending.push({ accessory: name, server, peers });
      }
      continue;
    }
    pending.push({ accessory: name, server });
  }
  return pending;
}

export async function resolveGeneratedSecrets(
  config: ShipnodeConfig,
  connect: (ssh: SshConfig, options?: { quick?: boolean }) => Promise<{ executor: RemoteExecutor; close: () => void }>,
): Promise<Record<string, string>> {
  const pending = pendingGeneratedSecrets(config);
  const byServer = new Map<string, string[]>();
  const passwords: Record<string, string> = {};
  for (const entry of pending) {
    if (entry.peers !== undefined) {
      passwords[entry.accessory] = await resolveSharedSecret(config, entry.accessory, [entry.server, ...entry.peers], connect);
      continue;
    }
    const existing = byServer.get(entry.server);
    if (existing === undefined) {
      byServer.set(entry.server, [entry.accessory]);
    } else {
      existing.push(entry.accessory);
    }
  }

  for (const [server, names] of byServer) {
    const sshConfig = config.servers[server];
    if (sshConfig === undefined) {
      throw new Error(`Server '${server}' has no SSH configuration for its generated secrets.`);
    }
    ui.step(`Reading generated secrets from ${server}`);
    const connection = await connect(sshConfig);
    try {
      for (const name of names) {
        const command = secretFetchCommand(name);
        const result = await connection.executor.exec(command);
        if (result.exitCode !== 0) {
          const detail = (result.stderr || result.stdout).trim();
          throw new Error(
            `Could not read the generated secret for accessory '${name}' on server '${server}': ` +
            `${detail === '' ? `command exited with code ${result.exitCode}` : detail}`,
          );
        }
        const value = result.stdout.trim();
        if (!SECRET_VALUE_PATTERN.test(value)) {
          throw new Error(
            `The generated secret for accessory '${name}' on server '${server}' is not 48 lowercase hex characters.`,
          );
        }
        passwords[name] = value;
      }
    } finally {
      connection.close();
    }
  }
  return passwords;
}

/**
 * The secret of a replicated database lives on each of its servers, so losing
 * one server does not lose the password. It is created only when every server
 * answers and none has it: otherwise a server that is down might hold it.
 */
async function resolveSharedSecret(
  config: ShipnodeConfig,
  name: string,
  servers: readonly string[],
  connect: (ssh: SshConfig, options?: { quick?: boolean }) => Promise<{ executor: RemoteExecutor; close: () => void }>,
): Promise<string> {
  ui.step(`Reading generated secrets from ${servers.join(', ')}`);
  const held = new Map<string, string>();
  const open: Array<{ server: string; executor: RemoteExecutor; close: () => void }> = [];
  try {
    for (const server of servers) {
      const sshConfig = config.servers[server];
      if (sshConfig === undefined) {
        throw new Error(`Server '${server}' has no SSH configuration for its generated secrets.`);
      }
      try {
        // One of the two may be down: do not wait long for it.
        const connection = await connect(sshConfig, { quick: true });
        open.push({ server, ...connection });
        const result = await connection.executor.exec(secretReadCommand(name));
        held.set(server, result.exitCode === 0 ? result.stdout.trim() : '');
      } catch {
        // Down or unreachable: the other server may still hold the secret.
      }
    }
    let value = [...held.values()].find((candidate) => SECRET_VALUE_PATTERN.test(candidate));
    if (value === undefined) {
      const [first] = open;
      if (open.length < servers.length || first === undefined) {
        const missing = servers.filter((server) => !held.has(server));
        throw new Error(
          `Could not read the generated secret for '${name}': ${missing.join(', ')} cannot be reached and the other server does not hold it.`,
        );
      }
      const created = await first.executor.exec(secretFetchCommand(name));
      value = created.stdout.trim();
      if (created.exitCode !== 0 || !SECRET_VALUE_PATTERN.test(value)) {
        throw new Error(`Could not create the generated secret for '${name}' on server '${first.server}'.`);
      }
      held.set(first.server, value);
    }
    for (const connection of open) {
      if (held.get(connection.server) !== value) {
        await connection.executor.exec(secretWriteCommand(name, value));
      }
    }
    return value;
  } finally {
    for (const connection of open) {
      connection.close();
    }
  }
}

async function sshConnect(
  ssh: SshConfig,
  options?: { quick?: boolean },
): Promise<{ executor: RemoteExecutor; close: () => void }> {
  const connection = new SshConnection();
  await connection.connect(ssh, options);
  return { executor: connection, close: () => connection.disconnect() };
}

async function resolveConfig(cwd: string, configPath?: string): Promise<ShipnodeConfig> {
  const raw = await importConfigModule(cwd, configPath);
  if (!isComposition(raw)) {
    return loadConfig(cwd, configPath);
  }
  const first = await compileComposition(raw, cwd, { secrets: 'required' });
  const pending = pendingGeneratedSecrets(first);
  if (pending.length === 0) {
    return first;
  }
  const passwords = await resolveGeneratedSecrets(first, sshConnect);
  return compileComposition(raw, cwd, { secrets: 'required', passwords });
}

const resolvedConfigCache = new Map<string, Promise<ShipnodeConfig>>();

export async function loadResolvedConfig(cwd: string, configPath?: string): Promise<ShipnodeConfig> {
  // `scale` rewrites the provider state and deploys again in the same process.
  const providerState = JSON.stringify(await readProviderState(cwd));
  const key = `${cwd}\0${configPath ?? ''}\0${providerState}`;
  const cached = resolvedConfigCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const pending = resolveConfig(cwd, configPath).catch((error: unknown): never => {
    resolvedConfigCache.delete(key);
    throw error;
  });
  resolvedConfigCache.set(key, pending);
  return pending;
}
