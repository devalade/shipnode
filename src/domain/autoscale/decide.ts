export interface DecideInput {
  /** Servers the fleet has now. */
  current: number;
  min: number;
  max: number;
  /** The load per core, in percent, to keep. */
  target: number;
  /** The load per core, in percent, measured now. */
  measured: number;
  /** When the newest server of the fleet was created (ISO 8601), if known. */
  newestCreatedAt: string | undefined;
  now: Date;
  /** A fleet that grew is not shrunk for this long. Default 10. */
  cooldownMinutes?: number;
  /** No change while measured is this close to target, as a fraction. Default 0.1. */
  tolerance?: number;
}

export interface Decision {
  wanted: number;
  reason: string;
}

function percent(value: number): string {
  return `${Math.round(value * 10) / 10}%`;
}

/**
 * The Kubernetes rule, `ceil(current x measured / target)`, held between `min`
 * and `max`. Up goes straight to the answer. Down is one server per pass and
 * never within the cooldown of the newest server's creation. Pure.
 */
export function decide(input: DecideInput): Decision {
  const { current, min, max, target, measured, newestCreatedAt, now } = input;
  const cooldownMinutes = input.cooldownMinutes ?? 10;
  const tolerance = input.tolerance ?? 0.1;

  if (current < min) {
    return { wanted: min, reason: 'below min' };
  }
  if (current > max) {
    return { wanted: max, reason: 'above max' };
  }
  if (!(target > 0) || !Number.isFinite(measured) || measured < 0) {
    return { wanted: current, reason: 'no usable measurement' };
  }

  const ratio = measured / target;
  if (Math.abs(ratio - 1) <= tolerance) {
    return { wanted: current, reason: `within ${Math.round(tolerance * 100)}% of target` };
  }

  const raw = Math.min(Math.max(Math.ceil(current * ratio), min), max);
  if (raw > current) {
    return { wanted: raw, reason: `load ${percent(measured)} is above the ${percent(target)} target` };
  }
  if (raw === current) {
    return { wanted: current, reason: `load ${percent(measured)} needs ${raw} server(s)` };
  }

  // Down: one step, and not while the fleet has just grown.
  if (newestCreatedAt !== undefined) {
    const created = Date.parse(newestCreatedAt);
    if (!Number.isNaN(created)) {
      const ageMinutes = (now.getTime() - created) / 60_000;
      if (ageMinutes < cooldownMinutes) {
        return {
          wanted: current,
          reason: `cooling down: a server was created ${Math.max(0, Math.floor(ageMinutes))} minutes ago`,
        };
      }
    }
  }
  return { wanted: current - 1, reason: `load ${percent(measured)} is below the ${percent(target)} target` };
}
