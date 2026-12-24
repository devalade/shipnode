import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cause, Effect, Exit } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { composition, compileComposition, runCompose } from '../../src/compose/compile.js';
import { CompositionInvalid, type CompositionIssue } from '../../src/compose/errors.js';
import { listProviderFleets, type ProviderFleet } from '../../src/compose/provider-fleets.js';
import { backend, fleet } from '../../src/compose/resources.js';
import { hetzner } from '../../src/domain/hetzner/provider.js';
import { applyScale, type ScaleOptions } from '../../src/domain/scale/apply.js';
import { ScaleFailed } from '../../src/domain/scale/errors.js';
import { planScale } from '../../src/domain/scale/plan.js';
import { liveScaleOps, runScale } from '../../src/domain/scale/run.js';
import type { ScaleOps } from '../../src/domain/scale/services.js';
import { fakeProvider, providedServer } from '../testing/fake-provider.js';

const mocks = vi.hoisted(() => ({
  loadProviderFleets: vi.fn(),
  ui: { heading: vi.fn(), info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../src/config/loader.js', () => ({
  loadProviderFleets: mocks.loadProviderFleets,
  loadConfig: vi.fn(),
}));
vi.mock('../../src/config/project-name.js', () => ({ readProjectName: async () => 'shop' }));
vi.mock('../../src/cli/ui.js', () => ({ ui: mocks.ui }));

const { cmdScale } = await import('../../src/cli/commands/scale.js');

async function issuesOf(value: ReturnType<typeof composition>, providerServers = {}): Promise<readonly CompositionIssue[]> {
  const exit = await Effect.runPromiseExit(compileComposition(value, { providerServers }));
  if (Exit.isSuccess(exit)) {
    return [];
  }
  const error = Cause.squash(exit.cause);
  if (error instanceof CompositionInvalid) {
    return error.issues;
  }
  throw error;
}

describe('a fleet with a provider that is not Hetzner', () => {
  it('compiles: the servers come from the state file and the login from provider.ssh', () => {
    const fake = fakeProvider({ ssh: { user: 'ops', identityFile: '/keys/fake' } });
    const web = fleet('web').provider(fake.provider).balancer();
    const api = backend('api').on(web).replicas(2).domain('api.example.com');

    const config = runCompose(composition([api]), {
      providerServers: {
        web: [
          { name: 'shop-web-1', id: 'a1', host: '203.0.113.10', privateAddress: '10.0.0.2' },
          { name: 'shop-web-2', id: 'a2', host: '203.0.113.11' },
        ],
      },
    });

    expect(config.servers['shop-web-1']).toEqual({
      host: '203.0.113.10',
      privateAddress: '10.0.0.2',
      user: 'ops',
      port: 22,
      identityFile: '/keys/fake',
    });
    expect(config.apps[0]?.on).toEqual(['shop-web-1', 'shop-web-2']);
    expect(config.apps[0]?.balancer).toEqual({ on: 'shop-web-1' });
  });

  it('turns every problem the provider reports into an issue on the fleet, without a network call', async () => {
    const fake = fakeProvider({ problems: ['fake() needs a region', 'fake() needs an API key name'] });
    const web = fleet('web').provider(fake.provider);
    const issues = await issuesOf(
      composition([backend('api').on(web).replicas(1).domain('api.example.com')]),
      { web: [{ name: 'w-1', id: '1', host: '203.0.113.1' }] },
    );

    expect(issues).toEqual([
      { resource: 'fleet:web', message: 'fake() needs a region', hint: '' },
      { resource: 'fleet:web', message: 'fake() needs an API key name', hint: '' },
    ]);
    expect(fake.calls.connect).toEqual([]);
  });

  it('asks an app on it for its replicas, and an empty one points at shipnode scale', async () => {
    const web = fleet('web').provider(fakeProvider().provider);
    expect(await issuesOf(composition([backend('api').on(web)]))).toEqual([
      {
        resource: 'app:api',
        message: 'runs on fleet:web, whose servers a provider creates, and must say how many replicas it wants',
        hint: 'call .replicas(n)',
      },
    ]);
    expect(await issuesOf(composition([backend('api').on(web).replicas(1).domain('api.example.com')]))).toEqual([
      { resource: 'app:api', message: 'runs on fleet:web which has no servers yet', hint: 'run: shipnode scale web' },
    ]);
  });

  it('allows autoscale() and refuses it without a provider', async () => {
    const web = fleet('web').provider(fakeProvider().provider).balancer();
    const limits = { min: 2, max: 4, load: 70 };
    const servers = { web: [{ name: 'w-1', id: '1', host: '203.0.113.1' }, { name: 'w-2', id: '2', host: '203.0.113.2' }] };
    expect(await issuesOf(composition([backend('api').on(web).autoscale(limits).domain('api.example.com')]), servers)).toEqual([]);
    const plain = fleet('plain');
    expect((await issuesOf(composition([backend('api').on(plain).autoscale(limits).domain('api.example.com')]))).map((issue) => issue.message)).toContain(
      'autoscale() needs a fleet with a provider',
    );
  });

  it('is listed for scale with its provider', () => {
    const fake = fakeProvider({ name: 'fake' });
    const web = fleet('web').provider(fake.provider);
    const [found] = listProviderFleets(composition([backend('api').on(web).replicas(2).domain('api.example.com')]));
    expect(found?.provider).toBe(fake.provider);
  });
});

describe('scale through a provider that is not Hetzner', () => {
  const OPTIONS: ScaleOptions = { yes: true, keepServers: false, deploy: true };

  function provided(fake: ReturnType<typeof fakeProvider>, replicas: number): ProviderFleet {
    return {
      name: 'web',
      provider: fake.provider,
      fixedServers: [],
      minReplicas: undefined,
      balancer: true,
      apps: [{ name: 'api', replicas, autoscale: undefined }],
    };
  }

  /** The real liveScaleOps for everything that talks to the provider; the rest is recorded. */
  function ops(): { ops: ScaleOps['Service']; calls: string[]; saved: string[][]; asked: string[] } {
    const calls: string[] = [];
    const saved: string[][] = [];
    const asked: string[] = [];
    const real = liveScaleOps({ cwd: '/nonexistent', project: 'shop', env: {} });
    const note = (label: string): Effect.Effect<void> => Effect.sync(() => { calls.push(label); });
    return {
      calls,
      saved,
      asked,
      ops: {
        ...real,
        markReady: (server, f) => note(`markReady:${server.name}`).pipe(Effect.andThen(real.markReady(server, f))),
        destroy: (server, f) => note(`destroy:${server.name}`).pipe(Effect.andThen(real.destroy(server, f))),
        saveState: (_fleet, servers) => Effect.sync(() => { saved.push(servers.map((entry) => `${entry.name}=${entry.id}`)); }),
        placements: () => Effect.succeed({}),
        waitForSsh: (server) => note(`waitForSsh:${server.name}`),
        setup: (name) => note(`setup:${name}`),
        firewall: (name) => note(`firewall:${name}`),
        deploy: (app, name) => note(`deploy:${app}:${name}`),
        rebalance: (app) => note(`rebalance:${app}`),
        drain: (server) => note(`drain:${server.name}`),
        confirm: (message) => Effect.sync(() => { asked.push(message); return false; }),
        log: () => Effect.void,
      },
    };
  }

  function plan(f: ProviderFleet, live: Parameters<typeof planScale>[0]['live']): ReturnType<typeof planScale> {
    return planScale({ project: 'shop', fleet: f, recorded: [], live });
  }

  it('creates the servers, sets them up, and takes the pending mark off only at the end', async () => {
    const fake = fakeProvider();
    const f = provided(fake, 2);
    const run = ops();
    const live = await runScale(run.ops.listLive(f), run.ops);
    const report = await runScale(applyScale({ plan: plan(f, live), fleet: f, options: OPTIONS }), run.ops);

    expect(fake.calls.create).toEqual(['shop-web-1', 'shop-web-2']);
    expect(report.created).toEqual(['shop-web-1', 'shop-web-2']);
    expect(report.finished).toEqual(['shop-web-1', 'shop-web-2']);
    expect(fake.servers.map((entry) => entry.pending)).toEqual([false, false]);
    expect(fake.calls.markReady).toHaveLength(2);
    expect(run.calls.indexOf('markReady:shop-web-1')).toBeGreaterThan(run.calls.indexOf('setup:shop-web-2'));
    expect(run.saved.at(-1)).toEqual(fake.servers.map((entry) => `${entry.name}=${entry.id}`));
    expect(fake.calls.connect).toHaveLength(1);
    expect(fake.calls.connect[0]).toEqual({ project: 'shop', fleet: 'web', env: {} });
  });

  it('says a provider without setSilentPasses cannot count, and never changes an unlisted server', async () => {
    const fake = fakeProvider();
    const f = provided(fake, 1);
    const run = ops();
    expect(await runScale(run.ops.canCountSilence(f), run.ops)).toBe(false);
    await expect(
      runScale(run.ops.setSilentPasses(providedServer('other', 'zz'), 1, f), run.ops),
    ).rejects.toThrow('refusing to change other');
  });

  it('leaves a created server pending when its setup fails', async () => {
    const fake = fakeProvider();
    const f = provided(fake, 1);
    const run = ops();
    const failing: ScaleOps['Service'] = { ...run.ops, setup: () => Effect.fail(new ScaleFailed({ step: 'setup', message: 'boom' })) };
    const live = await runScale(failing.listLive(f), failing);
    await expect(runScale(applyScale({ plan: plan(f, live), fleet: f, options: OPTIONS }), failing)).rejects.toThrow('boom');
    expect(fake.servers.map((entry) => entry.pending)).toEqual([true]);
    expect(fake.calls.markReady).toEqual([]);
    expect(fake.calls.destroy).toEqual([]);
  });

  it('finishes a pending server from an earlier run and creates nothing', async () => {
    const fake = fakeProvider({ servers: [providedServer('shop-web-1', 'x1'), providedServer('shop-web-2', 'x2', { pending: true })] });
    const f = provided(fake, 2);
    const run = ops();
    const live = await runScale(run.ops.listLive(f), run.ops);
    const report = await runScale(applyScale({ plan: plan(f, live), fleet: f, options: OPTIONS }), run.ops);

    expect(report.finished).toEqual(['shop-web-2']);
    expect(fake.calls.create).toEqual([]);
    expect(fake.calls.destroy).toEqual([]);
    expect(fake.calls.markReady).toEqual(['x2']);
    expect(run.calls.indexOf('setup:shop-web-2')).toBeLessThan(run.calls.indexOf('markReady:shop-web-2'));
  });

  it('removes only what the plan removes, highest index first, and only after the balancer and a yes', async () => {
    const fake = fakeProvider({ servers: [providedServer('shop-web-1', 'x1'), providedServer('shop-web-2', 'x2'), providedServer('shop-web-3', 'x3')] });
    const f = provided(fake, 2);
    const declined = ops();
    const live = await runScale(declined.ops.listLive(f), declined.ops);
    const first = await runScale(applyScale({ plan: plan(f, live), fleet: f, options: { ...OPTIONS, yes: false } }), declined.ops);
    expect(declined.asked).toEqual(['Delete 1 server(s) at fake: shop-web-3? This cannot be undone.']);
    expect(first.left).toEqual(['shop-web-3']);
    expect(fake.calls.destroy).toEqual([]);

    const yes = ops();
    const again = await runScale(yes.ops.listLive(f), yes.ops);
    const second = await runScale(applyScale({ plan: plan(f, again), fleet: f, options: OPTIONS }), yes.ops);
    expect(second.removed).toEqual(['shop-web-3']);
    expect(fake.calls.destroy).toEqual(['x3']);
    expect(fake.servers.map((entry) => entry.name)).toEqual(['shop-web-1', 'shop-web-2']);
    expect(yes.calls.indexOf('rebalance:api')).toBeLessThan(yes.calls.indexOf('destroy:shop-web-3'));
  });

  it('refuses to destroy or mark ready a server that did not come from list or create in this run, and the provider is not called', async () => {
    const fake = fakeProvider({ servers: [providedServer('shop-web-1', 'x1')] });
    const f = provided(fake, 1);
    const run = ops();
    await runScale(run.ops.listLive(f), run.ops);

    const stranger = providedServer('shop-web-7', 'not-listed', { pending: true });
    await expect(runScale(run.ops.destroy(stranger, f), run.ops)).rejects.toThrow('refusing to delete shop-web-7');
    await expect(runScale(run.ops.markReady(stranger, f), run.ops)).rejects.toThrow('refusing to change shop-web-7');
    // Same name, different id: still not the server that was listed.
    const lookalike = providedServer('shop-web-1', 'x1-copy');
    await expect(runScale(run.ops.destroy(lookalike, f), run.ops)).rejects.toThrow('refusing to delete shop-web-1');
    expect(fake.calls.destroy).toEqual([]);
    expect(fake.calls.markReady).toEqual([]);
    expect(fake.servers).toHaveLength(1);
  });
});

describe('cmdScale with the real operations and a provider', () => {
  let cwd: string;
  let output: string;
  const originalExitCode = process.exitCode;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'shipnode-contract-'));
    output = '';
    vi.clearAllMocks();
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      output += `${args.map(String).join(' ')}\n`;
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = originalExitCode;
    await rm(cwd, { recursive: true, force: true });
  });

  function provided(provider: ProviderFleet['provider']): ProviderFleet {
    return {
      name: 'web',
      provider,
      fixedServers: [],
      minReplicas: undefined,
      balancer: true,
      apps: [{ name: 'api', replicas: 2, autoscale: undefined }],
    };
  }

  it('prints the plan with the provider name and creates nothing on --dry-run', async () => {
    const fake = fakeProvider({ name: 'fake' });
    mocks.loadProviderFleets.mockResolvedValue([provided(fake.provider)]);
    await cmdScale(cwd, undefined, { dryRun: true });
    expect(output).toContain('fleet web: wants 2 server(s) from fake, has 0');
    expect(output).toContain('create: shop-web-1, shop-web-2');
    expect(fake.calls.create).toEqual([]);
    expect(fake.calls.connect).toEqual([{ project: 'shop', fleet: 'web', env: process.env }]);
  });

  it('with --no-deploy creates the servers pending and records their ids as text in the state file', async () => {
    const fake = fakeProvider({ name: 'fake' });
    mocks.loadProviderFleets.mockResolvedValue([provided(fake.provider)]);
    await cmdScale(cwd, undefined, { deploy: false });
    expect(process.exitCode).toBeUndefined();
    expect(fake.servers.map((entry) => entry.pending)).toEqual([true, true]);
    const state: unknown = JSON.parse(await readFile(join(cwd, '.shipnode', 'servers.json'), 'utf8'));
    expect(state).toEqual({
      version: 1,
      fleets: {
        web: [
          { name: 'shop-web-1', id: 'fake-101', host: '198.51.100.101' },
          { name: 'shop-web-2', id: 'fake-102', host: '198.51.100.102' },
        ],
      },
    });
  });

  it('a provider that cannot connect stops everything and the user sees its message', async () => {
    const fake = fakeProvider({ connectFails: 'FAKE_API_KEY is not set' });
    mocks.loadProviderFleets.mockResolvedValue([provided(fake.provider)]);
    await cmdScale(cwd, undefined, { yes: true });
    expect(mocks.ui.error).toHaveBeenCalledWith('scale: connect failed: FAKE_API_KEY is not set');
    expect(process.exitCode).toBe(1);
    expect(fake.calls.create).toEqual([]);
    expect(fake.calls.destroy).toEqual([]);
  });

  it('hetzner() without HCLOUD_TOKEN: the user sees the token message, no request is made, nothing changes', async () => {
    vi.stubEnv('HCLOUD_TOKEN', '');
    const requests: string[] = [];
    const spy = (input: string | URL | Request): Promise<Response> => {
      requests.push(String(input));
      return Promise.reject(new Error('no network in tests'));
    };
    mocks.loadProviderFleets.mockResolvedValue([provided(hetzner({ type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'] }, { fetch: spy }))]);
    await cmdScale(cwd, undefined, { yes: true });
    expect(mocks.ui.error).toHaveBeenCalledWith(expect.stringContaining('HCLOUD_TOKEN is not set'));
    expect(process.exitCode).toBe(1);
    expect(requests).toEqual([]);
  });

  it('hetzner() with a token prints the plan with the provider name and never prints the token', async () => {
    vi.stubEnv('HCLOUD_TOKEN', 'token-for-contract-tests');
    vi.stubEnv('HCLOUD_ENDPOINT', 'http://hetzner.invalid');
    const spy = (): Promise<Response> =>
      Promise.resolve(new Response(JSON.stringify({ servers: [], meta: { pagination: { next_page: null } } }), { status: 200 }));
    mocks.loadProviderFleets.mockResolvedValue([provided(hetzner({ type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'] }, { fetch: spy }))]);
    await cmdScale(cwd, undefined, { dryRun: true });
    expect(output).toContain('fleet web: wants 2 server(s) from hetzner, has 0');
    expect(output).not.toContain('token-for-contract-tests');
    expect(JSON.stringify(mocks.ui.error.mock.calls)).not.toContain('token-for-contract-tests');
  });
});
