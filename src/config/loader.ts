import { fileURLToPath } from 'node:url';
import { resolve } from 'path';
import { readFile } from 'node:fs/promises';
import { pathExists } from 'fs-extra';
import { createJiti } from 'jiti';
import type { ShipnodeConfig } from '../shared/types.js';
import { assembleConfig } from './assembly.js';
import { ConfigError } from '../shared/errors.js';
import type { ShipnodeBuilder } from './builder.js';
import { isComposition, runCompose, type Composition } from '../compose/compile.js';
import { listProviderFleets, type ProviderFleet } from '../compose/provider-fleets.js';
import { KNOWN_HOSTS_PATH } from './known-hosts.js';
import { readProviderState } from './provider-state.js';
import { readProjectName } from './project-name.js';
import type { SecretsMode } from '../shared/secrets.js';

async function loadEnvIntoProcess(envFilePath: string): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(envFilePath, 'utf-8');
  } catch {
    return;
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

async function detectEnvFile(configFile: string, cwd: string): Promise<string> {
  try {
    const content = await readFile(configFile, 'utf-8');
    // The regex also matches the composition `.envFile('...')` method of the same name.
    const match = content.match(/\.envFile\(\s*['"`]([^'"`]+)['"`]\s*\)/);
    return resolve(cwd, match ? match[1] : '.env');
  } catch {
    return resolve(cwd, '.env');
  }
}

export async function importConfigModule(cwd: string, configPath?: string): Promise<unknown> {
  // Resolve against the user's cwd so `--config ./shipnode.frontend.config.ts`
  // works the same as `--config shipnode.frontend.config.ts`. Without this,
  // jiti's anchor is shipnode's own dist/ dir and relative paths blow up with
  // "Cannot find module". `resolve()` returns absolute paths unchanged.
  const file = configPath ? resolve(cwd, configPath) : resolve(cwd, 'shipnode.config.ts');
  await loadEnvIntoProcess(await detectEnvFile(file, cwd));

  const exists = await pathExists(file);
  if (!exists) {
    throw new ConfigError(
      `shipnode.config.ts not found at ${file}.\nRun \`shipnode init\` to create one.`
    );
  }

  // A global CLI install is outside the project's module search path.
  const packageName = '@devalade/shipnode';
  const local = createJiti(file).esmResolve(packageName, { try: true });
  const jiti = createJiti(import.meta.url, {
    interopDefault: true,
    alias: local ? {} : { [packageName]: fileURLToPath(new URL('../index.js', import.meta.url)) },
  });
  const mod = await jiti.import(file);

  return (mod as { default?: unknown }).default ?? mod;
}

/** The fleets with a provider that a config declares, read without compiling it. */
export async function loadProviderFleets(cwd: string, configPath?: string): Promise<ProviderFleet[]> {
  const raw = await importConfigModule(cwd, configPath);
  return isComposition(raw) ? listProviderFleets(raw) : [];
}

/** Compile a composition with the project name and provider servers of `cwd`. */
export async function compileComposition(
  raw: Composition,
  cwd: string,
  options: { secrets: SecretsMode; passwords?: Readonly<Record<string, string>> },
): Promise<ShipnodeConfig> {
  const project = await readProjectName(cwd);
  const providerServers = (await readProviderState(cwd)).fleets;
  const config = runCompose(raw, {
    ...options,
    defaultRemotePath: '/var/www/' + project,
    providerServers,
  });
  // Uploads to a server a provider created trust the key `scale` recorded for it.
  const knownHostsFile = resolve(cwd, KNOWN_HOSTS_PATH);
  for (const created of Object.values(providerServers).flat()) {
    const entry = config.servers?.[created.name];
    if (entry !== undefined) {
      entry.knownHostsFile = knownHostsFile;
    }
  }
  return config.project === undefined ? { ...config, project } : config;
}

export async function loadConfig(
  cwd: string,
  configPath?: string,
  options: { secrets?: SecretsMode } = {},
): Promise<ShipnodeConfig> {
  const raw = await importConfigModule(cwd, configPath);

  let config: ShipnodeConfig;
  if (isComposition(raw)) {
    config = await compileComposition(raw, cwd, { secrets: options.secrets ?? 'required' });
  } else if (raw && typeof raw === 'object' && 'build' in raw && typeof (raw as ShipnodeBuilder).build === 'function') {
    config = (raw as ShipnodeBuilder).build();
  } else {
    config = assembleConfig(raw as Partial<ShipnodeConfig>);
  }

  if (config.project !== undefined) {
    return config;
  }
  return { ...config, project: await readProjectName(cwd) };
}
