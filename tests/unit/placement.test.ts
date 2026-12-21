import { describe, expect, it } from 'vitest';
import { pickReplicas } from '../../src/compose/placement.js';

describe('pickReplicas', () => {
  const servers = ['s1', 's2', 's3', 's4'];

  it('is deterministic for the same input', () => {
    const first = pickReplicas('api', servers, 2);
    const second = pickReplicas('api', ['s1', 's2', 's3', 's4'], 2);

    expect(second).toEqual(first);
  });

  it('returns count servers in the original order of the input', () => {
    const reversed = [...servers].reverse();
    const picked = pickReplicas('api', reversed, 2);
    const positions = picked.map((name) => reversed.indexOf(name));

    expect(picked).toHaveLength(2);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('returns a copy of all servers when count is at least the fleet size', () => {
    const all = pickReplicas('api', servers, 4);

    expect(all).toEqual(servers);
    expect(all).not.toBe(servers);
    expect(pickReplicas('api', servers, 6)).toEqual(servers);
  });

  it('keeps the first picks when count grows', () => {
    const two = pickReplicas('api', servers, 2);
    const three = pickReplicas('api', servers, 3);

    expect(three).toHaveLength(3);
    for (const server of two) {
      expect(three).toContain(server);
    }
  });

  it('does not change the pick when an unchosen server is removed', () => {
    for (const app of ['api', 'admin', 'web', 'jobs']) {
      const two = pickReplicas(app, servers, 2);
      const unchosen = servers.find((name) => !two.includes(name));
      expect(unchosen).toBeDefined();
      const remaining = servers.filter((name) => name !== unchosen);
      expect(pickReplicas(app, remaining, 2)).toEqual(two);
    }
  });

  it('moves at most one chosen server when a server is added', () => {
    for (const app of ['api', 'admin', 'web', 'jobs']) {
      const before = pickReplicas(app, servers, 2);
      const after = pickReplicas(app, [...servers, 's5'], 2);
      const kept = after.filter((name) => before.includes(name));

      expect(kept.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('spreads 40 app names across every server', () => {
    const picked = new Set<string>();
    for (let index = 0; index < 40; index += 1) {
      const [only] = pickReplicas(`app-${index}`, servers, 1);
      if (only !== undefined) {
        picked.add(only);
      }
    }

    for (const server of servers) {
      expect(picked.has(server)).toBe(true);
    }
  });
});
