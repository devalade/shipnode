import type { RemoteExecutor } from '../domain/remote/executor.js';
import type { ShipnodeConfig, SshConfig } from '../shared/types.js';
import { UNRESOLVED_SECRET } from '../shared/secrets.js';
import { importConfigModule, loadConfig } from '../config/loader.js';
import { isComposition, runCompose } from '../compose/compile.js';
import { readProjectName } from '../config/project-name.js';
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

export function pendingGeneratedSecrets(
  config: ShipnodeConfig,
): Array<{ accessory: string; server: string }> {
  const pending: Array<{ accessory: string; server: string }> = [];
  const serverNames = Object.keys(config.servers);
  for (const [name, accessory] of Object.entries(config.accessories ?? {})) {
    if (accessory.env?.['POSTGRES_PASSWORD'] !== UNRESOLVED_SECRET) {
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
    pending.push({ accessory: name, server });
  }
  return pending;
}

export async function resolveGeneratedSecrets(
  config: ShipnodeConfig,
  connect: (ssh: SshConfig) => Promise<{ executor: RemoteExecutor; close: () => void }>,
): Promise<Record<string, string>> {
  const pending = pendingGeneratedSecrets(config);
  const byServer = new Map<string, string[]>();
  for (const entry of pending) {
    const existing = byServer.get(entry.server);
    if (existing === undefined) {
      byServer.set(entry.server, [entry.accessory]);
    } else {
      existing.push(entry.accessory);
    }
  }

  const passwords: Record<string, string> = {};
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

async function sshConnect(
  ssh: SshConfig,
): Promise<{ executor: RemoteExecutor; close: () => void }> {
  const connection = new SshConnection();
  await connection.connect(ssh);
  return { executor: connection, close: () => connection.disconnect() };
}

async function resolveConfig(cwd: string, configPath?: string): Promise<ShipnodeConfig> {
  const raw = await importConfigModule(cwd, configPath);
  if (!isComposition(raw)) {
    return loadConfig(cwd, configPath);
  }
  const projectName = await readProjectName(cwd);
  const defaultRemotePath = '/var/www/' + projectName;
  const providerServers = (await readProviderState(cwd)).fleets;
  const first = runCompose(raw, { secrets: 'required', defaultRemotePath, providerServers });
  const pending = pendingGeneratedSecrets(first);
  if (pending.length === 0) {
    return first.project === undefined ? { ...first, project: projectName } : first;
  }
  const passwords = await resolveGeneratedSecrets(first, sshConnect);
  const resolved = runCompose(raw, {
    secrets: 'required',
    passwords,
    defaultRemotePath,
    providerServers,
  });
  return resolved.project === undefined ? { ...resolved, project: projectName } : resolved;
}

const resolvedConfigCache = new Map<string, Promise<ShipnodeConfig>>();

export function loadResolvedConfig(cwd: string, configPath?: string): Promise<ShipnodeConfig> {
  const key = `${cwd}\0${configPath ?? ''}`;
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
