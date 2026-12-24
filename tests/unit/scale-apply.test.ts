import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import type { ProviderFleet } from '../../src/compose/provider-fleets.js';
import type { ProviderServer } from '../../src/config/provider-state.js';
import type { ProvidedServer } from '../../src/domain/provider/contract.js';
import { applyScale, type ScaleOptions } from '../../src/domain/scale/apply.js';
import { ScaleFailed } from '../../src/domain/scale/errors.js';
import { planScale, type ScalePlan } from '../../src/domain/scale/plan.js';
import { liveScaleOps, runScale } from '../../src/domain/scale/run.js';
import type { ScaleOps } from '../../src/domain/scale/services.js';
import { fakeProvider } from '../testing/fake-provider.js';

const PROJECT = 'shop';

function fleet(overrides: Partial<ProviderFleet> = {}): ProviderFleet {
  return {
    name: 'web',
    provider: fakeProvider().provider,
    fixedServers: [],
    minReplicas: undefined,
    balancer: true,
    apps: [
      { name: 'api', replicas: 3, autoscale: undefined },
      { name: 'worker', replicas: 3, autoscale: undefined },
    ],
    ...overrides,
  };
}

function server(index: number): ProvidedServer {
  return {
    id: String(index),
    name: `shop-web-${index}`,
    host: `10.0.0.${index}`,
    privateAddress: undefined,
    created: undefined,
    pending: false,
  };
}

/** Created at the provider earlier, never made ready. */
function pendingServer(index: number): ProvidedServer {
  return { ...server(index), pending: true };
}

const NAMES = (n: number[]): string[] => n.map((index) => `shop-web-${index}`);

interface Setup {
  placements?: Record<string, string[]>[];
  failOn?: string;
  confirmAnswer?: boolean;
}

/** A ScaleOps that records every call in order. `failOn` is a call label like `create:shop-web-3`. */
function fakeOps(setup: Setup = {}): { ops: ScaleOps['Service']; calls: string[]; states: string[][]; asked: string[] } {
  const calls: string[] = [];
  const states: string[][] = [];
  const asked: string[] = [];
  const placements = [...(setup.placements ?? [])];
  const step = <A>(label: string, value: A): Effect.Effect<A, ScaleFailed> => {
    calls.push(label);
    return label === setup.failOn
      ? Effect.fail(new ScaleFailed({ step: label.split(':')[0] ?? label, message: 'boom' }))
      : Effect.succeed(value);
  };
  const ops: ScaleOps['Service'] = {
    listLive: () => step('listLive', []),
    create: (name) => {
      const index = Number(name.split('-').pop());
      return step(`create:${name}`, server(index));
    },
    markReady: (target) => step(`markReady:${target.name}`, undefined),
    destroy: (target) => step(`destroy:${target.name}`, undefined),
    canCountSilence: () => Effect.succeed(true),
    setSilentPasses: (target, passes) => step(`silent:${target.name}:${passes}`, undefined),
    saveState: (_fleet, servers: ProviderServer[]) => {
      states.push(servers.map((entry) => entry.name));
      return step('saveState', undefined);
    },
    placements: () => {
      calls.push('placements');
      return Effect.succeed(placements.shift() ?? {});
    },
    waitForSsh: (target) => step(`waitForSsh:${target.name}`, undefined),
    setup: (name) => step(`setup:${name}`, undefined),
    firewall: (name) => step(`firewall:${name}`, undefined),
    deploy: (app, name) => step(`deploy:${app}:${name}`, undefined),
    rebalance: (app) => step(`rebalance:${app}`, undefined),
    drain: (server) => step(`drain:${server.name}`, undefined),
    confirm: (message) => {
      asked.push(message);
      calls.push('confirm');
      return Effect.succeed(setup.confirmAnswer ?? true);
    },
    log: () => Effect.void,
  };
  return { ops, calls, states, asked };
}

const DEFAULTS: ScaleOptions = { yes: false, keepServers: false, deploy: true };

function planOf(live: ProvidedServer[], wanted: number, f: ProviderFleet = fleet()): ScalePlan {
  return planScale({
    project: PROJECT,
    fleet: { ...f, apps: [{ name: 'api', replicas: wanted, autoscale: undefined }] },
    recorded: live.map((entry) => ({ name: entry.name, id: entry.id, host: entry.host ?? '' })),
    live,
  });
}

const calledWith = (calls: string[], prefix: string): string[] => calls.filter((call) => call.startsWith(prefix));

describe('applyScale: replacing a server', () => {
  const replacing = (): ScalePlan => ({
    fleet: 'web',
    wantedProvided: 3,
    keep: [server(1), server(3)],
    finish: [],
    create: NAMES([4]),
    remove: [server(2)],
    adopt: [],
    stale: [],
  });
  const options: ScaleOptions = { ...DEFAULTS, yes: true };

  it('destroys last and saves the new server without the dead one', async () => {
    const { ops, calls, states } = fakeOps();
    await runScale(applyScale({ plan: replacing(), fleet: fleet(), options }), ops);
    expect(calls.at(-1)).toBe('destroy:shop-web-2');
    expect(states.at(-1)).toEqual(NAMES([1, 3, 4]));
  });

  it.each(['create:shop-web-4', 'setup:shop-web-4'])('destroys nothing when %s fails', async (failOn) => {
    const { ops, calls } = fakeOps({ failOn });
    await expect(runScale(applyScale({ plan: replacing(), fleet: fleet(), options }), ops)).rejects.toThrow('boom');
    expect(calledWith(calls, 'destroy:')).toEqual([]);
  });
});

describe('applyScale: scale up', () => {
  it('creates, records each server at once, sets up, deploys on the new servers, then rebalances', async () => {
    const plan = planOf([server(1)], 3);
    expect(plan.create).toEqual(NAMES([2, 3]));
    const { ops, calls, states } = fakeOps({
      placements: [
        { api: NAMES([1]), worker: NAMES([1]) },
        { api: NAMES([1, 2, 3]), worker: NAMES([1, 2, 3]) },
      ],
    });

    const report = await runScale(applyScale({ plan, fleet: fleet(), options: DEFAULTS }), ops);

    expect(states).toEqual([NAMES([1, 2]), NAMES([1, 2, 3])]);
    // Every create comes before any setup: setup loads the config, which only
    // compiles once the fleet has all the servers the apps ask for. The apps ran
    // on shop-web-1 alone, so that server is set up and deployed again as a replica.
    expect(calls.filter((call) => call !== 'placements')).toEqual([
      'create:shop-web-2',
      'saveState',
      'create:shop-web-3',
      'saveState',
      'waitForSsh:shop-web-2',
      'setup:shop-web-2',
      'firewall:shop-web-2',
      'waitForSsh:shop-web-3',
      'setup:shop-web-3',
      'firewall:shop-web-3',
      'setup:shop-web-1',
      'deploy:api:shop-web-2',
      'deploy:api:shop-web-3',
      'deploy:worker:shop-web-2',
      'deploy:worker:shop-web-3',
      'deploy:api:shop-web-1',
      'deploy:worker:shop-web-1',
      'rebalance:api',
      'rebalance:worker',
      'markReady:shop-web-2',
      'markReady:shop-web-3',
    ]);
    expect(report.created).toEqual(NAMES([2, 3]));
    expect(report.finished).toEqual(NAMES([2, 3]));
    expect(report.deployed).toEqual([
      { app: 'api', server: 'shop-web-2' },
      { app: 'api', server: 'shop-web-3' },
      { app: 'worker', server: 'shop-web-2' },
      { app: 'worker', server: 'shop-web-3' },
      { app: 'api', server: 'shop-web-1' },
      { app: 'worker', server: 'shop-web-1' },
    ]);
    expect(report.removed).toEqual([]);
    expect(report.orphaned).toEqual([]);
  });

  it('creates both servers of a new fleet before it sets either up, and reshapes nothing', async () => {
    const two = fleet({ apps: [{ name: 'api', replicas: 2 }] });
    const plan = planOf([], 2, two);
    const { ops, calls } = fakeOps({ placements: [{}, { api: NAMES([1, 2]) }] });
    await runScale(applyScale({ plan, fleet: two, options: DEFAULTS }), ops);
    expect(calls.filter((call) => call !== 'placements')).toEqual([
      'create:shop-web-1',
      'saveState',
      'create:shop-web-2',
      'saveState',
      'waitForSsh:shop-web-1',
      'setup:shop-web-1',
      'firewall:shop-web-1',
      'waitForSsh:shop-web-2',
      'setup:shop-web-2',
      'firewall:shop-web-2',
      'deploy:api:shop-web-1',
      'deploy:api:shop-web-2',
      'rebalance:api',
      'markReady:shop-web-1',
      'markReady:shop-web-2',
    ]);
  });

  it('does not reshape a fleet that already had two or more servers', async () => {
    const three = fleet({ apps: [{ name: 'api', replicas: 3 }] });
    const plan = planOf([server(1), server(2)], 3, three);
    const { ops, calls } = fakeOps({ placements: [{ api: NAMES([1, 2]) }, { api: NAMES([1, 2, 3]) }] });
    await runScale(applyScale({ plan, fleet: three, options: DEFAULTS }), ops);
    expect(calledWith(calls, 'setup')).toEqual(['setup:shop-web-3']);
    expect(calledWith(calls, 'deploy')).toEqual(['deploy:api:shop-web-3']);
  });

  it('with deploy off reshapes nothing', async () => {
    const two = fleet({ apps: [{ name: 'api', replicas: 2 }] });
    const plan = planOf([server(1)], 2, two);
    const { ops, calls } = fakeOps({ placements: [{ api: NAMES([1]) }, { api: NAMES([1, 2]) }] });
    await runScale(applyScale({ plan, fleet: two, options: { ...DEFAULTS, deploy: false } }), ops);
    expect(calledWith(calls, 'setup')).toEqual([]);
    expect(calledWith(calls, 'deploy')).toEqual([]);
  });

  it('treats an app the config could not place before as gaining all its servers (first servers of a fleet)', async () => {
    const plan = planOf([], 1, fleet({ apps: [{ name: 'api', replicas: 1 }] }));
    const { ops, calls } = fakeOps({ placements: [{}, { api: NAMES([1]) }] });
    const report = await runScale(
      applyScale({ plan, fleet: fleet({ apps: [{ name: 'api', replicas: 1 }] }), options: DEFAULTS }),
      ops,
    );
    expect(calledWith(calls, 'deploy')).toEqual(['deploy:api:shop-web-1']);
    expect(report.deployed).toEqual([{ app: 'api', server: 'shop-web-1' }]);
  });

  it('keeps the first server recorded and deploys nothing when the second create fails', async () => {
    const plan = planOf([], 2, fleet({ apps: [{ name: 'api', replicas: 2 }] }));
    const { ops, calls, states } = fakeOps({ failOn: 'create:shop-web-2', placements: [{}, { api: NAMES([1, 2]) }] });

    await expect(
      runScale(applyScale({ plan, fleet: fleet({ apps: [{ name: 'api', replicas: 2 }] }), options: DEFAULTS }), ops),
    ).rejects.toThrow('scale: create failed: boom');

    expect(states).toEqual([NAMES([1])]);
    expect(calledWith(calls, 'deploy')).toEqual([]);
    expect(calledWith(calls, 'rebalance')).toEqual([]);
    expect(calledWith(calls, 'destroy')).toEqual([]);
  });

  it('records a server before it is set up, so a failing setup never loses it', async () => {
    const plan = planOf([], 1, fleet({ apps: [{ name: 'api', replicas: 1 }] }));
    const { ops, calls, states } = fakeOps({ failOn: 'setup:shop-web-1', placements: [{}] });
    await expect(
      runScale(applyScale({ plan, fleet: fleet({ apps: [{ name: 'api', replicas: 1 }] }), options: DEFAULTS }), ops),
    ).rejects.toThrow('setup failed');
    expect(states).toEqual([NAMES([1])]);
    expect(calls.indexOf('saveState')).toBeLessThan(calls.indexOf('setup:shop-web-1'));
    expect(calledWith(calls, 'deploy')).toEqual([]);
  });

  it('with deploy off only creates and records', async () => {
    const plan = planOf([server(1)], 3);
    const { ops, calls, states } = fakeOps({ placements: [{ api: NAMES([1]) }, { api: NAMES([1, 2, 3]) }] });
    const report = await runScale(
      applyScale({ plan, fleet: fleet(), options: { ...DEFAULTS, deploy: false } }),
      ops,
    );
    expect(calls.filter((call) => call !== 'placements')).toEqual([
      'create:shop-web-2',
      'saveState',
      'create:shop-web-3',
      'saveState',
    ]);
    expect(states).toEqual([NAMES([1, 2]), NAMES([1, 2, 3])]);
    expect(report.created).toEqual(NAMES([2, 3]));
    expect(report.deployed).toEqual([]);
    expect(report.finished).toEqual([]);
    expect(calledWith(calls, 'markReady')).toEqual([]);
  });
});

describe('applyScale: scale down', () => {
  const live = [server(1), server(2), server(3)];
  const placements = [
    { api: NAMES([1, 2, 3]), worker: NAMES([1, 2, 3]) },
    { api: NAMES([1, 2]), worker: NAMES([1, 2]) },
  ];

  it('takes the server out of the state, rebalances, and only then destroys', async () => {
    const plan = planOf(live, 2);
    expect(plan.remove.map((s) => s.name)).toEqual(NAMES([3]));
    const { ops, calls, states } = fakeOps({ placements });

    const report = await runScale(applyScale({ plan, fleet: fleet(), options: { ...DEFAULTS, yes: true } }), ops);

    expect(states).toEqual([NAMES([1, 2])]);
    const trimmed = calls.filter((call) => call !== 'placements');
    expect(trimmed).toEqual(['saveState', 'drain:shop-web-3', 'rebalance:api', 'rebalance:worker', 'destroy:shop-web-3']);
    expect(report.removed).toEqual(NAMES([3]));
    expect(report.left).toEqual([]);
    expect(report.orphaned).toEqual([]);
    expect(calls).not.toContain('confirm');
  });

  it('still rebalances on a scale down with deploy off, but deploys nothing', async () => {
    const plan = planOf(live, 2);
    const { ops, calls } = fakeOps({ placements });
    await runScale(applyScale({ plan, fleet: fleet(), options: { yes: true, keepServers: false, deploy: false } }), ops);
    expect(calledWith(calls, 'rebalance')).toEqual(['rebalance:api', 'rebalance:worker']);
    expect(calledWith(calls, 'deploy')).toEqual([]);
    expect(calls.indexOf('rebalance:worker')).toBeLessThan(calls.indexOf('destroy:shop-web-3'));
  });

  it('asks once, and destroys nothing and reports left when the answer is no', async () => {
    const plan = planOf([server(1), server(2), server(3), server(4)], 2);
    const { ops, calls, asked } = fakeOps({ confirmAnswer: false });
    const report = await runScale(applyScale({ plan, fleet: fleet(), options: DEFAULTS }), ops);
    expect(asked).toEqual(['Delete 2 server(s) at fake: shop-web-4, shop-web-3? This cannot be undone.']);
    expect(calledWith(calls, 'destroy')).toEqual([]);
    expect(report.left).toEqual(NAMES([4, 3]));
    expect(report.removed).toEqual([]);
  });

  it('destroys each removed server after a yes', async () => {
    const plan = planOf([server(1), server(2), server(3), server(4)], 2);
    const { ops, calls } = fakeOps({ confirmAnswer: true });
    const report = await runScale(applyScale({ plan, fleet: fleet(), options: DEFAULTS }), ops);
    expect(calledWith(calls, 'destroy')).toEqual(['destroy:shop-web-4', 'destroy:shop-web-3']);
    expect(report.removed).toEqual(NAMES([4, 3]));
  });

  it('with keepServers destroys nothing, never asks, and reports the servers as left', async () => {
    const plan = planOf(live, 2);
    const { ops, calls, states } = fakeOps({ placements });
    const report = await runScale(
      applyScale({ plan, fleet: fleet(), options: { ...DEFAULTS, keepServers: true } }),
      ops,
    );
    expect(calledWith(calls, 'destroy')).toEqual([]);
    expect(calls).not.toContain('confirm');
    expect(states).toEqual([NAMES([1, 2])]);
    expect(report.left).toEqual(NAMES([3]));
    expect(report.orphaned).toEqual([]);
  });

  it('never destroys when the rebalance fails', async () => {
    const plan = planOf(live, 2);
    const { ops, calls, states } = fakeOps({ placements, failOn: 'rebalance:api' });
    await expect(
      runScale(applyScale({ plan, fleet: fleet(), options: { ...DEFAULTS, yes: true } }), ops),
    ).rejects.toThrow('scale: rebalance failed: boom');
    expect(calledWith(calls, 'destroy')).toEqual([]);
    expect(calls).not.toContain('confirm');
    expect(states).toEqual([NAMES([1, 2])]);
  });

  it('never destroys when saving the state fails', async () => {
    const plan = planOf(live, 2);
    const { ops, calls } = fakeOps({ placements, failOn: 'saveState' });
    await expect(
      runScale(applyScale({ plan, fleet: fleet(), options: { ...DEFAULTS, yes: true } }), ops),
    ).rejects.toThrow('scale: saveState failed: boom');
    expect(calledWith(calls, 'destroy')).toEqual([]);
    expect(calledWith(calls, 'rebalance')).toEqual([]);
  });

  it('never destroys when a placement lookup shows a deploy failing', async () => {
    const plan = planOf(live, 2);
    const moved = [
      { api: NAMES([1, 2, 3]) },
      { api: NAMES([1, 4]) },
    ];
    const { ops, calls } = fakeOps({ placements: moved, failOn: 'deploy:api:shop-web-4' });
    await expect(
      runScale(applyScale({ plan, fleet: fleet(), options: { ...DEFAULTS, yes: true } }), ops),
    ).rejects.toThrow('deploy');
    expect(calledWith(calls, 'destroy')).toEqual([]);
    expect(calledWith(calls, 'rebalance')).toEqual([]);
  });

  it('only ever destroys servers of plan.remove', async () => {
    const plan = planOf([server(1), server(2), server(3), server(4)], 2);
    const { ops, calls } = fakeOps();
    await runScale(applyScale({ plan, fleet: fleet(), options: { ...DEFAULTS, yes: true } }), ops);
    const destroyed = calledWith(calls, 'destroy').map((call) => call.slice('destroy:'.length));
    expect(destroyed.sort()).toEqual(plan.remove.map((s) => s.name).sort());
    for (const kept of plan.keep) {
      expect(destroyed).not.toContain(kept.name);
    }
  });

  it('refuses a plan that both keeps and removes a server, before touching anything', async () => {
    const plan = planOf(live, 2);
    const broken: ScalePlan = { ...plan, keep: [...plan.keep, ...plan.remove] };
    const { ops, calls } = fakeOps({ placements });
    await expect(
      runScale(applyScale({ plan: broken, fleet: fleet(), options: { ...DEFAULTS, yes: true } }), ops),
    ).rejects.toThrow('both keeps and removes');
    expect(calls).toEqual([]);
  });

  it('reports an app that left a server that still exists as orphaned, but not one that was deleted', async () => {
    const plan = planOf(live, 2);
    const { ops } = fakeOps({
      placements: [
        { api: NAMES([1, 2, 3]), worker: NAMES([1, 3]) },
        { api: NAMES([1, 2]), worker: NAMES([1, 2]) },
      ],
    });
    const report = await runScale(
      applyScale({ plan, fleet: fleet(), options: { ...DEFAULTS, yes: true, deploy: true } }),
      ops,
    );
    // worker left shop-web-3 (deleted: not orphaned) and gained shop-web-2.
    expect(report.orphaned).toEqual([]);
    expect(report.deployed).toEqual([{ app: 'worker', server: 'shop-web-2' }]);

    const rebalanced = fakeOps({
      placements: [
        { api: NAMES([1, 2]), worker: NAMES([1, 2]) },
        { api: NAMES([1]), worker: NAMES([1, 2]) },
      ],
    });
    const adopted = planScale({
      project: PROJECT,
      fleet: fleet(),
      wantedTotal: 2,
      recorded: [],
      live: [server(1), server(2)],
    });
    const second = await runScale(
      applyScale({ plan: adopted, fleet: fleet(), options: DEFAULTS }),
      rebalanced.ops,
    );
    expect(second.orphaned).toEqual([{ app: 'api', server: 'shop-web-2' }]);
  });
});

describe('applyScale: nothing to create or remove', () => {
  it('does nothing at all when there is nothing to do', async () => {
    const plan = planOf([server(1), server(2), server(3)], 3);
    const { ops, calls } = fakeOps();
    const report = await runScale(applyScale({ plan, fleet: fleet(), options: DEFAULTS }), ops);
    expect(calls).toEqual([]);
    expect(report).toEqual({ created: [], removed: [], left: [], deployed: [], finished: [], orphaned: [] });
  });

  it('only repairs the state file when the plan has adopt entries and nothing else', async () => {
    const plan = planScale({
      project: PROJECT,
      fleet: fleet(),
      wantedTotal: 2,
      recorded: [],
      live: [server(1), server(2)],
    });
    expect(plan.adopt).toHaveLength(2);
    const same = { api: NAMES([1, 2]), worker: NAMES([1, 2]) };
    const { ops, calls, states } = fakeOps({ placements: [same, same] });
    const report = await runScale(applyScale({ plan, fleet: fleet(), options: DEFAULTS }), ops);
    expect(calls.filter((call) => call !== 'placements')).toEqual(['saveState']);
    expect(states).toEqual([NAMES([1, 2])]);
    expect(report).toEqual({ created: [], removed: [], left: [], deployed: [], finished: [], orphaned: [] });
  });

  it('repairs the state file when the plan has only stale entries', async () => {
    const plan = planScale({
      project: PROJECT,
      fleet: fleet(),
      wantedTotal: 1,
      recorded: [{ name: 'shop-web-1', id: '1', host: '10.0.0.1' }, { name: 'gone', id: '99', host: '10.0.0.99' }],
      live: [server(1)],
    });
    expect(plan.stale).toHaveLength(1);
    const { ops, calls, states } = fakeOps();
    await runScale(applyScale({ plan, fleet: fleet(), options: DEFAULTS }), ops);
    expect(calls.filter((call) => call !== 'placements')).toEqual(['saveState']);
    expect(states).toEqual([NAMES([1])]);
  });
});

describe('applyScale: pending servers (made ready only when everything worked)', () => {
  const twoNew = (): ScalePlan => planOf([server(1)], 3);
  const placed = (): Record<string, string[]>[] => [
    { api: NAMES([1]), worker: NAMES([1]) },
    { api: NAMES([1, 2, 3]), worker: NAMES([1, 2, 3]) },
  ];

  it('marks a created server ready only after setup, deploy and rebalance, in that order', async () => {
    const plan = planOf([server(1)], 2, fleet({ apps: [{ name: 'api', replicas: 2 }] }));
    const { ops, calls } = fakeOps({ placements: [{ api: NAMES([1]) }, { api: NAMES([1, 2]) }] });
    const report = await runScale(
      applyScale({ plan, fleet: fleet({ apps: [{ name: 'api', replicas: 2 }] }), options: DEFAULTS }),
      ops,
    );
    expect(calls.filter((call) => call !== 'placements')).toEqual([
      'create:shop-web-2',
      'saveState',
      'waitForSsh:shop-web-2',
      'setup:shop-web-2',
      'firewall:shop-web-2',
      'setup:shop-web-1',
      'deploy:api:shop-web-2',
      'deploy:api:shop-web-1',
      'rebalance:api',
      'markReady:shop-web-2',
    ]);
    expect(report.finished).toEqual(['shop-web-2']);
  });

  it('never marks a created server ready when setup fails', async () => {
    const { ops, calls } = fakeOps({ failOn: 'setup:shop-web-3', placements: placed() });
    await expect(
      runScale(applyScale({ plan: twoNew(), fleet: fleet(), options: DEFAULTS }), ops),
    ).rejects.toThrow('setup failed');
    expect(calledWith(calls, 'markReady')).toEqual([]);
  });

  it('leaves the server pending and deploys nothing when the firewall fails', async () => {
    const { ops, calls } = fakeOps({ failOn: 'firewall:shop-web-2', placements: placed() });
    await expect(
      runScale(applyScale({ plan: twoNew(), fleet: fleet(), options: DEFAULTS }), ops),
    ).rejects.toThrow('firewall failed');
    expect(calls.indexOf('setup:shop-web-2')).toBeLessThan(calls.indexOf('firewall:shop-web-2'));
    expect(calledWith(calls, 'deploy')).toEqual([]);
    expect(calledWith(calls, 'markReady')).toEqual([]);
  });

  it('never marks a server ready when a deploy fails', async () => {
    const { ops, calls } = fakeOps({ failOn: 'deploy:worker:shop-web-3', placements: placed() });
    await expect(
      runScale(applyScale({ plan: twoNew(), fleet: fleet(), options: DEFAULTS }), ops),
    ).rejects.toThrow('deploy failed');
    expect(calledWith(calls, 'markReady')).toEqual([]);
  });

  it('never marks a server ready when the rebalance fails', async () => {
    const { ops, calls } = fakeOps({ failOn: 'rebalance:worker', placements: placed() });
    await expect(
      runScale(applyScale({ plan: twoNew(), fleet: fleet(), options: DEFAULTS }), ops),
    ).rejects.toThrow('rebalance failed');
    expect(calledWith(calls, 'markReady')).toEqual([]);
  });

  it('never marks a pending server of an earlier run ready when its setup, deploy or rebalance fails', async () => {
    const live = [server(1), pendingServer(2)];
    const same = { api: NAMES([1, 2]), worker: NAMES([1, 2]) };
    for (const failOn of ['setup:shop-web-2', 'deploy:api:shop-web-2', 'rebalance:worker', 'waitForSsh:shop-web-2']) {
      const { ops, calls } = fakeOps({ failOn, placements: [same, same] });
      await expect(
        runScale(applyScale({ plan: planOf(live, 2), fleet: fleet(), options: DEFAULTS }), ops),
      ).rejects.toThrow('boom');
      expect(calledWith(calls, 'markReady')).toEqual([]);
      expect(calledWith(calls, 'create')).toEqual([]);
      expect(calledWith(calls, 'destroy')).toEqual([]);
    }
  });

  it('finishes a pending server from an earlier run: record, ssh, setup, deploy its apps, rebalance, ready', async () => {
    const plan = planOf([server(1), pendingServer(2)], 2);
    expect(plan.finish.map((entry) => entry.name)).toEqual(NAMES([2]));
    const same = { api: NAMES([1, 2]), worker: NAMES([1, 2]) };
    const { ops, calls, states } = fakeOps({ placements: [same, same] });

    const report = await runScale(applyScale({ plan, fleet: fleet(), options: DEFAULTS }), ops);

    expect(calls.filter((call) => call !== 'placements')).toEqual([
      'saveState',
      'waitForSsh:shop-web-2',
      'setup:shop-web-2',
      'firewall:shop-web-2',
      // The run that created shop-web-2 failed before shop-web-1 became a replica,
      // so this run reshapes it: the only older server next to a pending one.
      'setup:shop-web-1',
      'deploy:api:shop-web-2',
      'deploy:worker:shop-web-2',
      'deploy:api:shop-web-1',
      'deploy:worker:shop-web-1',
      'rebalance:api',
      'rebalance:worker',
      'markReady:shop-web-2',
    ]);
    expect(states).toEqual([NAMES([1, 2])]);
    expect(report.finished).toEqual(NAMES([2]));
    expect(report.created).toEqual([]);
    expect(report.removed).toEqual([]);
    expect(report.deployed).toEqual([
      { app: 'api', server: 'shop-web-2' },
      { app: 'worker', server: 'shop-web-2' },
      { app: 'api', server: 'shop-web-1' },
      { app: 'worker', server: 'shop-web-1' },
    ]);
    expect(calledWith(calls, 'create')).toEqual([]);
    expect(calledWith(calls, 'destroy')).toEqual([]);
  });

  it('does not deploy an app twice on a pending server the placements also show as gained', async () => {
    const plan = planOf([server(1), pendingServer(2)], 2);
    const { ops, calls } = fakeOps({
      placements: [
        { api: NAMES([1]), worker: NAMES([1]) },
        { api: NAMES([1, 2]), worker: NAMES([1, 2]) },
      ],
    });
    const report = await runScale(applyScale({ plan, fleet: fleet(), options: DEFAULTS }), ops);
    expect(calledWith(calls, 'deploy')).toEqual([
      'deploy:api:shop-web-2',
      'deploy:worker:shop-web-2',
      'deploy:api:shop-web-1',
      'deploy:worker:shop-web-1',
    ]);
    expect(report.deployed).toHaveLength(4);
  });

  it('deploys only the apps the config places on the pending server', async () => {
    const plan = planOf([server(1), pendingServer(2)], 2);
    const { ops, calls } = fakeOps({
      placements: [
        { api: NAMES([1, 2]), worker: NAMES([1]) },
        { api: NAMES([1, 2]), worker: NAMES([1]) },
      ],
    });
    await runScale(applyScale({ plan, fleet: fleet(), options: DEFAULTS }), ops);
    // worker stays on one server, so only api is reshaped on shop-web-1.
    expect(calledWith(calls, 'deploy')).toEqual(['deploy:api:shop-web-2', 'deploy:api:shop-web-1']);
    expect(calledWith(calls, 'markReady')).toEqual(['markReady:shop-web-2']);
  });

  it('creates the missing servers before it sets the pending one up, and makes both ready', async () => {
    const plan = planOf([pendingServer(1)], 2, fleet({ apps: [{ name: 'api', replicas: 2 }] }));
    expect(plan.create).toEqual(NAMES([2]));
    const { ops, calls } = fakeOps({ placements: [{ api: NAMES([1]) }, { api: NAMES([1, 2]) }] });
    const report = await runScale(
      applyScale({ plan, fleet: fleet({ apps: [{ name: 'api', replicas: 2 }] }), options: DEFAULTS }),
      ops,
    );
    const order = calls.filter((call) => call !== 'placements');
    // Setting shop-web-1 up first would load a config that asks for 2 replicas on a fleet of 1.
    expect(order.indexOf('create:shop-web-2')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('create:shop-web-2')).toBeLessThan(order.indexOf('setup:shop-web-1'));
    expect(order.indexOf('setup:shop-web-1')).toBeLessThan(order.indexOf('setup:shop-web-2'));
    // Both servers are new to this run, so nothing is reshaped.
    expect(calledWith(calls, 'deploy')).toEqual(['deploy:api:shop-web-2', 'deploy:api:shop-web-1']);
    expect(order.indexOf('markReady:shop-web-1')).toBeGreaterThan(order.indexOf('rebalance:api'));
    expect(order.indexOf('markReady:shop-web-2')).toBeGreaterThan(order.indexOf('rebalance:api'));
    expect(report.finished).toEqual(NAMES([1, 2]));
  });

  it('with deploy off sets nothing up, and leaves created and pending servers pending', async () => {
    const created = fakeOps({ placements: [{ api: NAMES([1]) }, { api: NAMES([1, 2, 3]) }] });
    const first = await runScale(
      applyScale({ plan: twoNew(), fleet: fleet(), options: { ...DEFAULTS, deploy: false } }),
      created.ops,
    );
    expect(calledWith(created.calls, 'markReady')).toEqual([]);
    expect(calledWith(created.calls, 'setup')).toEqual([]);
    expect(first.finished).toEqual([]);

    const waiting = fakeOps({ placements: [{ api: NAMES([1, 2]) }, { api: NAMES([1, 2]) }] });
    const second = await runScale(
      applyScale({
        plan: planOf([server(1), pendingServer(2)], 2),
        fleet: fleet(),
        options: { ...DEFAULTS, deploy: false },
      }),
      waiting.ops,
    );
    expect(waiting.calls.filter((call) => call !== 'placements')).toEqual(['saveState']);
    expect(second.finished).toEqual([]);
    expect(second.deployed).toEqual([]);
  });

  it('makes a pending server ready before it asks to delete, and still deletes only what the plan removes', async () => {
    const plan = planOf([pendingServer(1), server(2), server(3)], 2);
    expect(plan.finish.map((entry) => entry.name)).toEqual(NAMES([1]));
    expect(plan.remove.map((entry) => entry.name)).toEqual(NAMES([3]));
    const { ops, calls } = fakeOps({ confirmAnswer: false });
    const report = await runScale(applyScale({ plan, fleet: fleet(), options: DEFAULTS }), ops);
    expect(calls.indexOf('markReady:shop-web-1')).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf('markReady:shop-web-1')).toBeLessThan(calls.indexOf('confirm'));
    expect(calledWith(calls, 'markReady')).toEqual(['markReady:shop-web-1']);
    expect(calledWith(calls, 'destroy')).toEqual([]);
    expect(report.finished).toEqual(NAMES([1]));
    expect(report.left).toEqual(NAMES([3]));
  });

  it('never marks ready a pending server the plan removes', async () => {
    const plan = planOf([server(1), server(2), pendingServer(3)], 2);
    expect(plan.finish).toEqual([]);
    const { ops, calls } = fakeOps();
    const report = await runScale(
      applyScale({ plan, fleet: fleet(), options: { ...DEFAULTS, yes: true } }),
      ops,
    );
    expect(calledWith(calls, 'markReady')).toEqual([]);
    expect(calledWith(calls, 'destroy')).toEqual(['destroy:shop-web-3']);
    expect(report.finished).toEqual([]);
  });

  it('never destroys a server only because it is pending', async () => {
    const plan = planOf([pendingServer(1), pendingServer(2), server(3)], 3);
    const same = { api: NAMES([1, 2, 3]), worker: NAMES([1, 2, 3]) };
    const { ops, calls } = fakeOps({ placements: [same, same] });
    const report = await runScale(
      applyScale({ plan, fleet: fleet(), options: { ...DEFAULTS, yes: true } }),
      ops,
    );
    expect(calledWith(calls, 'destroy')).toEqual([]);
    expect(report.finished).toEqual(NAMES([1, 2]));
    expect(report.removed).toEqual([]);
  });

  it('refuses a plan that finishes a server it removes, before touching anything', async () => {
    const base = planOf([server(1), server(2), pendingServer(3)], 2);
    const broken: ScalePlan = { ...base, finish: base.remove };
    const { ops, calls } = fakeOps();
    await expect(
      runScale(applyScale({ plan: broken, fleet: fleet(), options: { ...DEFAULTS, yes: true } }), ops),
    ).rejects.toThrow('finishes a server it does not keep');
    expect(calls).toEqual([]);
  });

  it('stops without a markReady when marking one server fails, and deletes nothing', async () => {
    const plan = planOf([pendingServer(1), server(2), server(3)], 2);
    const { ops, calls } = fakeOps({ failOn: 'markReady:shop-web-1' });
    await expect(
      runScale(applyScale({ plan, fleet: fleet(), options: { ...DEFAULTS, yes: true } }), ops),
    ).rejects.toThrow('markReady');
    expect(calledWith(calls, 'destroy')).toEqual([]);
  });
});

/** A raw SSH public key blob: a length-prefixed type name, then the key bytes. */
const HOST_KEY = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 2, 7, 7])]);

describe('liveScaleOps', () => {
  const ENV = { SOME_TOKEN: 'secret-for-tests' };

  function liveOps(extra: Partial<Parameters<typeof liveScaleOps>[0]> = {}): ScaleOps['Service'] {
    return liveScaleOps({
      cwd: '/nonexistent',
      project: PROJECT,
      env: ENV,
      sleep: () => Promise.resolve(),
      hostKey: () => Promise.resolve(HOST_KEY),
      ...extra,
    });
  }

  function fleetOf(provider: ReturnType<typeof fakeProvider>['provider']): ProviderFleet {
    return fleet({ provider });
  }

  it('connects the fleet\'s provider once, with the project, the fleet and the environment', async () => {
    const fake = fakeProvider({ servers: [server(1)] });
    const ops = liveOps();
    const web = fleetOf(fake.provider);
    await runScale(ops.listLive(web), ops);
    await runScale(ops.listLive(web), ops);
    await runScale(ops.create('shop-web-2', web), ops);
    expect(fake.calls.connect).toEqual([{ project: PROJECT, fleet: 'web', env: ENV }]);
  });

  it('maps a failed connect to the connect step and touches nothing', async () => {
    const fake = fakeProvider({ connectFails: 'SOME_TOKEN is not set' });
    const ops = liveOps();
    await expect(runScale(ops.listLive(fleetOf(fake.provider)), ops)).rejects.toThrow(
      'scale: connect failed: SOME_TOKEN is not set',
    );
    expect(fake.calls.list).toBe(0);
    expect(fake.calls.create).toEqual([]);
    expect(fake.calls.destroy).toEqual([]);
  });

  it('lists, creates, marks ready and destroys through the provider, with the same step names on failure', async () => {
    const fake = fakeProvider({ servers: [server(1), pendingServer(2)] });
    const ops = liveOps();
    const web = fleetOf(fake.provider);
    const listed = await runScale(ops.listLive(web), ops);
    expect(listed.map((entry) => entry.name)).toEqual(NAMES([1, 2]));
    const created = await runScale(ops.create('shop-web-3', web), ops);
    expect(created.pending).toBe(true);
    await runScale(ops.markReady(created, web), ops);
    await runScale(ops.destroy(listed[0] ?? server(1), web), ops);
    expect(fake.calls.markReady).toEqual([created.id]);
    expect(fake.calls.destroy).toEqual(['1']);
    expect(fake.servers.map((entry) => entry.name)).toEqual(['shop-web-2', 'shop-web-3']);

    const failing: ReturnType<typeof fakeProvider>['provider'] = {
      ...fake.provider,
      connect: () =>
        Promise.resolve({
          list: () => Promise.reject(new Error('list down')),
          create: () => Promise.reject(new Error('create down')),
          markReady: () => Promise.reject(new Error('ready down')),
          destroy: () => Promise.reject(new Error('destroy down')),
        }),
    };
    const broken = liveOps();
    const down = fleetOf(failing);
    await expect(runScale(broken.listLive(down), broken)).rejects.toThrow('scale: list failed: list down');
    await expect(runScale(broken.create('shop-web-9', down), broken)).rejects.toThrow(
      'scale: create on shop-web-9 failed: create down',
    );
  });

  it('refuses to destroy a server this run did not list or create, and does not call the provider', async () => {
    const fake = fakeProvider({ servers: [server(1)] });
    const ops = liveOps();
    const web = fleetOf(fake.provider);
    await runScale(ops.listLive(web), ops);
    const stranger = server(9);
    await expect(runScale(ops.destroy(stranger, web), ops)).rejects.toThrow('refusing to delete shop-web-9');
    await expect(runScale(ops.destroy(stranger, web), ops)).rejects.toThrow('scale: destroy on shop-web-9 failed');
    expect(fake.calls.destroy).toEqual([]);
  });

  it('refuses to destroy before anything was listed, even a server the provider has', async () => {
    const fake = fakeProvider({ servers: [server(1)] });
    const ops = liveOps();
    await expect(runScale(ops.destroy(server(1), fleetOf(fake.provider)), ops)).rejects.toThrow('refusing to delete');
    expect(fake.calls.destroy).toEqual([]);
  });

  it('refuses to mark ready a server this run did not list or create, and does not call the provider', async () => {
    const fake = fakeProvider({ servers: [pendingServer(1)] });
    const ops = liveOps();
    const web = fleetOf(fake.provider);
    await runScale(ops.listLive(web), ops);
    await expect(runScale(ops.markReady(pendingServer(9), web), ops)).rejects.toThrow('refusing to change shop-web-9');
    await expect(runScale(ops.markReady(pendingServer(9), web), ops)).rejects.toThrow('scale: ready on shop-web-9 failed');
    expect(fake.calls.markReady).toEqual([]);
  });

  it('keeps the ids of each fleet apart: a server of another fleet is refused', async () => {
    const a = fakeProvider({ servers: [server(1)] });
    const b = fakeProvider({ servers: [server(2)] });
    const ops = liveOps();
    const web = fleet({ name: 'web', provider: a.provider });
    const jobs = fleet({ name: 'jobs', provider: b.provider });
    await runScale(ops.listLive(web), ops);
    await runScale(ops.listLive(jobs), ops);
    await expect(runScale(ops.destroy(server(2), web), ops)).rejects.toThrow('refusing to delete');
    expect(a.calls.destroy).toEqual([]);
    await runScale(ops.destroy(server(2), jobs), ops);
    expect(b.calls.destroy).toEqual(['2']);
  });

  it('waits for SSH as the provider user, falls back to root, and gives up after 180 seconds', async () => {
    const attempts: string[] = [];
    const probe = vi.fn(async (ssh: { user: string; host: string }) => {
      attempts.push(ssh.user);
      if (ssh.user !== 'root') {
        throw new Error('denied');
      }
    });
    const cwd = await mkdtemp(join(tmpdir(), 'shipnode-scale-'));
    const ops = liveOps({ sshProbe: probe, cwd });
    const entry: ProviderServer = { name: 'shop-web-1', id: '1', host: '10.0.0.1' };
    await runScale(ops.waitForSsh(entry, fleet()), ops);
    expect(attempts).toEqual(['deploy', 'root']);

    const never = vi.fn(async () => {
      throw new Error('down');
    });
    const sleeps: number[] = [];
    const slow = liveOps({
      sshProbe: never,
      sleep: (ms: number) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    });
    await expect(runScale(slow.waitForSsh(entry, fleet()), slow)).rejects.toThrow('scale: ssh on shop-web-1 failed');
    expect(sleeps).toHaveLength(36);
    expect(sleeps.every((ms) => ms === 5000)).toBe(true);
  });

  it('logs in with the identity file and user the provider declares', async () => {
    const seen: { user: string; identityFile?: string }[] = [];
    const probe = vi.fn(async (ssh: { user: string; identityFile?: string }) => {
      seen.push({ user: ssh.user, ...(ssh.identityFile === undefined ? {} : { identityFile: ssh.identityFile }) });
    });
    const cwd = await mkdtemp(join(tmpdir(), 'shipnode-scale-'));
    const ops = liveOps({ sshProbe: probe, cwd });
    const web = fleetOf(fakeProvider({ ssh: { user: 'ops', identityFile: '/keys/web' } }).provider);
    await runScale(ops.waitForSsh({ name: 'shop-web-1', id: '1', host: '10.0.0.1' }, web), ops);
    expect(seen).toEqual([{ user: 'ops', identityFile: '/keys/web' }]);
  });

  it('records the host key of a server on first contact, replacing an older key for the same address', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'shipnode-scale-'));
    await mkdir(join(cwd, '.shipnode'));
    await writeFile(join(cwd, '.shipnode/known_hosts'), '10.0.0.1 ssh-ed25519 OLDKEY\n10.0.0.9 ssh-ed25519 OTHER\n');
    const ops = liveOps({ sshProbe: () => Promise.resolve(), cwd });
    await runScale(ops.waitForSsh({ name: 'shop-web-1', id: '1', host: '10.0.0.1' }, fleet()), ops);
    expect(await readFile(join(cwd, '.shipnode/known_hosts'), 'utf8')).toBe(
      `10.0.0.9 ssh-ed25519 OTHER\n10.0.0.1 ssh-ed25519 ${HOST_KEY.toString('base64')}\n`,
    );
  });

  it('retries when reading the host key fails once, then records it', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'shipnode-scale-'));
    const hostKey = vi
      .fn<(host: string) => Promise<Buffer>>()
      .mockRejectedValueOnce(new Error('handshake timeout'))
      .mockResolvedValue(HOST_KEY);
    const sleeps: number[] = [];
    const ops = liveOps({
      cwd,
      hostKey,
      sshProbe: () => Promise.resolve(),
      sleep: (ms: number) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    });
    await runScale(ops.waitForSsh({ name: 'shop-web-1', id: '1', host: '10.0.0.1' }, fleet()), ops);
    expect(hostKey).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([5000]);
    expect(await readFile(join(cwd, '.shipnode/known_hosts'), 'utf8')).toBe(
      `10.0.0.1 ssh-ed25519 ${HOST_KEY.toString('base64')}\n`,
    );
  });

  it('says the host key could not be read when login works but every read fails', async () => {
    const hostKey = vi.fn(() => Promise.reject(new Error('handshake timeout')));
    const ops = liveOps({ sshProbe: () => Promise.resolve(), hostKey });
    await expect(
      runScale(ops.waitForSsh({ name: 'shop-web-1', id: '1', host: '10.0.0.1' }, fleet()), ops),
    ).rejects.toThrow('could not read the host key of 10.0.0.1 after 180 seconds');
    expect(hostKey).toHaveBeenCalledTimes(36);
  });

  it('fails the ssh step, and never reads a key, when the server cannot be reached', async () => {
    const hostKey = vi.fn(() => Promise.resolve(HOST_KEY));
    const ops = liveOps({ sshProbe: () => Promise.reject(new Error('down')), hostKey });
    await expect(
      runScale(ops.waitForSsh({ name: 'shop-web-1', id: '1', host: '10.0.0.1' }, fleet()), ops),
    ).rejects.toThrow('scale: ssh on shop-web-1 failed');
    expect(hostKey).not.toHaveBeenCalled();
  });

  it('drops the host key of a server when it leaves the state file', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'shipnode-scale-'));
    await mkdir(join(cwd, '.shipnode'));
    await writeFile(join(cwd, '.shipnode/known_hosts'), '10.0.0.1 ssh-ed25519 ONE\n10.0.0.2 ssh-ed25519 TWO\n');
    const ops = liveOps({ cwd });
    await runScale(ops.saveState('web', [{ name: 'shop-web-1', id: '1', host: '10.0.0.1' }]), ops);
    expect(await readFile(join(cwd, '.shipnode/known_hosts'), 'utf8')).toBe('10.0.0.1 ssh-ed25519 ONE\n');
  });
});
