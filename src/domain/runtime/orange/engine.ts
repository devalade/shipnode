import { Effect, Schedule } from 'effect';
import { DockerMissing, EngineUnhealthy } from './errors.js';
import { Remote } from './services.js';

/** One engine per server, shared by every orange app on it. */
export const ENGINE_CONTAINER = 'shipnode-rivet';
export const ENGINE_DIR = '$HOME/.shipnode/rivet';
export const ENGINE_URL = 'http://127.0.0.1:6420';

const SUDO = 'SUDO=""; [ "$EUID" -ne 0 ] && SUDO="sudo";';

const ENGINE_CONFIG = JSON.stringify({
  storage: { log_directory: '/var/lib/rivet/log', auto_provision_partitions: 1, balancing: { enabled: false } },
  object_storage: { primary: { file_system: { path: '/var/lib/rivet/objects' } } },
});

function quote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** Create the admin token once; never rotate it, apps hold it in their env. */
export const tokenCommand =
  `mkdir -p ${ENGINE_DIR} && chmod 700 ${ENGINE_DIR} && ` +
  `{ [ -s ${ENGINE_DIR}/token ] || (umask 077; openssl rand -hex 32 > ${ENGINE_DIR}/token); } && ` +
  `printf '%s' ${quote(ENGINE_CONFIG)} > ${ENGINE_DIR}/config.json`;

/** Start the engine container, or leave a running one alone. Loopback only. */
export function containerCommand(image: string): string {
  return `${SUDO} ` +
    `if $SUDO docker inspect ${ENGINE_CONTAINER} >/dev/null 2>&1; then ` +
    `  $SUDO docker start ${ENGINE_CONTAINER} >/dev/null; ` +
    `else ` +
    `  $SUDO docker run -d --name ${ENGINE_CONTAINER} --restart unless-stopped ` +
    `    -p 127.0.0.1:6420:6420 ` +
    `    -e RIVET__AUTH__ADMIN_TOKEN="$(cat ${ENGINE_DIR}/token)" ` +
    `    -v "${ENGINE_DIR}/config.json:/etc/rivet/config.json:ro" ` +
    `    -v shipnode-rivet-log:/var/lib/rivet/log -v shipnode-rivet-objects:/var/lib/rivet/objects ` +
    `    ${quote(image)} >/dev/null; ` +
    `fi`;
}

export const healthCommand = `curl -fsS -m 5 ${ENGINE_URL}/health`;

/** The `default` pool is where `orange serve` registers as a runner. Idempotent. */
export const poolCommand =
  `curl -fsS -m 10 -X PUT "${ENGINE_URL}/pools/default?namespace=default" ` +
  `-H "Authorization: Bearer $(cat ${ENGINE_DIR}/token)" -H 'Content-Type: application/json' -d '{}' >/dev/null`;

/** Write the app's RIVET_ENDPOINT into a file `node --env-file` reads. */
export function endpointFileCommand(path: string): string {
  return `mkdir -p "$(dirname ${quote(path)})" && (umask 077; printf 'RIVET_ENDPOINT=http://default:%s@127.0.0.1:6420\\n' "$(cat ${ENGINE_DIR}/token)" > ${quote(path)})`;
}

/**
 * Make sure this server runs a healthy Rivet engine with a `default` pool,
 * and write the app's endpoint file. Safe to run on every deploy.
 */
export const ensureEngine = (input: { readonly image: string; readonly endpointFile: string }) =>
  Effect.gen(function* () {
    const remote = yield* Remote;

    const hasDocker = yield* remote.test('command -v docker');
    if (!hasDocker) return yield* Effect.fail(new DockerMissing({ host: remote.host }));

    yield* remote.run('Rivet engine token', tokenCommand);
    yield* remote.run('Rivet engine container', containerCommand(input.image));

    yield* remote.run('Rivet engine health', healthCommand).pipe(
      Effect.retry({ schedule: Schedule.spaced('1 second'), times: 30 }),
      Effect.mapError((error) => new EngineUnhealthy({ detail: error.detail })),
    );

    yield* remote.run('Rivet engine pool', poolCommand);
    yield* remote.run('Rivet endpoint file', endpointFileCommand(input.endpointFile));
  });
