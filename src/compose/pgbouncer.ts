import type { AccessoryConfig } from '../shared/types.js';

/**
 * PgBouncer next to a `postgres()`: many app connections share a few database
 * connections. See ADR-0035.
 *
 * It runs as its own container, named `<database>-pooler`, on a Docker network
 * shared with the database, and listens 1000 above the database's port (6432).
 * Its config and user list are passed in the environment and written inside
 * the container when it starts, so a change to either replaces the container
 * like any other setting.
 */
export const POOLER_IMAGE = 'edoburu/pgbouncer:v1.26.2-p0';

export function poolerName(database: string): string {
  return `${database}-pooler`;
}

export function poolerPort(databasePort: number): number {
  return databasePort + 1000;
}

/** The Docker network the database and its pooler share. */
export function poolerNetwork(database: string): string {
  return `shipnode-${database}`;
}

export interface PoolerUser {
  readonly name: string;
  readonly password: string;
}

function quoted(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

/** PgBouncer's settings. The values follow what PlanetScale runs by default. */
export function poolerIni(databaseContainer: string): string {
  return [
    '[databases]',
    `* = host=${databaseContainer} port=5432`,
    '[pgbouncer]',
    'listen_addr = 0.0.0.0',
    'listen_port = 6432',
    'unix_socket_dir =',
    'auth_type = scram-sha-256',
    'auth_file = /tmp/userlist.txt',
    // A server connection is lent for one transaction, then given to the next client.
    'pool_mode = transaction',
    'default_pool_size = 20',
    'max_client_conn = 2000',
    // Lets drivers keep using prepared statements in transaction mode.
    'max_prepared_statements = 200',
    'query_wait_timeout = 120',
    'server_idle_timeout = 600',
    'server_lifetime = 3600',
    'ignore_startup_parameters = extra_float_digits',
    '',
  ].join('\n');
}

export function poolerUserList(users: ReadonlyArray<PoolerUser>): string {
  return users.map((user) => `${quoted(user.name)} ${quoted(user.password)}\n`).join('');
}

const START =
  'umask 077; echo "$PGB_INI" | base64 -d > /tmp/pgbouncer.ini; ' +
  'echo "$PGB_USERS" | base64 -d > /tmp/userlist.txt; exec pgbouncer /tmp/pgbouncer.ini';

export function poolerAccessory(input: {
  database: string;
  bindAddress: string;
  databasePort: number;
  users: ReadonlyArray<PoolerUser>;
  on?: string;
}): AccessoryConfig {
  const config: AccessoryConfig = {
    image: POOLER_IMAGE,
    port: `${input.bindAddress}:${poolerPort(input.databasePort)}:6432`,
    networks: [poolerNetwork(input.database)],
    env: {
      // The image's start script refuses to run without it; our own config is used instead.
      DB_HOST: 'unused',
      PGB_INI: Buffer.from(poolerIni(`shipnode-${input.database}`), 'utf8').toString('base64'),
      PGB_USERS: Buffer.from(poolerUserList(input.users), 'utf8').toString('base64'),
    },
    command: ['sh', '-c', START],
    healthCheck: { command: 'pg_isready -h 127.0.0.1 -p 6432' },
  };
  if (input.on !== undefined) {
    config.on = input.on;
  }
  return config;
}
