import { createHmac } from 'node:crypto';

export function rolePassword(superPassword: string, role: string): string {
  return createHmac('sha256', superPassword)
    .update(`shipnode-role:${role}`)
    .digest('hex')
    .slice(0, 32);
}

export function isValidPgName(name: string): boolean {
  return name !== 'postgres' && /^[a-z_][a-z0-9_]{0,62}$/.test(name);
}

export function pgNameFor(appName: string): string {
  const lowered = appName.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  const prefixed = /^[0-9]/.test(lowered) ? `_${lowered}` : lowered;
  return prefixed.slice(0, 63);
}

function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\"'\"'")}'`;
}

export function postgresInitSql(superPassword: string, roles: readonly string[]): string {
  const lines: string[] = [
    `ALTER USER postgres PASSWORD ${sqlLiteral(superPassword)};`,
    // The view behind \`shipnode accessory queries\`. Created in the postgres
    // database it reports the statements of every database. See ADR-0034.
    'CREATE EXTENSION IF NOT EXISTS pg_stat_statements;',
  ];
  for (const role of roles) {
    const quoted = `"${role}"`;
    const literal = sqlLiteral(role);
    const password = rolePassword(superPassword, role);
    lines.push(
      `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = ${literal}) THEN CREATE ROLE ${quoted} LOGIN; END IF; END $$;`,
    );
    lines.push(`ALTER ROLE ${quoted} LOGIN PASSWORD ${sqlLiteral(password)};`);
    lines.push(
      `SELECT 'CREATE DATABASE ${quoted} OWNER ${quoted}' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = ${literal})\\gexec`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export function postgresInitCommand(
  containerName: string,
  superPassword: string,
  roles: readonly string[],
): string {
  const sql = postgresInitSql(superPassword, roles);
  const encoded = Buffer.from(sql, 'utf8').toString('base64');
  const container = shellQuote(containerName);
  return (
    `for i in $(seq 1 60); do sudo docker exec ${container} pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1 && break; sleep 1; done; ` +
    `echo ${encoded} | base64 -d | sudo docker exec -i ${container} psql -v ON_ERROR_STOP=1 -q -U postgres -d postgres`
  );
}
