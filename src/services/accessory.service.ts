import { createHash } from 'node:crypto';
import { Result, type Result as ResultType } from 'better-result';
import type { AccessoryConfig, RegistryConfig, ShipnodeConfig } from '../shared/types.js';
import type { RemoteExecutor } from '../domain/remote/executor.js';
import { MissingAccessoryHealthCheckError, type AccessoryCommandError } from '../shared/result-errors.js';
import { containsUnresolvedSecret } from '../shared/secrets.js';
import { PROJECT_LABEL, isSafeProjectName } from '../shared/ownership.js';
import { postgresTuning } from './postgres-tuning.js';

/** Docker label that holds a hash of everything the container was started with. */
export const SPEC_LABEL = 'shipnode.spec';

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\"'\"'")}'`;
}

function registryLoginCommand(registry: RegistryConfig): string {
  return `. ~/.shipnode/secrets.env 2>/dev/null || true; ` +
    `if [ -z "$${registry.passwordEnv}" ]; then echo "Registry password env ${registry.passwordEnv} is not set on the remote host" >&2; exit 1; fi; ` +
    `printf '%s' "$${registry.passwordEnv}" | sudo docker login ${shellQuote(registry.server)} ` +
    `--username ${shellQuote(registry.username)} --password-stdin`;
}

function arrayOf(value: string | string[] | undefined): string[] {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function namedVolumeFromMount(mount: string): string | undefined {
  const [source] = mount.split(':');
  if (!source) return undefined;
  if (source.startsWith('/') || source.startsWith('.') || source.startsWith('~')) return undefined;
  return source;
}

/** Prefer `directories`; fall back to Compose-style `volumes`. */
export function accessoryMounts(accessory: AccessoryConfig): string[] {
  return accessory.directories ?? accessory.volumes ?? [];
}

export function buildAccessoryRunCommand(
  name: string,
  accessory: AccessoryConfig,
  workspaceRegistry?: RegistryConfig,
  project?: string,
): string {
  const mounts = accessoryMounts(accessory);
  const ports = arrayOf(accessory.port).map((port) => `-p ${shellQuote(port)}`);
  const volumes = mounts.map((dir) => `-v ${shellQuote(dir)}`);
  const networks = (accessory.networks ?? []).map((network) => `--network ${shellQuote(network)}`);
  const env = Object.entries(accessory.env ?? {}).map(([key, value]) => `-e ${shellQuote(`${key}=${value}`)}`);
  const labels = Object.entries(accessory.labels ?? {}).map(([key, value]) => `--label ${shellQuote(`${key}=${value}`)}`);
  const resources = [
    accessory.resources?.memory ? `--memory ${shellQuote(accessory.resources.memory)}` : undefined,
    accessory.resources?.memoryReservation ? `--memory-reservation ${shellQuote(accessory.resources.memoryReservation)}` : undefined,
    accessory.resources?.cpus ? `--cpus ${shellQuote(accessory.resources.cpus)}` : undefined,
  ].flatMap((arg) => arg === undefined ? [] : [arg]);
  const stopTimeout = accessory.stopTimeout === undefined ? [] : [`--stop-timeout ${accessory.stopTimeout}`];
  const args = [
    ...ports,
    ...volumes,
    ...networks,
    ...env,
    ...labels,
    ...resources,
    ...stopTimeout,
  ].join(' ');
  const containerName = `shipnode-${name}`;
  const registry = accessory.registry ?? workspaceRegistry;
  const login = registry ? `${registryLoginCommand(registry)} && ` : '';
  const namedVolumes = mounts.flatMap((mount) => {
    const volume = namedVolumeFromMount(mount);
    return volume === undefined ? [] : [volume];
  });
  const volumeSetup = namedVolumes.map((volume) =>
    `sudo docker volume inspect ${shellQuote(volume)} >/dev/null 2>&1 || sudo docker volume create ${shellQuote(volume)} >/dev/null; `,
  );
  const networkSetup = (accessory.networks ?? []).map((network) =>
    `sudo docker network inspect ${shellQuote(network)} >/dev/null 2>&1 || sudo docker network create ${shellQuote(network)} >/dev/null; `,
  );
  const command = arrayOf(accessory.command).map(shellQuote).join(' ');
  const projectLabel = project !== undefined && isSafeProjectName(project)
    ? `--label ${shellQuote(`${PROJECT_LABEL}=${project}`)} `
    : '';
  const imageMajor = /^postgres:(\d+)/.exec(accessory.image)?.[1];
  const tuning = accessory.postgresTuning === undefined
    ? undefined
    : postgresTuning(accessory.postgresTuning, imageMajor === undefined ? undefined : Number.parseInt(imageMajor, 10));
  const image = shellQuote(accessory.image);
  const container = shellQuote(containerName);

  // Everything the container is started with, except the spec label itself.
  const run = (specLabel: string): string => [
    `sudo docker run -d --restart ${shellQuote(accessory.restart ?? 'unless-stopped')} --name ${container} ${projectLabel}`,
    specLabel,
    args ? `${args} ` : '',
    tuning === undefined ? '' : `${tuning.dockerArgs} `,
    image,
    command ? ` ${command}` : '',
    tuning === undefined ? '' : ` ${tuning.serverArgs}`,
  ].join('');
  const hash = createHash('sha256').update(run('')).digest('hex').slice(0, 16);
  // A tuned container also depends on the server's size, read when this runs.
  const spec = tuning === undefined ? hash : `${hash}${tuning.specSuffix}`;

  // The container is replaced only when its image or its settings changed.
  // Otherwise a database would restart, and drop every connection, on each deploy.
  const running = `$(sudo docker inspect -f '{{index .Config.Labels "${SPEC_LABEL}"}} {{.State.Running}} {{.Image}}' ${container} 2>/dev/null)`;
  const wanted = `"$spec true $(sudo docker image inspect -f '{{.Id}}' ${image} 2>/dev/null)"`;

  return [
    login,
    ...volumeSetup,
    ...networkSetup,
    `sudo docker pull ${image} && { `,
    tuning === undefined ? '' : tuning.preamble,
    `spec="${spec}"; `,
    `if [ "${running}" = ${wanted} ]; then `,
    `echo ${shellQuote(`${containerName} is unchanged, left running`)}; `,
    `else `,
    `sudo docker rm -f ${container} >/dev/null 2>&1 || true; `,
    run(`--label "${SPEC_LABEL}=$spec" `),
    `; fi; }`,
  ].join('');
}

export function getAccessoryContainerName(name: string): string {
  return `shipnode-${name}`;
}

/**
 * Try the health check for up to a minute. The container was started a moment
 * ago, and a database that creates its files for the first time needs a few
 * seconds. The first success counts; a failure shows the output of the last try.
 */
export function waitForHealthCommand(name: string, command: string): string {
  const check = `sudo docker exec ${shellQuote(getAccessoryContainerName(name))} sh -lc ${shellQuote(command)}`;
  return `ok=; for i in $(seq 1 30); do out=$(${check} 2>&1) && ok=1 && break; sleep 2; done; [ -n "$ok" ] || { echo "$out" >&2; false; }`;
}

export class AccessoryService {
  constructor(
    private executor: RemoteExecutor,
    private config: ShipnodeConfig,
    /**
     * DOCKER-USER rules that limit this server's published accessory ports to
     * the servers that consume them. Applied right after the containers start,
     * so a database another server reaches is never left open to everyone.
     */
    private firewallScript?: string,
  ) {}

  async ensureAll(): Promise<void> {
    for (const [name, accessory] of Object.entries(this.config.accessories ?? {})) {
      const hasUnresolvedSecret = Object.values(accessory.env ?? {}).some((value) =>
        containsUnresolvedSecret(value),
      );
      if (hasUnresolvedSecret) {
        throw new Error(`Accessory '${name}' has an unresolved generated secret. Run shipnode deploy.`);
      }
      // The nodes of a replicated database are started together, before this (ADR-0040).
      if (accessory.cluster !== undefined) {
        continue;
      }
      await this.executor.execOrThrow(
        buildAccessoryRunCommand(name, accessory, this.config.registry, this.config.project),
      );
      if (accessory.healthCheck) {
        await this.executor.execOrThrow(waitForHealthCommand(name, accessory.healthCheck.command));
      }
      if (accessory.init) {
        await this.executor.execOrThrow(accessory.init.command);
      }
    }
    if (this.firewallScript !== undefined) {
      await this.executor.execOrThrow(this.firewallScript);
    }
  }

  async status(name?: string): Promise<string> {
    const names = name ? [name] : Object.keys(this.config.accessories ?? {});
    if (names.length === 0) return 'No accessories configured.';
    const containers = names.map((item) => shellQuote(getAccessoryContainerName(item))).join(' ');
    const result = await this.executor.exec(
      `sudo docker inspect --format '{{.Name}} {{.State.Status}} {{.Config.Image}}' ${containers} 2>/dev/null || true`,
    );
    return result.stdout || 'No accessory containers found.';
  }

  async logs(name: string, lines: number): Promise<string> {
    const result = await this.executor.exec(
      `sudo docker logs --tail ${lines} ${shellQuote(getAccessoryContainerName(name))} 2>&1`,
    );
    return result.stdout || result.stderr;
  }

  async restart(name: string): Promise<void> {
    await this.executor.execOrThrow(`sudo docker restart ${shellQuote(getAccessoryContainerName(name))}`);
  }

  async stop(name: string): Promise<void> {
    await this.executor.execOrThrow(`sudo docker stop ${shellQuote(getAccessoryContainerName(name))}`);
  }

  /**
   * The statements PostgreSQL spent the most time on since it started
   * counting, slowest total first. Needs pg_stat_statements, which a tuned
   * postgres() loads (ADR-0034).
   */
  async queries(name: string, limit = 10): Promise<string> {
    const rows = Math.min(Math.max(1, Math.floor(limit)), 100);
    const sql =
      'select calls, round(total_exec_time::numeric) as total_ms, round(mean_exec_time::numeric, 2) as mean_ms, ' +
      "rows, d.datname as database, left(regexp_replace(query, '\\s+', ' ', 'g'), 100) as query " +
      'from pg_stat_statements s join pg_database d on d.oid = s.dbid ' +
      "where query not ilike '%pg_stat_statements%' " +
      `order by total_exec_time desc limit ${rows}`;
    const result = await this.executor.exec(
      `sudo docker exec ${shellQuote(getAccessoryContainerName(name))} psql -U postgres -d postgres -c ${shellQuote(sql)}`,
      { quiet: true },
    );
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      if (/pg_stat_statements/.test(detail)) {
        throw new Error(
          `'${name}' is not tracking queries yet. Query tracking starts on the next deploy of a postgres() with tuning on.`,
        );
      }
      throw new Error(detail || `Could not read the queries of '${name}'`);
    }
    return result.stdout.trimEnd();
  }

  async health(name: string): Promise<ResultType<void, AccessoryCommandError>> {
    const accessory = this.config.accessories?.[name];
    if (!accessory?.healthCheck) {
      return Result.err(new MissingAccessoryHealthCheckError({ name }));
    }
    await this.executor.execOrThrow(
      `sudo docker exec ${shellQuote(getAccessoryContainerName(name))} sh -lc ${shellQuote(accessory.healthCheck.command)}`,
    );
    return Result.ok();
  }
}
