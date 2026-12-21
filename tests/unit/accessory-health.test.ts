import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { waitForHealthCommand } from '../../src/services/accessory.service.js';

// The command is run for real, with stand-ins for sudo and sleep.
describe('waitForHealthCommand', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shipnode-health-'));
    writeFileSync(join(dir, 'sleep'), '#!/bin/sh\n');
    chmodSync(join(dir, 'sleep'), 0o755);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(sudo: string): string {
    writeFileSync(join(dir, 'sudo'), `#!/bin/sh\n${sudo}\n`);
    chmodSync(join(dir, 'sudo'), 0o755);
    return execFileSync('bash', ['-c', waitForHealthCommand('db', 'pg_isready')], {
      env: { PATH: `${dir}:/usr/bin:/bin` },
      encoding: 'utf8',
      stdio: 'pipe',
    });
  }

  it('waits for a container that is not ready yet, and stops at the first success', () => {
    // Fails twice, succeeds once, and would fail again if it were asked a fourth time.
    const count = join(dir, 'count');
    expect(() => run(`echo x >> ${count}; [ "$(wc -l < ${count})" -eq 3 ]`)).not.toThrow();
  });

  it('fails with the output of the check when it never passes', () => {
    expect(() => run('echo "no response"; exit 2')).toThrow(/no response/);
  });
});
