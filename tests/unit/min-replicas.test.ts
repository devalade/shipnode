import { describe, expect, it } from 'vitest';
import {
  guardDecision,
  isHealthyStatus,
  probeReplicas,
  replicaProbeCommand,
  type ReplicaHealth,
} from '../../src/domain/deploy/min-replicas.js';
import { RemoteExecutor } from '../../src/domain/remote/executor.js';
import type { ExecResult, ShipnodeApp } from '../../src/shared/types.js';
import { FakeRemoteExecutor } from '../testing/fake-executor.js';

function makeApp(overrides: Partial<ShipnodeApp> = {}): ShipnodeApp {
  return {
    name: 'api',
    appType: 'backend',
    healthCheck: { enabled: true, path: '/health', timeout: 30, retries: 3, startupDelay: 0 },
    envFile: '.env',
    keepReleases: 5,
    zeroDowntime: true,
    blueGreenRetention: 'warm',
    ...overrides,
  };
}

class ThrowingExecutor extends RemoteExecutor {
  async exec(): Promise<ExecResult> {
    throw new Error('exec failed');
  }
}

describe('replicaProbeCommand', () => {
  it('probes a balanced app on 8480 with the Host header and health path', () => {
    const command = replicaProbeCommand(makeApp({
      domain: 'api.example.com',
      balancer: { on: 'web-a' },
    }));

    expect(command).toBe(
      "curl -s -o /dev/null -m 5 -w '%{http_code}' -H 'Host: api.example.com' " +
      "'http://127.0.0.1:8480/health'",
    );
  });

  it('probes an unbalanced fleet app on port 80', () => {
    const command = replicaProbeCommand(makeApp({ domain: 'api.example.com' }));

    expect(command).toContain("'http://127.0.0.1:80/health'");
  });

  it('omits the Host header without a domain and falls back to / without a health path', () => {
    const command = replicaProbeCommand(makeApp({
      balancer: { on: 'web-a' },
      healthCheck: { enabled: false, path: '/health', timeout: 30, retries: 3, startupDelay: 0 },
    }));

    expect(command).not.toContain('-H');
    expect(command).toContain("'http://127.0.0.1:8480/'");
  });

  it('uses / when the enabled health check has an empty path', () => {
    const command = replicaProbeCommand(makeApp({
      healthCheck: { enabled: true, path: '', timeout: 30, retries: 3, startupDelay: 0 },
    }));

    expect(command).toContain("'http://127.0.0.1:80/'");
  });
});

describe('isHealthyStatus', () => {
  it('accepts three-digit status codes below 500', () => {
    for (const code of ['200', '404', '100', '499', ' 200\n']) {
      expect(isHealthyStatus(code)).toBe(true);
    }
  });

  it('rejects malformed output, 000, and codes of 500 or above', () => {
    for (const output of ['000', '', '502', '500', 'curl: (7) Failed to connect', '2000']) {
      expect(isHealthyStatus(output)).toBe(false);
    }
  });
});

describe('guardDecision', () => {
  it('allows deploying an unhealthy target even with zero healthy others', () => {
    const health: ReplicaHealth[] = [
      { server: 'web-a', healthy: false },
      { server: 'web-b', healthy: false },
    ];

    expect(guardDecision({ target: 'web-a', minReplicas: 1, health })).toEqual({ allowed: true });
  });

  it('allows a healthy target when enough other replicas are healthy', () => {
    const health: ReplicaHealth[] = [
      { server: 'web-a', healthy: true },
      { server: 'web-b', healthy: true },
      { server: 'web-c', healthy: true },
    ];

    expect(guardDecision({ target: 'web-a', minReplicas: 2, health })).toEqual({ allowed: true });
  });

  it('refuses a healthy target when too few other replicas are healthy and names the down servers', () => {
    const health: ReplicaHealth[] = [
      { server: 'web-a', healthy: true },
      { server: 'web-b', healthy: false },
      { server: 'web-c', healthy: true },
    ];

    expect(guardDecision({ target: 'web-a', minReplicas: 2, health })).toEqual({
      allowed: false,
      message:
        'refusing to deploy web-a: 1 other healthy replica(s), minReplicas is 2. ' +
        'Unhealthy: web-b. Fix them first, or pass --ignore-min-replicas.',
    });
  });

  it('says none when no replica is unhealthy but too few healthy others exist', () => {
    const health: ReplicaHealth[] = [{ server: 'web-a', healthy: true }];

    expect(guardDecision({ target: 'web-a', minReplicas: 1, health })).toEqual({
      allowed: false,
      message:
        'refusing to deploy web-a: 0 other healthy replica(s), minReplicas is 1. ' +
        'Unhealthy: none. Fix them first, or pass --ignore-min-replicas.',
    });
  });

  it('allows a first deploy where every replica is unhealthy', () => {
    const health: ReplicaHealth[] = [
      { server: 'web-a', healthy: false },
      { server: 'web-b', healthy: false },
      { server: 'web-c', healthy: false },
    ];

    expect(guardDecision({ target: 'web-a', minReplicas: 2, health })).toEqual({ allowed: true });
  });
});

describe('probeReplicas', () => {
  it('marks an unreachable server unhealthy and closes every opened connection', async () => {
    const closed: string[] = [];
    const health = await probeReplicas(
      makeApp({ domain: 'api.example.com' }),
      ['web-a', 'web-b', 'web-c'],
      async (server) => {
        if (server === 'web-b') {
          throw new Error('ssh down');
        }
        const executor = new FakeRemoteExecutor();
        executor.when(() => true, {
          stdout: server === 'web-c' ? '502' : '200',
          stderr: '',
          exitCode: 0,
        });
        return {
          executor,
          close: () => {
            closed.push(server);
          },
        };
      },
    );

    expect(health).toEqual([
      { server: 'web-a', healthy: true },
      { server: 'web-b', healthy: false },
      { server: 'web-c', healthy: false },
    ]);
    expect(closed).toEqual(['web-a', 'web-c']);
  });

  it('marks a replica unhealthy when exec throws and still closes it', async () => {
    const closed: string[] = [];
    const health = await probeReplicas(
      makeApp(),
      ['web-a'],
      async () => ({
        executor: new ThrowingExecutor(),
        close: () => {
          closed.push('web-a');
        },
      }),
    );

    expect(health).toEqual([{ server: 'web-a', healthy: false }]);
    expect(closed).toEqual(['web-a']);
  });
});
