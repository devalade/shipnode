import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderFleet } from '../../src/compose/provider-fleets.js';
import type { AutoscaleDecision } from '../../src/domain/autoscale/pass.js';
import type { AutoscaleOps } from '../../src/domain/autoscale/services.js';
import type { ProvidedServer } from '../../src/domain/provider/contract.js';
import { ScaleFailed } from '../../src/domain/scale/errors.js';
import type { ScaleOps } from '../../src/domain/scale/services.js';
import { fakeProvider } from '../testing/fake-provider.js';

const TOKEN = 'token-for-tests-9f3a';

const mocks = vi.hoisted(() => ({
  loadProviderFleets: vi.fn(),
  readProviderState: vi.fn(),
  liveScaleOps: vi.fn(),
  liveAutoscaleOps: vi.fn(),
  pass: { override: undefined as undefined | ((input: unknown) => unknown) },
  ui: {
    heading: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../../src/config/loader.js', () => ({ loadProviderFleets: mocks.loadProviderFleets }));
vi.mock('../../src/config/project-name.js', () => ({ readProjectName: async () => 'shop' }));
vi.mock('../../src/config/provider-state.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/config/provider-state.js')>();
  return { ...original, readProviderState: mocks.readProviderState };
});
vi.mock('../../src/domain/scale/run.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/domain/scale/run.js')>();
  return { ...original, liveScaleOps: mocks.liveScaleOps };
});
vi.mock('../../src/domain/autoscale/run.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/domain/autoscale/run.js')>();
  return { ...original, liveAutoscaleOps: mocks.liveAutoscaleOps };
});
vi.mock('../../src/domain/autoscale/pass.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/domain/autoscale/pass.js')>();
  return {
    ...original,
    autoscalePass: (input: Parameters<typeof original.autoscalePass>[0]) => {
      const override = mocks.pass.override;
      return override === undefined ? original.autoscalePass(input) : override(input);
    },
  };
});
vi.mock('../../src/cli/ui.js', () => ({ ui: mocks.ui }));

const { cmdAutoscale } = await import('../../src/cli/commands/autoscale.js');

const LIMITS = { min: 2, max: 6, load: 70 };

function fleet(overrides: Partial<ProviderFleet> = {}): ProviderFleet {
  return {
    name: 'web',
    provider: fakeProvider({ name: 'hetzner' }).provider,
    fixedServers: [],
    minReplicas: undefined,
    balancer: true,
    apps: [{ name: 'api', replicas: undefined, autoscale: LIMITS }],
    ...overrides,
  };
}

function live(index: number): ProvidedServer {
  return {
    id: String(index),
    name: `shop-web-${index}`,
    host: `10.0.0.${index}`,
    privateAddress: undefined,
    created: '2026-01-01T00:00:00Z',
    pending: false,
  };
}

function pending(index: number): ProvidedServer {
  return { ...live(index), pending: true };
}

interface Fake {
  scale: ScaleOps['Service'];
  auto: AutoscaleOps['Service'];
  calls: string[];
  /** Server names whose ports 22 and 80 are both closed. */
  dead: Set<string>;
  /** The event loop use every answering server reports, per Watt app. */
  eventLoop: Record<string, number | undefined>;
}

/**
 * `load` is what every server answers with; a map answers per server name; undefined answers nobody.
 * `after` is what listing returns from the second call on (a fleet whose pending servers were finished).
 */
function fake(
  servers: ProvidedServer[],
  load: number | Record<string, number | undefined> | undefined,
  after?: ProvidedServer[],
): Fake {
  const calls: string[] = [];
  const dead = new Set<string>();
  const eventLoop: Record<string, number | undefined> = {};
  let listed = 0;
  const record = <A>(label: string, value: A): Effect.Effect<A> => {
    calls.push(label);
    return Effect.succeed(value);
  };
  const scale: ScaleOps['Service'] = {
    listLive: () => {
      listed += 1;
      return record('listLive', listed > 1 && after !== undefined ? after : servers);
    },
    create: (name) => record(`create:${name}`, live(Number(name.split('-').pop()))),
    markReady: (server) => record(`markReady:${server.name}`, undefined),
    destroy: (server) => record(`destroy:${server.name}`, undefined),
    canCountSilence: () => Effect.succeed(true),
    setSilentPasses: (server, passes) => record(`silent:${server.name}:${passes}`, undefined),
    saveState: (name, saved) => record(`saveState:${name}:${saved.map((entry) => entry.name).join(',')}`, undefined),
    placements: () => record('placements', { api: [], web: [] }),
    waitForSsh: (server) => record(`waitForSsh:${server.name}`, undefined),
    setup: (name) => record(`setup:${name}`, undefined),
    firewall: (name) => record(`firewall:${name}`, undefined),
    deploy: (app, name) => record(`deploy:${app}:${name}`, undefined),
    rebalance: (app) => record(`rebalance:${app}`, undefined),
    drain: (server) => record(`drain:${server.name}`, undefined),
    confirm: () => record('confirm', true),
    log: () => Effect.void,
  };
  const auto: AutoscaleOps['Service'] = {
    measure: (server) => {
      calls.push(`measure:${server}`);
      const answer = typeof load === 'object' ? load[server] : load;
      return Effect.succeed(answer === undefined ? undefined : { load: answer, eventLoop });
    },
    reachable: (server) => {
      calls.push(`reachable:${server}`);
      return Effect.succeed(!dead.has(server));
    },
    now: () => Effect.succeed(new Date('2026-06-01T12:00:00Z')),
    log: () => Effect.void,
  };
  return { scale, auto, calls, dead, eventLoop };
}

function use(f: Fake): void {
  mocks.liveScaleOps.mockReturnValue(f.scale);
  mocks.liveAutoscaleOps.mockReturnValue(f.auto);
}

const CHANGING = /^(create|destroy|markReady|saveState|setup|firewall|deploy|rebalance|waitForSsh)/;
const changes = (calls: string[]): string[] => calls.filter((call) => CHANGING.test(call));
const creates = (calls: string[]): string[] => calls.filter((call) => call.startsWith('create:'));
const destroys = (calls: string[]): string[] => calls.filter((call) => call.startsWith('destroy:'));
const measures = (calls: string[]): string[] => calls.filter((call) => call.startsWith('measure:'));

let output: string;
let logSpy: ReturnType<typeof vi.spyOn>;
let stdoutSpy: ReturnType<typeof vi.spyOn>;
const originalExitCode = process.exitCode;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pass.override = undefined;
  output = '';
  process.exitCode = undefined;
  vi.stubEnv('HCLOUD_TOKEN', TOKEN);
  vi.stubEnv('HCLOUD_ENDPOINT', '');
  mocks.loadProviderFleets.mockResolvedValue([fleet()]);
  mocks.readProviderState.mockResolvedValue({ version: 1, fleets: {} });
  logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    output += `${args.map(String).join(' ')}\n`;
  });
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    output += String(chunk);
    return true;
  });
});

afterEach(() => {
  logSpy.mockRestore();
  stdoutSpy.mockRestore();
  vi.unstubAllEnvs();
  process.exitCode = originalExitCode;
});

describe('cmdAutoscale: input', () => {
  it('fails when no app is autoscaled, before any call', async () => {
    mocks.loadProviderFleets.mockResolvedValue([fleet({ apps: [{ name: 'api', replicas: 2, autoscale: undefined }] })]);
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(mocks.ui.error).toHaveBeenCalledWith(
      'No autoscaled app in this config. Add .autoscale({ min, max, load }) to an app on a fleet with a provider.',
    );
    expect(process.exitCode).toBe(1);
    expect(mocks.liveScaleOps).not.toHaveBeenCalled();
  });

  it('lists the known fleets when the name is unknown', async () => {
    await cmdAutoscale(process.cwd(), 'nope', {});
    expect(mocks.ui.error).toHaveBeenCalledWith("No autoscaled fleet named 'nope'. Known fleets: web");
    expect(process.exitCode).toBe(1);
    expect(mocks.liveScaleOps).not.toHaveBeenCalled();
  });

  it('a missing credential surfaces as the provider\'s own connect failure, and nothing is changed', async () => {
    const f = fake([live(1), live(2)], 140);
    use(f);
    mocks.liveScaleOps.mockReturnValue({
      ...f.scale,
      listLive: () =>
        Effect.fail(new ScaleFailed({ step: 'connect', message: 'HCLOUD_TOKEN is not set. export HCLOUD_TOKEN=...' })),
    });
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(mocks.ui.error).toHaveBeenCalledWith(expect.stringContaining('HCLOUD_TOKEN is not set'));
    expect(process.exitCode).toBe(1);
    expect(changes(f.calls)).toEqual([]);
    expect(measures(f.calls)).toEqual([]);
  });

  it('only looks at autoscaled fleets', async () => {
    mocks.loadProviderFleets.mockResolvedValue([
      fleet({ name: 'batch', apps: [{ name: 'jobs', replicas: 2, autoscale: undefined }] }),
      fleet(),
    ]);
    const f = fake([live(1), live(2)], 70);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, { dryRun: true });
    expect(output).toContain('fleet web:');
    expect(output).not.toContain('fleet batch');
    await cmdAutoscale(process.cwd(), 'batch', { dryRun: true });
    expect(mocks.ui.error).toHaveBeenCalledWith("No autoscaled fleet named 'batch'. Known fleets: web");
  });
});

describe('cmdAutoscale: safety', () => {
  it('never prints the token', async () => {
    const f = fake([live(1), live(2)], 140);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, { dryRun: true });
    await cmdAutoscale(process.cwd(), undefined, { json: true });
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(output).not.toContain(TOKEN);
    expect(JSON.stringify(mocks.ui.error.mock.calls)).not.toContain(TOKEN);
    expect(JSON.stringify(mocks.ui.warn.mock.calls)).not.toContain(TOKEN);
    expect(JSON.stringify(mocks.ui.success.mock.calls)).not.toContain(TOKEN);
    expect(mocks.liveScaleOps).toHaveBeenCalledWith(expect.objectContaining({ env: process.env, project: 'shop' }));
    expect(mocks.liveScaleOps.mock.calls[0]?.[0]).not.toHaveProperty('token');
  });

  it('creates and deletes nothing when no replica answered', async () => {
    const f = fake([live(1), live(2), live(3)], undefined);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(mocks.ui.error).toHaveBeenCalledWith('autoscale web: no replica answered, nothing changed');
    expect(process.exitCode).toBe(1);
    expect(creates(f.calls)).toEqual([]);
    expect(destroys(f.calls)).toEqual([]);
    expect(f.calls.some((call) => /^(setup|deploy|rebalance)/.test(call))).toBe(false);
    expect(measures(f.calls)).toHaveLength(3);
  });

  it('--dry-run calls no create, destroy or saveState, even when it would scale', async () => {
    const down = fake([live(1), live(2), live(3), live(4)], 10);
    use(down);
    await cmdAutoscale(process.cwd(), undefined, { dryRun: true });
    expect(output).toContain('wants 3');
    expect(output).toContain('would delete: shop-web-4');
    expect(changes(down.calls)).toEqual([]);

    output = '';
    const up = fake([live(1), live(2)], 140);
    use(up);
    await cmdAutoscale(process.cwd(), undefined, { dryRun: true });
    expect(output).toContain('wants 4');
    expect(output).toContain('would create: shop-web-3, shop-web-4');
    expect(changes(up.calls)).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });

  it('--json prints one document and calls no create, destroy or saveState', async () => {
    const f = fake([live(1), live(2), live(3), live(4)], 10);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, { json: true });
    const parsed: unknown = JSON.parse(output);
    expect(parsed).toMatchObject({
      fleets: [{
        fleet: 'web',
        servers: 4,
        load: 10,
        wants: 3,
        create: [],
        remove: ['shop-web-4'],
        answered: ['shop-web-1', 'shop-web-2', 'shop-web-3', 'shop-web-4'],
        silent: [],
      }],
    });
    expect(changes(f.calls)).toEqual([]);
  });

  it('calls no create and no destroy when the decision equals the current count', async () => {
    const f = fake([live(1), live(2), live(3)], 70);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(output).toContain('wants 3: within 10% of target');
    expect(output).toContain('nothing to do');
    expect(creates(f.calls)).toEqual([]);
    expect(destroys(f.calls)).toEqual([]);
    expect(f.calls.some((call) => /^(setup|deploy|rebalance|waitForSsh)/.test(call))).toBe(false);
    expect(process.exitCode).toBeUndefined();
  });

  it('only ever counts, measures and deletes the servers its provider listed', async () => {
    // Ownership is the provider's job (tests/unit/hetzner-provider.test.ts drops servers without both
    // labels) and liveScaleOps refuses an id it did not list (scale-apply.test.ts). Here: the command
    // works from the list and from nothing else.
    const f = fake([live(1), live(2), live(3), live(4)], 10);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(destroys(f.calls)).toEqual(['destroy:shop-web-4']);
    expect(output).toContain('fleet web: 4 server(s)');
    expect(f.calls.filter((call) => call.startsWith('measure:'))).toHaveLength(4);
    expect(f.calls.filter((call) => /shop-web-(7|8|9|10)/.test(call))).toEqual([]);
  });

  it('deletes one server per pass when the load is low, highest index first, without asking', async () => {
    const f = fake([live(1), live(2), live(3), live(4), live(5)], 5);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(destroys(f.calls)).toEqual(['destroy:shop-web-5']);
    expect(f.calls).not.toContain('confirm');
    expect(mocks.ui.success).toHaveBeenCalledWith('Deleted shop-web-5');
  });

  it('removes the server from the state file and the balancer before it is destroyed', async () => {
    const f = fake([live(1), live(2), live(3), live(4)], 10);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, {});
    const order = f.calls.filter((call) => /^(saveState|rebalance|destroy)/.test(call));
    expect(order).toEqual([
      'saveState:web:shop-web-1,shop-web-2,shop-web-3,shop-web-4',
      'saveState:web:shop-web-1,shop-web-2,shop-web-3',
      'rebalance:api',
      'destroy:shop-web-4',
    ]);
  });

  it('does not delete below min even when the decision says so', async () => {
    const wrong: AutoscaleDecision = {
      fleet: 'web', current: 3, wanted: 1, measured: 5, answered: [], silent: [], pending: [], reason: 'test', eventLoop: [],
    };
    mocks.pass.override = () => Effect.succeed(wrong);
    const f = fake([live(1), live(2), live(3)], 5);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(destroys(f.calls)).toEqual([]);
    expect(mocks.ui.error).toHaveBeenCalledWith(expect.stringContaining('below its minimum of 2'));
    expect(process.exitCode).toBe(1);
  });

  it('a failure while listing servers changes nothing', async () => {
    const f = fake([], 70);
    use(f);
    mocks.liveScaleOps.mockReturnValue({ ...f.scale, listLive: () => Effect.die(new Error('boom')) });
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(process.exitCode).toBe(1);
    expect(changes(f.calls)).toEqual([]);
  });
});

describe('cmdAutoscale: a pass', () => {
  it('records the live servers before it measures anything', async () => {
    const f = fake([live(1), live(2)], 70);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, {});
    const firstMeasure = f.calls.findIndex((call) => call.startsWith('measure:'));
    expect(f.calls.indexOf('saveState:web:shop-web-1,shop-web-2')).toBeGreaterThanOrEqual(0);
    expect(f.calls.indexOf('saveState:web:shop-web-1,shop-web-2')).toBeLessThan(firstMeasure);
  });

  it('prints the measurement, the target and the decision', async () => {
    const f = fake([live(1), live(2)], 90);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, { dryRun: true });
    expect(output).toContain('fleet web: 2 server(s), load 90% (target 70%), wants 3: load 90% is above the 70% target');
  });

  it('prints the event loop use of a Watt app instead of the load', async () => {
    mocks.loadProviderFleets.mockResolvedValue([
      fleet({ apps: [{ name: 'api', replicas: undefined, autoscale: LIMITS, watt: true }] }),
    ]);
    const f = fake([live(1), live(2)], 10);
    f.eventLoop['api'] = 82.3;
    use(f);
    await cmdAutoscale(process.cwd(), undefined, { dryRun: true });
    expect(output).toContain('fleet web: 2 server(s), api event loop 82.3% (target 70%), wants 3:');
  });

  it('names the servers that did not answer and measures the rest', async () => {
    const f = fake([live(1), live(2), live(3)], { 'shop-web-1': 70, 'shop-web-2': 70, 'shop-web-3': undefined });
    use(f);
    await cmdAutoscale(process.cwd(), undefined, { dryRun: true });
    expect(output).toContain('no answer from shop-web-3');
    expect(output).toContain('wants 3');
  });

  it('grows with the same steps as scale and records the new server', async () => {
    const f = fake([live(1), live(2)], 140);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(creates(f.calls)).toEqual(['create:shop-web-3', 'create:shop-web-4']);
    expect(f.calls).toContain('setup:shop-web-3');
    expect(f.calls).toContain('waitForSsh:shop-web-4');
    expect(f.calls).toContain('rebalance:api');
    expect(mocks.ui.success).toHaveBeenCalledWith('Created shop-web-3');
    expect(f.calls).toContain('firewall:shop-web-3');
    expect(destroys(f.calls)).toEqual([]);
  });

  it('--no-deploy creates the server without setting it up', async () => {
    const f = fake([live(1), live(2)], 140);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, { deploy: false });
    expect(creates(f.calls)).toHaveLength(2);
    expect(f.calls.some((call) => /^(setup|waitForSsh)/.test(call))).toBe(false);
  });

  it('grows a fleet below min to min without measuring', async () => {
    const f = fake([live(1)], 5);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(measures(f.calls)).toEqual([]);
    expect(output).toContain('fleet web: 1 server(s), load not measured (target 70%), wants 2: below min');
    expect(creates(f.calls)).toEqual(['create:shop-web-2']);
  });

  it('takes the highest wanted of several autoscaled apps', async () => {
    mocks.loadProviderFleets.mockResolvedValue([
      fleet({
        apps: [
          { name: 'api', replicas: undefined, autoscale: { min: 2, max: 8, load: 90 } },
          { name: 'web', replicas: undefined, autoscale: { min: 2, max: 8, load: 40 } },
        ],
      }),
    ]);
    const f = fake([live(1), live(2)], 80);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, { dryRun: true });
    expect(output).toContain('wants 4');
    expect(output).toContain('(target 90/40%)');
  });

  it('counts fixed members and never deletes them', async () => {
    mocks.loadProviderFleets.mockResolvedValue([fleet({ fixedServers: ['edge'] })]);
    const f = fake([live(1), live(2), live(3)], 10);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(output).toContain('fleet web: 4 server(s)');
    expect(measures(f.calls)).toContain('measure:edge');
    expect(destroys(f.calls)).toEqual(['destroy:shop-web-3']);
  });

  it('in a preview, says so and moves on when the config does not compile with the state on disk', async () => {
    mocks.loadProviderFleets.mockResolvedValue([
      fleet({ name: 'edge' }),
      fleet(),
    ]);
    const f = fake([live(1), live(2)], 70);
    const placements = vi.fn()
      .mockReturnValueOnce(Effect.succeed({}))
      .mockReturnValueOnce(Effect.succeed({ api: ['shop-web-1', 'shop-web-2'] }));
    const listLive: ScaleOps['Service']['listLive'] = () => Effect.succeed([live(1), live(2)]);
    mocks.liveScaleOps.mockReturnValue({ ...f.scale, placements, listLive });
    mocks.liveAutoscaleOps.mockReturnValue(f.auto);
    await cmdAutoscale(process.cwd(), undefined, { dryRun: true });
    expect(output).toContain('fleet edge: the config does not compile with .shipnode/servers.json as it is');
    expect(output).toContain('fleet web: 2 server(s)');
    expect(changes(f.calls)).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });
});

describe('cmdAutoscale: replacing dead servers', () => {
  const opted = (): ProviderFleet =>
    fleet({ apps: [{ name: 'api', replicas: undefined, autoscale: { ...LIMITS, replaceAfter: 3 } }] });
  const silentFor = (index: number, passes: number): ProvidedServer => ({ ...live(index), silentPasses: passes });
  const counts = (calls: string[]): string[] => calls.filter((call) => call.startsWith('silent:'));
  const answers = (...down: number[]): Record<string, number | undefined> =>
    Object.fromEntries([1, 2, 3, 4].map((i) => [`shop-web-${i}`, down.includes(i) ? undefined : 70]));

  function setup(servers: ProvidedServer[], down: number[], deadOnes: number[] = down, after?: ProvidedServer[]): Fake {
    mocks.loadProviderFleets.mockResolvedValue([opted()]);
    const f = fake(servers, answers(...down), after);
    for (const index of deadOnes) {
      f.dead.add(`shop-web-${index}`);
    }
    use(f);
    return f;
  }

  it('never counts or deletes without replaceAfter', async () => {
    const f = fake([live(1), silentFor(2, 9), live(3)], answers(2));
    f.dead.add('shop-web-2');
    use(f);
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(counts(f.calls)).toEqual([]);
    expect(destroys(f.calls)).toEqual([]);
    expect(f.calls.some((call) => call.startsWith('reachable:'))).toBe(false);
  });

  it('counts a dead server and says which pass it is', async () => {
    const f = setup([live(1), silentFor(2, 1), live(3)], [2]);
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(counts(f.calls)).toEqual(['silent:shop-web-2:2']);
    expect(output).toContain('shop-web-2 does not answer (pass 2 of 3 before it is replaced)');
    expect(destroys(f.calls)).toEqual([]);
  });

  it('never counts or replaces a server that only refuses SSH', async () => {
    const f = setup([live(1), silentFor(2, 3), live(3)], [2], []);
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(counts(f.calls)).toEqual([]);
    expect(creates(f.calls)).toEqual([]);
    expect(destroys(f.calls)).toEqual([]);
    expect(output).toContain('shop-web-2 is up but refuses SSH');
  });

  it('resets the count of a server that answers again', async () => {
    const f = setup([live(1), silentFor(2, 2), live(3)], []);
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(counts(f.calls)).toEqual(['silent:shop-web-2:0']);
  });

  it('replaces it: create first, destroy last', async () => {
    const f = setup([live(1), silentFor(2, 2), live(3)], [2]);
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(creates(f.calls)).toEqual(['create:shop-web-4']);
    expect(destroys(f.calls)).toEqual(['destroy:shop-web-2']);
    expect(f.calls.at(-1)).toBe('destroy:shop-web-2');
    expect(mocks.ui.success).toHaveBeenCalledWith('Replaced shop-web-2 with shop-web-4');
  });

  it('replaces one server per pass', async () => {
    const f = setup([live(1), silentFor(2, 3), silentFor(3, 3), live(4)], [2, 3]);
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(creates(f.calls)).toHaveLength(1);
    expect(destroys(f.calls)).toEqual(['destroy:shop-web-2']);
  });

  it('never replaces the balancer host', async () => {
    const f = setup([silentFor(1, 3), live(2), live(3)], [1]);
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(creates(f.calls)).toEqual([]);
    expect(destroys(f.calls)).toEqual([]);
    expect(output).toContain('shop-web-1 is dead and hosts the balancer');
  });

  it('replaces nothing when no other server answers', async () => {
    const f = setup([silentFor(1, 3), silentFor(2, 3)], [1, 2]);
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(creates(f.calls)).toEqual([]);
    expect(destroys(f.calls)).toEqual([]);
  });

  it('only removes the dead one once a half-finished replacement is finished', async () => {
    const before = [live(1), silentFor(2, 3), live(3), pending(4)];
    const f = setup(before, [2], [2], [live(1), silentFor(2, 3), live(3), live(4)]);
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(creates(f.calls)).toEqual([]);
    expect(destroys(f.calls)).toEqual(['destroy:shop-web-2']);
  });

  it('changes nothing in a preview and names the server', async () => {
    const f = setup([live(1), silentFor(2, 3), live(3)], [2]);
    await cmdAutoscale(process.cwd(), undefined, { dryRun: true });
    expect(output).toContain('would replace: shop-web-2');
    expect(changes(f.calls)).toEqual([]);
    expect(counts(f.calls)).toEqual([]);
  });

  it('fails clearly, before any change, when the provider cannot count', async () => {
    const f = setup([live(1), live(2)], []);
    mocks.liveScaleOps.mockReturnValue({ ...f.scale, canCountSilence: () => Effect.succeed(false) });
    await cmdAutoscale(process.cwd(), undefined, {});
    expect(mocks.ui.error).toHaveBeenCalledWith(expect.stringContaining('has no setSilentPasses'));
    expect(changes(f.calls)).toEqual([]);
  });
});

describe('cmdAutoscale: pending servers', () => {
  const finishCalls = (calls: string[]): string[] =>
    calls.filter((call) => /^(waitForSsh|setup|markReady)/.test(call));

  it('counts a pending server but does not measure it or call it silent', async () => {
    const f = fake([live(1), live(2), pending(3)], 70);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, { dryRun: true });
    expect(measures(f.calls).sort()).toEqual(['measure:shop-web-1', 'measure:shop-web-2']);
    expect(output).toContain('fleet web: 3 server(s)');
    expect(output).toContain('(1 not ready yet)');
    expect(output).not.toContain('no answer from');
    expect(process.exitCode).toBeUndefined();
  });

  it('a fleet where every server is pending fails and changes nothing', async () => {
    const dry = fake([pending(1), pending(2)], 70);
    use(dry);
    await cmdAutoscale(process.cwd(), undefined, { dryRun: true });
    expect(mocks.ui.error).toHaveBeenCalledWith('autoscale web: no ready replica to measure, nothing changed');
    expect(process.exitCode).toBe(1);
    expect(measures(dry.calls)).toEqual([]);
    expect(changes(dry.calls)).toEqual([]);

    process.exitCode = undefined;
    mocks.ui.error.mockClear();
    const noDeploy = fake([pending(1), pending(2)], 70);
    use(noDeploy);
    await cmdAutoscale(process.cwd(), undefined, { deploy: false });
    expect(mocks.ui.error).toHaveBeenCalledWith('autoscale web: no ready replica to measure, nothing changed');
    expect(creates(noDeploy.calls)).toEqual([]);
    expect(destroys(noDeploy.calls)).toEqual([]);
    expect(finishCalls(noDeploy.calls)).toEqual([]);
  });

  it('a real run finishes pending servers before it measures, then measures the fresh list', async () => {
    const f = fake([live(1), pending(2)], 70, [live(1), live(2)]);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, {});
    const order = f.calls.filter((call) => /^(saveState|waitForSsh|setup|markReady|measure|listLive)/.test(call));
    expect(order.indexOf('waitForSsh:shop-web-2')).toBeGreaterThan(order.indexOf('saveState:web:shop-web-1,shop-web-2'));
    expect(order.indexOf('markReady:shop-web-2')).toBeGreaterThan(order.indexOf('setup:shop-web-2'));
    const firstMeasure = order.findIndex((call) => call.startsWith('measure:'));
    expect(firstMeasure).toBeGreaterThan(order.indexOf('markReady:shop-web-2'));
    expect(order.filter((call) => call === 'listLive')).toHaveLength(2);
    expect(measures(f.calls).sort()).toEqual(['measure:shop-web-1', 'measure:shop-web-2']);
    expect(creates(f.calls)).toEqual([]);
    expect(destroys(f.calls)).toEqual([]);
    expect(mocks.ui.success).toHaveBeenCalledWith('Ready shop-web-2');
    expect(output).not.toContain('not ready yet');
  });

  it('finishing never creates or deletes a server, even when the fleet is above max or below min', async () => {
    const f = fake([live(1), pending(2), live(3), live(4), live(5), live(6), live(7)], 70, [live(1), live(2), live(3), live(4), live(5), live(6), live(7)]);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, { deploy: true });
    const beforeMeasure = f.calls.slice(0, f.calls.findIndex((call) => call.startsWith('measure:')));
    expect(creates(beforeMeasure)).toEqual([]);
    expect(destroys(beforeMeasure)).toEqual([]);
    expect(beforeMeasure).toContain('markReady:shop-web-2');
  });

  it('--dry-run finishes nothing and calls no create, destroy, saveState or markReady', async () => {
    const f = fake([live(1), pending(2)], 70);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, { dryRun: true });
    expect(output).toContain('would finish: shop-web-2');
    expect(output).not.toContain('nothing to do');
    expect(changes(f.calls)).toEqual([]);
    expect(measures(f.calls)).toEqual(['measure:shop-web-1']);
  });

  it('--json lists what it would finish and calls nothing that changes anything', async () => {
    const f = fake([live(1), pending(2)], 70);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, { json: true });
    const parsed: unknown = JSON.parse(output);
    expect(parsed).toMatchObject({ fleets: [{ fleet: 'web', servers: 2, finish: ['shop-web-2'], pending: ['shop-web-2'], silent: [] }] });
    expect(changes(f.calls)).toEqual([]);
  });

  it('--no-deploy finishes nothing and marks nothing ready, and the line mentions the pending server', async () => {
    const f = fake([live(1), pending(2)], 70);
    use(f);
    await cmdAutoscale(process.cwd(), undefined, { deploy: false });
    expect(finishCalls(f.calls)).toEqual([]);
    expect(output).toContain('(1 not ready yet)');
  });
});
