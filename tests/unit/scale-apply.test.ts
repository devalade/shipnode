import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import type { ProviderFleet } from '../../src/compose/provider-fleets.js';
import type { ProviderServer } from '../../src/config/provider-state.js';
import type { HetznerServer } from '../../src/domain/hetzner/client.js';
import { applyScale, type ScaleOptions } from '../../src/domain/scale/apply.js';
import { ScaleFailed } from '../../src/domain/scale/errors.js';
import { planScale, type ScalePlan } from '../../src/domain/scale/plan.js';
import { liveScaleOps, runScale } from '../../src/domain/scale/run.js';
import type { ScaleOps } from '../../src/domain/scale/services.js';

const PROJECT = 'shop';

function fleet(overrides: Partial<ProviderFleet> = {}): ProviderFleet {
  return {
    name: 'web',
    hetzner: { type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'], image: 'ubuntu-24.04', user: 'deploy' },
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

function server(index: number): HetznerServer {
  return {
    id: index,
    name: `shop-web-${index}`,
    status: 'running',
    ipv4: `10.0.0.${index}`,
    privateIps: [],
    labels: { 'shipnode.project': PROJECT, 'shipnode.fleet': 'web' },
    created: undefined,
  };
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
    networkId: () => step('networkId', undefined),
    create: (name) => {
      const index = Number(name.split('-').pop());
      return step(`create:${name}`, server(index));
    },
    destroy: (target) => step(`destroy:${target.name}`, undefined),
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
    deploy: (app, name) => step(`deploy:${app}:${name}`, undefined),
    rebalance: (app) => step(`rebalance:${app}`, undefined),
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

function planOf(live: HetznerServer[], wanted: number, f: ProviderFleet = fleet()): ScalePlan {
  return planScale({
    project: PROJECT,
    fleet: { ...f, apps: [{ name: 'api', replicas: wanted, autoscale: undefined }] },
    recorded: live.map((entry) => ({ name: entry.name, id: entry.id, host: entry.ipv4 ?? '' })),
    live,
  });
}

const calledWith = (calls: string[], prefix: string): string[] => calls.filter((call) => call.startsWith(prefix));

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

    const report = await runScale(applyScale({ plan, fleet: fleet(), networkId: undefined, options: DEFAULTS }), ops);

    expect(states).toEqual([NAMES([1, 2]), NAMES([1, 2, 3])]);
    expect(calls.filter((call) => call !== 'placements')).toEqual([
      'create:shop-web-2',
      'saveState',
      'waitForSsh:shop-web-2',
      'setup:shop-web-2',
      'create:shop-web-3',
      'saveState',
      'waitForSsh:shop-web-3',
      'setup:shop-web-3',
      'deploy:api:shop-web-2',
      'deploy:api:shop-web-3',
      'deploy:worker:shop-web-2',
      'deploy:worker:shop-web-3',
      'rebalance:api',
      'rebalance:worker',
    ]);
    expect(report.created).toEqual(NAMES([2, 3]));
    expect(report.deployed).toEqual([
      { app: 'api', server: 'shop-web-2' },
      { app: 'api', server: 'shop-web-3' },
      { app: 'worker', server: 'shop-web-2' },
      { app: 'worker', server: 'shop-web-3' },
    ]);
    expect(report.removed).toEqual([]);
    expect(report.orphaned).toEqual([]);
  });

  it('treats an app the config could not place before as gaining all its servers (first servers of a fleet)', async () => {
    const plan = planOf([], 1, fleet({ apps: [{ name: 'api', replicas: 1 }] }));
    const { ops, calls } = fakeOps({ placements: [{}, { api: NAMES([1]) }] });
    const report = await runScale(
      applyScale({ plan, fleet: fleet({ apps: [{ name: 'api', replicas: 1 }] }), networkId: undefined, options: DEFAULTS }),
      ops,
    );
    expect(calledWith(calls, 'deploy')).toEqual(['deploy:api:shop-web-1']);
    expect(report.deployed).toEqual([{ app: 'api', server: 'shop-web-1' }]);
  });

  it('keeps the first server recorded and deploys nothing when the second create fails', async () => {
    const plan = planOf([], 2, fleet({ apps: [{ name: 'api', replicas: 2 }] }));
    const { ops, calls, states } = fakeOps({ failOn: 'create:shop-web-2', placements: [{}, { api: NAMES([1, 2]) }] });

    await expect(
      runScale(applyScale({ plan, fleet: fleet({ apps: [{ name: 'api', replicas: 2 }] }), networkId: undefined, options: DEFAULTS }), ops),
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
      runScale(applyScale({ plan, fleet: fleet({ apps: [{ name: 'api', replicas: 1 }] }), networkId: undefined, options: DEFAULTS }), ops),
    ).rejects.toThrow('setup failed');
    expect(states).toEqual([NAMES([1])]);
    expect(calls.indexOf('saveState')).toBeLessThan(calls.indexOf('setup:shop-web-1'));
    expect(calledWith(calls, 'deploy')).toEqual([]);
  });

  it('with deploy off only creates and records', async () => {
    const plan = planOf([server(1)], 3);
    const { ops, calls, states } = fakeOps({ placements: [{ api: NAMES([1]) }, { api: NAMES([1, 2, 3]) }] });
    const report = await runScale(
      applyScale({ plan, fleet: fleet(), networkId: undefined, options: { ...DEFAULTS, deploy: false } }),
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

    const report = await runScale(applyScale({ plan, fleet: fleet(), networkId: undefined, options: { ...DEFAULTS, yes: true } }), ops);

    expect(states).toEqual([NAMES([1, 2])]);
    const trimmed = calls.filter((call) => call !== 'placements');
    expect(trimmed).toEqual(['saveState', 'rebalance:api', 'rebalance:worker', 'destroy:shop-web-3']);
    expect(report.removed).toEqual(NAMES([3]));
    expect(report.left).toEqual([]);
    expect(report.orphaned).toEqual([]);
    expect(calls).not.toContain('confirm');
  });

  it('still rebalances on a scale down with deploy off, but deploys nothing', async () => {
    const plan = planOf(live, 2);
    const { ops, calls } = fakeOps({ placements });
    await runScale(applyScale({ plan, fleet: fleet(), networkId: undefined, options: { yes: true, keepServers: false, deploy: false } }), ops);
    expect(calledWith(calls, 'rebalance')).toEqual(['rebalance:api', 'rebalance:worker']);
    expect(calledWith(calls, 'deploy')).toEqual([]);
    expect(calls.indexOf('rebalance:worker')).toBeLessThan(calls.indexOf('destroy:shop-web-3'));
  });

  it('asks once, and destroys nothing and reports left when the answer is no', async () => {
    const plan = planOf([server(1), server(2), server(3), server(4)], 2);
    const { ops, calls, asked } = fakeOps({ confirmAnswer: false });
    const report = await runScale(applyScale({ plan, fleet: fleet(), networkId: undefined, options: DEFAULTS }), ops);
    expect(asked).toEqual(['Delete 2 server(s) at Hetzner: shop-web-4, shop-web-3? This cannot be undone.']);
    expect(calledWith(calls, 'destroy')).toEqual([]);
    expect(report.left).toEqual(NAMES([4, 3]));
    expect(report.removed).toEqual([]);
  });

  it('destroys each removed server after a yes', async () => {
    const plan = planOf([server(1), server(2), server(3), server(4)], 2);
    const { ops, calls } = fakeOps({ confirmAnswer: true });
    const report = await runScale(applyScale({ plan, fleet: fleet(), networkId: undefined, options: DEFAULTS }), ops);
    expect(calledWith(calls, 'destroy')).toEqual(['destroy:shop-web-4', 'destroy:shop-web-3']);
    expect(report.removed).toEqual(NAMES([4, 3]));
  });

  it('with keepServers destroys nothing, never asks, and reports the servers as left', async () => {
    const plan = planOf(live, 2);
    const { ops, calls, states } = fakeOps({ placements });
    const report = await runScale(
      applyScale({ plan, fleet: fleet(), networkId: undefined, options: { ...DEFAULTS, keepServers: true } }),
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
      runScale(applyScale({ plan, fleet: fleet(), networkId: undefined, options: { ...DEFAULTS, yes: true } }), ops),
    ).rejects.toThrow('scale: rebalance failed: boom');
    expect(calledWith(calls, 'destroy')).toEqual([]);
    expect(calls).not.toContain('confirm');
    expect(states).toEqual([NAMES([1, 2])]);
  });

  it('never destroys when saving the state fails', async () => {
    const plan = planOf(live, 2);
    const { ops, calls } = fakeOps({ placements, failOn: 'saveState' });
    await expect(
      runScale(applyScale({ plan, fleet: fleet(), networkId: undefined, options: { ...DEFAULTS, yes: true } }), ops),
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
      runScale(applyScale({ plan, fleet: fleet(), networkId: undefined, options: { ...DEFAULTS, yes: true } }), ops),
    ).rejects.toThrow('deploy');
    expect(calledWith(calls, 'destroy')).toEqual([]);
    expect(calledWith(calls, 'rebalance')).toEqual([]);
  });

  it('only ever destroys servers of plan.remove', async () => {
    const plan = planOf([server(1), server(2), server(3), server(4)], 2);
    const { ops, calls } = fakeOps();
    await runScale(applyScale({ plan, fleet: fleet(), networkId: undefined, options: { ...DEFAULTS, yes: true } }), ops);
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
      runScale(applyScale({ plan: broken, fleet: fleet(), networkId: undefined, options: { ...DEFAULTS, yes: true } }), ops),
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
      applyScale({ plan, fleet: fleet(), networkId: undefined, options: { ...DEFAULTS, yes: true, deploy: true } }),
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
      applyScale({ plan: adopted, fleet: fleet(), networkId: undefined, options: DEFAULTS }),
      rebalanced.ops,
    );
    expect(second.orphaned).toEqual([{ app: 'api', server: 'shop-web-2' }]);
  });
});

describe('applyScale: nothing to create or remove', () => {
  it('does nothing at all when there is nothing to do', async () => {
    const plan = planOf([server(1), server(2), server(3)], 3);
    const { ops, calls } = fakeOps();
    const report = await runScale(applyScale({ plan, fleet: fleet(), networkId: undefined, options: DEFAULTS }), ops);
    expect(calls).toEqual([]);
    expect(report).toEqual({ created: [], removed: [], left: [], deployed: [], orphaned: [] });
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
    const report = await runScale(applyScale({ plan, fleet: fleet(), networkId: undefined, options: DEFAULTS }), ops);
    expect(calls.filter((call) => call !== 'placements')).toEqual(['saveState']);
    expect(states).toEqual([NAMES([1, 2])]);
    expect(report).toEqual({ created: [], removed: [], left: [], deployed: [], orphaned: [] });
  });

  it('repairs the state file when the plan has only stale entries', async () => {
    const plan = planScale({
      project: PROJECT,
      fleet: fleet(),
      wantedTotal: 1,
      recorded: [{ name: 'shop-web-1', id: 1, host: '10.0.0.1' }, { name: 'gone', id: 99, host: '10.0.0.99' }],
      live: [server(1)],
    });
    expect(plan.stale).toHaveLength(1);
    const { ops, calls, states } = fakeOps();
    await runScale(applyScale({ plan, fleet: fleet(), networkId: undefined, options: DEFAULTS }), ops);
    expect(calls.filter((call) => call !== 'placements')).toEqual(['saveState']);
    expect(states).toEqual([NAMES([1])]);
  });
});

describe('liveScaleOps', () => {
  function liveOps(fetchImpl: typeof fetch, extra: Partial<Parameters<typeof liveScaleOps>[0]> = {}): ScaleOps['Service'] {
    return liveScaleOps({
      cwd: '/nonexistent',
      project: PROJECT,
      token: 'test-token',
      endpoint: 'http://hetzner.invalid',
      fetch: fetchImpl,
      sleep: () => Promise.resolve(),
      ...extra,
    });
  }

  it('refuses to destroy a server without this project\'s labels, and calls no API', async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    const ops = liveOps(fetchSpy);
    const stranger: HetznerServer = { ...server(1), labels: {} };
    const other: HetznerServer = { ...server(2), labels: { 'shipnode.project': 'other', 'shipnode.fleet': 'web' } };
    await expect(runScale(ops.destroy(stranger), ops)).rejects.toThrow('refusing to delete');
    await expect(runScale(ops.destroy(other), ops)).rejects.toThrow('refusing to delete');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('lists only servers carrying both labels, even if the API returns others', async () => {
    const answer = (labels: Record<string, string>, id: number): unknown => ({
      id,
      name: `shop-web-${id}`,
      status: 'running',
      public_net: { ipv4: { ip: `10.0.0.${id}` } },
      private_net: [],
      labels,
    });
    const fetchSpy = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          servers: [
            answer({ 'shipnode.project': PROJECT, 'shipnode.fleet': 'web' }, 1),
            answer({ 'shipnode.project': PROJECT }, 2),
            answer({ 'shipnode.project': 'other', 'shipnode.fleet': 'web' }, 3),
          ],
          meta: { pagination: { next_page: null } },
        }),
        { status: 200 },
      ),
    );
    const ops = liveOps(fetchSpy);
    const result = await runScale(ops.listLive(fleet()), ops);
    expect(result.map((entry) => entry.id)).toEqual([1]);
    const url = fetchSpy.mock.calls[0]?.[0];
    expect(String(url)).toContain('label_selector=');
  });

  it('waits for SSH as the fleet user, falls back to root, and gives up after 180 seconds', async () => {
    const attempts: string[] = [];
    const probe = vi.fn(async (ssh: { user: string; host: string }) => {
      attempts.push(ssh.user);
      if (ssh.user !== 'root') {
        throw new Error('denied');
      }
    });
    const ops = liveOps(vi.fn<typeof fetch>(), { sshProbe: probe });
    const entry: ProviderServer = { name: 'shop-web-1', id: 1, host: '10.0.0.1' };
    await runScale(ops.waitForSsh(entry, fleet()), ops);
    expect(attempts).toEqual(['deploy', 'root']);

    const never = vi.fn(async () => {
      throw new Error('down');
    });
    const sleeps: number[] = [];
    const slow = liveOps(vi.fn<typeof fetch>(), {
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
});
