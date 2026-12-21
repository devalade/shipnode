import { describe, expect, it } from 'vitest';
import { decide, type DecideInput } from '../../src/domain/autoscale/decide.js';

const NOW = new Date('2026-06-01T12:00:00Z');
const minutesAgo = (minutes: number): string => new Date(NOW.getTime() - minutes * 60_000).toISOString();

function input(overrides: Partial<DecideInput> = {}): DecideInput {
  return {
    current: 4,
    min: 2,
    max: 6,
    target: 70,
    measured: 70,
    newestCreatedAt: undefined,
    now: NOW,
    ...overrides,
  };
}

describe('decide', () => {
  it('goes to min when the fleet is below it, without looking at the load', () => {
    expect(decide(input({ current: 1, measured: 0 }))).toEqual({ wanted: 2, reason: 'below min' });
    expect(decide(input({ current: 1, measured: 500 }))).toEqual({ wanted: 2, reason: 'below min' });
  });

  it('goes to max when the fleet is above it, without looking at the load', () => {
    expect(decide(input({ current: 9, measured: 100 }))).toEqual({ wanted: 6, reason: 'above max' });
    expect(decide(input({ current: 9, measured: 1, newestCreatedAt: minutesAgo(0) }))).toEqual({
      wanted: 6,
      reason: 'above max',
    });
  });

  it('changes nothing within 10% of the target', () => {
    expect(decide(input({ measured: 70 }))).toEqual({ wanted: 4, reason: 'within 10% of target' });
    expect(decide(input({ measured: 76 })).wanted).toBe(4);
    expect(decide(input({ measured: 64 })).wanted).toBe(4);
  });

  it('clamps: 4 servers at 140% of a 70% target want 8, held to max 6', () => {
    const result = decide(input({ measured: 140 }));
    expect(result.wanted).toBe(6);
    expect(result.reason).toContain('140%');
    expect(result.reason).toContain('70%');
  });

  it('goes straight up to the wanted count', () => {
    expect(decide(input({ current: 2, max: 10, measured: 105 })).wanted).toBe(3);
    expect(decide(input({ current: 2, max: 10, measured: 210 })).wanted).toBe(6);
  });

  it('goes down one server per pass, however low the load', () => {
    expect(decide(input({ current: 5, measured: 10 })).wanted).toBe(4);
    expect(decide(input({ current: 6, measured: 1 })).wanted).toBe(5);
  });

  it('does not go down within 10 minutes of the newest server being created', () => {
    const blocked = decide(input({ current: 5, measured: 10, newestCreatedAt: minutesAgo(3) }));
    expect(blocked.wanted).toBe(5);
    expect(blocked.reason).toBe('cooling down: a server was created 3 minutes ago');
  });

  it('goes down once the newest server is older than the cooldown', () => {
    expect(decide(input({ current: 5, measured: 10, newestCreatedAt: minutesAgo(11) })).wanted).toBe(4);
  });

  it('honours a custom cooldown', () => {
    expect(decide(input({ current: 5, measured: 10, newestCreatedAt: minutesAgo(11), cooldownMinutes: 30 })).wanted).toBe(5);
  });

  it('is not held back by a missing or unreadable creation time', () => {
    expect(decide(input({ current: 5, measured: 10, newestCreatedAt: undefined })).wanted).toBe(4);
    expect(decide(input({ current: 5, measured: 10, newestCreatedAt: 'last tuesday' })).wanted).toBe(4);
  });

  it('does not let the cooldown hold back going up', () => {
    expect(decide(input({ current: 2, measured: 140, newestCreatedAt: minutesAgo(1) })).wanted).toBe(4);
  });

  it('never goes below min or above max, for any load', () => {
    for (const current of [2, 3, 4, 5, 6]) {
      for (const measured of [0, 1, 20, 50, 69, 70, 71, 90, 100, 300, 10_000]) {
        const { wanted } = decide(input({ current, measured }));
        expect(wanted).toBeGreaterThanOrEqual(2);
        expect(wanted).toBeLessThanOrEqual(6);
        expect(wanted).toBeGreaterThanOrEqual(current - 1);
      }
    }
  });

  it('changes nothing for a measurement it cannot use', () => {
    expect(decide(input({ measured: Number.NaN })).wanted).toBe(4);
    expect(decide(input({ measured: -5 })).wanted).toBe(4);
    expect(decide(input({ target: 0 })).wanted).toBe(4);
  });
});
