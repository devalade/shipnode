import { describe, expect, it } from 'vitest';
import { composition, runCompose } from '../../src/compose/compile.js';
import { backend, postgres, server } from '../../src/compose/resources.js';
import { rolePassword } from '../../src/compose/postgres-init.js';
import { poolerIni, poolerUserList } from '../../src/compose/pgbouncer.js';
import { fleetFirewallRules } from '../../src/domain/networking.js';
import { buildAccessoryRunCommand } from '../../src/services/accessory.service.js';

const decode = (value: string | undefined): string => Buffer.from(value ?? '', 'base64').toString('utf8');

describe('PgBouncer next to postgres() (ADR 0035)', () => {
  it('adds a pooler on the database server, on a network shared with the database', () => {
    const box = server('box').ssh('203.0.113.10');
    const db = postgres().on(box).database('shop').password('secret');
    const config = runCompose(composition([backend('api').on(box).port(3000).connect(db)]));

    const pooler = config.accessories?.['database-pooler'];
    expect(pooler).toMatchObject({
      on: 'box',
      port: '127.0.0.1:6432:6432',
      networks: ['shipnode-database'],
      healthCheck: { command: 'pg_isready -h 127.0.0.1 -p 6432' },
    });
    expect(pooler?.image).toMatch(/^edoburu\/pgbouncer:v\d/);
    expect(config.accessories?.database.networks).toEqual(['shipnode-database']);
    // The database comes first, so it is running when the pooler starts.
    expect(Object.keys(config.accessories ?? {})).toEqual(['database', 'database-pooler']);
  });

  it('pools in transaction mode and knows the superuser and each database role', () => {
    const box = server('box').ssh('203.0.113.10');
    const db = postgres().on(box).database('shop').password('se"cret');
    const config = runCompose(composition([backend('api').on(box).port(3000).connect(db)]));
    const env = config.accessories?.['database-pooler'].env;

    const ini = decode(env?.PGB_INI);
    expect(ini).toBe(poolerIni('shipnode-database'));
    expect(ini).toContain('* = host=shipnode-database port=5432');
    expect(ini).toContain('pool_mode = transaction');
    expect(ini).toContain('auth_type = scram-sha-256');
    expect(ini).toContain('max_prepared_statements = 200');
    expect(decode(env?.PGB_USERS)).toBe(
      `"postgres" "se""cret"\n"shop" "${rolePassword('se"cret', 'shop')}"\n`,
    );
  });

  it('gives connected apps DATABASE_POOL_URL with the same login on the pooler port', () => {
    const box = server('box').ssh('203.0.113.10');
    const db = postgres().on(box).database('shop').password('secret').port(5433);
    const config = runCompose(composition([backend('api').on(box).port(3000).connect(db)]));
    const env = config.apps[0]?.pm2?.apps[0]?.env ?? {};

    expect(env.DATABASE_URL).toMatch(/@127\.0\.0\.1:5433\/shop$/);
    expect(env.DATABASE_POOL_URL).toBe(env.DATABASE_URL?.replace(':5433/', ':6433/'));
    expect(config.accessories?.['database-pooler'].port).toBe('127.0.0.1:6433:6432');
  });

  it('opens the pooler port to an app on another server', () => {
    const data = server('data').ssh('203.0.113.5').privateAddress('10.0.0.5');
    const web = server('web').ssh('203.0.113.6').privateAddress('10.0.0.6');
    const db = postgres().on(data).password('secret');
    const config = runCompose(composition([backend('api').on(web).port(3000).connect(db)]));

    expect(config.accessories?.['database-pooler'].port).toBe('10.0.0.5:6432:6432');
    const rules = fleetFirewallRules(config, 'data').map((rule) => `${rule.port} from ${rule.from}`);
    expect(rules).toContain('5432 from 10.0.0.6');
    expect(rules).toContain('6432 from 10.0.0.6');
  });

  it('is left out by .pool(false)', () => {
    const box = server('box').ssh('203.0.113.10');
    const db = postgres().on(box).password('secret').pool(false);
    const config = runCompose(composition([backend('api').on(box).port(3000).connect(db)]));

    expect(Object.keys(config.accessories ?? {})).toEqual(['database']);
    expect(config.accessories?.database.networks).toBeUndefined();
    expect(config.apps[0]?.dependsOn).toEqual(['database']);
    expect(config.apps[0]?.pm2?.apps[0]?.env?.DATABASE_POOL_URL).toBeUndefined();
  });

  it('reports a pooler port that another resource already uses', () => {
    const box = server('box').ssh('203.0.113.10');
    const first = postgres('main').on(box).password('a');
    const second = postgres('other').on(box).password('b').port(6432);
    expect(() => runCompose(composition([backend('api').on(box).port(3000).connect(first, second)]))).toThrow(/6432/);
  });

  it('starts with the config written inside the container', () => {
    const box = server('box').ssh('203.0.113.10');
    const db = postgres().on(box).password('secret');
    const config = runCompose(composition([backend('api').on(box).port(3000).connect(db)]));
    const pooler = config.accessories?.['database-pooler'];
    const command = pooler === undefined ? '' : buildAccessoryRunCommand('database-pooler', pooler);

    expect(command).toContain('--network');
    expect(command).toContain('exec pgbouncer /tmp/pgbouncer.ini');
    expect(command).not.toContain('"postgres" "secret"');
    expect(poolerUserList([{ name: 'a"b', password: 'c' }])).toBe('"a""b" "c"\n');
  });
});
