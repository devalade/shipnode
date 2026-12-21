import { describe, expect, it } from 'vitest';
import {
  UNRESOLVED_SECRET,
  containsUnresolvedSecret,
  maskSecret,
} from '../../src/shared/secrets.js';

describe('maskSecret', () => {
  it('masks the password part of a database URL', () => {
    expect(
      maskSecret('DATABASE_URL', 'postgres://postgres:s3cr3t@127.0.0.1:5432/postgres'),
    ).toBe('postgres://postgres:********@127.0.0.1:5432/postgres');
  });

  it('masks values whose key looks like a secret', () => {
    expect(maskSecret('POSTGRES_PASSWORD', 's3cr3t')).toBe('********');
    expect(maskSecret('API_TOKEN', 'token-value')).toBe('********');
    expect(maskSecret('STRIPE_KEY', 'key-value')).toBe('********');
  });

  it('leaves ordinary values unchanged', () => {
    expect(maskSecret('NODE_ENV', 'production')).toBe('production');
    expect(maskSecret('REDIS_URL', 'redis://127.0.0.1:6379')).toBe('redis://127.0.0.1:6379');
  });

  it('masks the redis password in env and in a URL with no user', () => {
    expect(maskSecret('REDISCLI_AUTH', 's3cr3t')).toBe('********');
    expect(maskSecret('REDIS_URL', 'redis://:s3cr3t@127.0.0.1:6379')).toBe(
      'redis://:********@127.0.0.1:6379',
    );
  });

  it('fully hides a password containing an encoded @', () => {
    expect(
      maskSecret('DATABASE_URL', 'postgres://postgres:p%40ss@127.0.0.1:5432/postgres'),
    ).toBe('postgres://postgres:********@127.0.0.1:5432/postgres');
  });

  it('marks values with an unresolved generated secret as generated on the server', () => {
    expect(
      maskSecret('DATABASE_URL', `postgres://database:${UNRESOLVED_SECRET}@127.0.0.1:5432/database`),
    ).toBe('(generated on the server)');
    expect(maskSecret('POSTGRES_PASSWORD', UNRESOLVED_SECRET)).toBe('(generated on the server)');
    expect(containsUnresolvedSecret(`prefix-${UNRESOLVED_SECRET}-suffix`)).toBe(true);
    expect(containsUnresolvedSecret('postgres://database:secret@127.0.0.1:5432/database')).toBe(false);
  });
});
