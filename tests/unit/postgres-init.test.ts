import { describe, expect, it } from 'vitest';
import {
  isValidPgName,
  pgNameFor,
  postgresInitCommand,
  postgresInitSql,
  rolePassword,
} from '../../src/compose/postgres-init.js';

function decodeSqlFromCommand(command: string): string {
  const match = /echo (\S+) \| base64 -d/.exec(command);
  if (match === null || match[1] === undefined) {
    throw new Error('command has no base64 payload');
  }
  return Buffer.from(match[1], 'base64').toString('utf8');
}

describe('rolePassword', () => {
  it('is deterministic, 32 hex chars, and varies by role and super password', () => {
    const first = rolePassword('super-secret', 'shop');
    const second = rolePassword('super-secret', 'shop');

    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(rolePassword('super-secret', 'other')).not.toBe(first);
    expect(rolePassword('another-secret', 'shop')).not.toBe(first);
  });
});

describe('isValidPgName', () => {
  it('accepts lowercase names and rejects invalid or reserved names', () => {
    expect(isValidPgName('shop_1')).toBe(true);
    expect(isValidPgName('_private')).toBe(true);
    expect(isValidPgName('Shop')).toBe(false);
    expect(isValidPgName('my-db')).toBe(false);
    expect(isValidPgName('postgres')).toBe(false);
    expect(isValidPgName('1abc')).toBe(false);
  });
});

describe('pgNameFor', () => {
  it('normalizes an app name into a postgres identifier', () => {
    expect(pgNameFor('my-shop.API')).toBe('my_shop_api');
    expect(pgNameFor('1shop')).toBe('_1shop');
    expect(pgNameFor('a'.repeat(70))).toHaveLength(63);
  });
});

describe('postgresInitSql', () => {
  it('rotates the postgres password and creates roles and databases in order', () => {
    const sql = postgresInitSql('s3cr3t', ['shop']);

    expect(sql.endsWith('\n')).toBe(true);
    expect(sql).toContain("ALTER USER postgres PASSWORD 's3cr3t';");
    expect(sql).toContain(
      'DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = \'shop\') THEN CREATE ROLE "shop" LOGIN; END IF; END $$;',
    );
    expect(sql).toContain(`ALTER ROLE "shop" LOGIN PASSWORD '${rolePassword('s3cr3t', 'shop')}';`);
    expect(sql).toContain(
      'SELECT \'CREATE DATABASE "shop" OWNER "shop"\' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = \'shop\')\\gexec',
    );
    expect(sql.indexOf('ALTER USER postgres')).toBeLessThan(sql.indexOf('CREATE ROLE "shop"'));
  });

  it('doubles single quotes in the super password', () => {
    const sql = postgresInitSql("pa'ss", []);

    expect(sql).toBe("ALTER USER postgres PASSWORD 'pa''ss';\nCREATE EXTENSION IF NOT EXISTS pg_stat_statements;\n");
  });
});

describe('postgresInitCommand', () => {
  it('encodes the SQL as base64 and pipes it into psql', () => {
    const sql = postgresInitSql('s3cr3t', ['shop', 'api']);
    const encoded = Buffer.from(sql, 'utf8').toString('base64');
    const command = postgresInitCommand('shipnode-database', 's3cr3t', ['shop', 'api']);

    expect(command).toContain("sudo docker exec 'shipnode-database' pg_isready -h 127.0.0.1 -U postgres");
    expect(command).toContain(encoded);
    expect(command).toContain(
      "| base64 -d | sudo docker exec -i 'shipnode-database' psql -v ON_ERROR_STOP=1 -q -U postgres -d postgres",
    );
    expect(decodeSqlFromCommand(command)).toBe(sql);
    expect(command).not.toContain('ALTER USER');
  });
});
