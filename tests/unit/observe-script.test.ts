import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { assembleConfig } from '../../src/config/assembly.js';
import { buildObserveScript } from '../../src/domain/observe/script.js';

const config = assembleConfig({
  app: 'backend',
  ssh: { host: '1.2.3.4', user: 'deploy', port: 22 },
  remotePath: '/var/www/app',
  pm2: { apps: [{ name: 'api', port: 3000 }] },
} as never);

describe('buildObserveScript system section', () => {
  const script = buildObserveScript(config, { apps: [] });

  it('reads memory in megabytes with a single unit flag', () => {
    // procps `free` rejects `-m` combined with `-b` ("Multiple unit options"),
    // which left the memory line empty and the monitor showing 0 / 0 MB.
    expect(script).toContain('free -m |');
    expect(script).not.toMatch(/free -\w*m\w*b|free -\w*b\w*m/);
  });

  it('emits a well-formed mem line wherever `free -m` is available', () => {
    const line = /echo "(mem:\$\(free -m \| awk '[^']*'\))"/.exec(script)?.[1];
    expect(line).toBeDefined();
    const probe = spawnSync('bash', ['-c', 'command -v free'], { encoding: 'utf8' });
    if (probe.status !== 0) return; // not Linux; the flag check above still guards the regression
    const out = spawnSync('bash', ['-c', `echo "${line}"`], { encoding: 'utf8' }).stdout.trim();
    expect(out).toMatch(/^mem:\d+ \d+$/);
  });
});

describe('multi-app observation', () => {
  it('uses one process list and bounded groups of probes for 39 apps', () => {
    const apps = Array.from({ length: 39 }, (_, index) => ({ ...config.apps[0], name: `app-${index}` }));
    const script = buildObserveScript(config, { apps });
    expect(script.match(/pm2 jlist/g)).toHaveLength(1);
    expect(script.match(/curl -gs/g)).toHaveLength(39);
    expect(script.match(/& wait/g)).toHaveLength(2);
    expect(spawnSync('sh', ['-n', '-c', script]).status).toBe(0);
  });

  it('probes the recorded active port and falls back for missing or invalid state', () => {
    const root = mkdtempSync(join(tmpdir(), 'shipnode-probes-'));
    try {
      const apps = ['green', 'blue', 'missing', 'invalid'].map((name) => ({
        ...config.apps[0], name, zeroDowntime: true,
        healthCheck: { ...config.apps[0].healthCheck, enabled: true, path: '/health' },
      }));
      for (const name of ['green', 'blue', 'invalid']) {
        const dir = join(root, name, '.shipnode');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'deploy-state.json'), JSON.stringify({
          activeColor: name, bluePort: 3111, greenPort: 13111,
        }, null, 2));
      }
      const script = buildObserveScript({ ...config, remotePath: root }, { apps });
      const result = spawnSync('sh', ['-c', `
        pm2() { echo '[]'; }
        curl() { for arg in "$@"; do case "$arg" in http:*) echo "$arg";; esac; done; }
        ${script}
      `], { encoding: 'utf8' });
      expect(result.status).toBe(0);
      const urls = result.stdout.split('\n').filter((line) => line.startsWith('http:'));
      expect(urls.sort()).toEqual([13111, 3000, 3000, 3111].map((port) => `http://localhost:${port}/health`));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
