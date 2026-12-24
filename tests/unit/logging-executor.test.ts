import { afterEach, describe, expect, it, vi } from 'vitest';
import { LoggingExecutor, maskSecrets } from '../../src/infrastructure/ssh/logging-executor.js';
import { FakeRemoteExecutor } from '../testing/fake-executor.js';

describe('maskSecrets', () => {
  it('hides the password of a URL with credentials', () => {
    expect(maskSecrets('DATABASE_URL=postgres://shop:s3cr3t@127.0.0.1:5432/shop')).toBe(
      'DATABASE_URL=postgres://shop:***@127.0.0.1:5432/shop',
    );
    expect(maskSecrets('"REDIS_URL":"redis://:hunter2@10.0.0.2:6379"')).toBe(
      '"REDIS_URL":"redis://:***@10.0.0.2:6379"',
    );
  });

  it('leaves URLs without a password and plain text alone', () => {
    expect(maskSecrets('GET https://example.com:8443/path ok')).toBe('GET https://example.com:8443/path ok');
    expect(maskSecrets('deploy@203.0.113.10: 12:30 done')).toBe('deploy@203.0.113.10: 12:30 done');
  });
});

describe('LoggingExecutor', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function printed(): string[] {
    const lines: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    return lines;
  }

  it('prints remote output with passwords masked', async () => {
    const lines = printed();
    const inner = new FakeRemoteExecutor();
    inner.when((command) => command === 'show', { stdout: 'postgres://shop:s3cr3t@db/shop', stderr: '', exitCode: 0 });
    const result = await new LoggingExecutor(inner, { verbose: true }).exec('show');
    expect(lines.join('')).toContain('postgres://shop:***@db/shop');
    expect(lines.join('')).not.toContain('s3cr3t');
    // The caller still gets the real output.
    expect(result.stdout).toBe('postgres://shop:s3cr3t@db/shop');
  });

  it('prints nothing for a quiet command', async () => {
    const lines = printed();
    const inner = new FakeRemoteExecutor();
    inner.when((command) => command === 'pm2 jlist', { stdout: '[{"name":"api"}]', stderr: '', exitCode: 0 });
    const result = await new LoggingExecutor(inner).exec('pm2 jlist', { quiet: true });
    expect(lines).toEqual([]);
    expect(result.stdout).toBe('[{"name":"api"}]');
  });

  it('without verbose, prints only the output of a command that failed', async () => {
    const lines = printed();
    const errors: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      errors.push(String(chunk));
      return true;
    });
    const inner = new FakeRemoteExecutor();
    inner.when((command) => command === 'build', { stdout: 'compiled 40 files', stderr: '', exitCode: 0 });
    inner.when((command) => command === 'migrate', { stdout: 'applying 0003', stderr: 'relation exists', exitCode: 1 });
    const logged = new LoggingExecutor(inner);
    await logged.exec('build');
    expect(lines).toEqual([]);
    await logged.exec('migrate');
    expect(lines.join('')).toContain('applying 0003');
    expect(errors.join('')).toContain('relation exists');
  });
});
