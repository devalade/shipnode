import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderFleet } from '../../src/compose/provider-fleets.js';
import type { ProvidedServer } from '../../src/domain/provider/contract.js';
import { ScaleFailed } from '../../src/domain/scale/errors.js';
import type { ScaleOps } from '../../src/domain/scale/services.js';
import { fakeProvider } from '../testing/fake-provider.js';

const mocks = vi.hoisted(() => ({
  loadProviderFleets: vi.fn(),
  readProviderState: vi.fn(),
  liveScaleOps: vi.fn(),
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
vi.mock('../../src/cli/ui.js', () => ({ ui: mocks.ui }));

const { cmdScale } = await import('../../src/cli/commands/scale.js');

function fleet(overrides: Partial<ProviderFleet> = {}): ProviderFleet {
  return {
    name: 'web',
    provider: fakeProvider({ name: 'hetzner' }).provider,
    fixedServers: [],
    minReplicas: undefined,
    balancer: true,
    apps: [{ name: 'api', replicas: 2, autoscale: undefined }],
    ...overrides,
  };
}

function live(index: number): ProvidedServer {
  return {
    id: String(index),
    name: `shop-web-${index}`,
    host: `10.0.0.${index}`,
    privateAddress: undefined,
    created: undefined,
    pending: false,
  };
}

function pending(index: number): ProvidedServer {
  return { ...live(index), pending: true };
}

interface Fake {
  ops: ScaleOps['Service'];
  calls: string[];
}

function fakeOps(servers: ProvidedServer[]): Fake {
  const calls: string[] = [];
  const record = <A>(label: string, value: A): Effect.Effect<A> => {
    calls.push(label);
    return Effect.succeed(value);
  };
  const ops: ScaleOps['Service'] = {
    listLive: () => record('listLive', servers),
    create: (name) => record(`create:${name}`, live(Number(name.split('-').pop()))),
    markReady: (server) => record(`markReady:${server.name}`, undefined),
    destroy: (server) => record(`destroy:${server.name}`, undefined),
    canCountSilence: () => Effect.succeed(true),
    setSilentPasses: (server, passes) => record(`silent:${server.name}:${passes}`, undefined),
    saveState: (name, saved) => record(`saveState:${name}:${saved.map((entry) => entry.name).join(',')}`, undefined),
    placements: () => record('placements', {}),
    waitForSsh: (server) => record(`waitForSsh:${server.name}`, undefined),
    setup: (name) => record(`setup:${name}`, undefined),
    firewall: (name) => record(`firewall:${name}`, undefined),
    deploy: (app, name) => record(`deploy:${app}:${name}`, undefined),
    rebalance: (app) => record(`rebalance:${app}`, undefined),
    drain: (server) => record(`drain:${server.name}`, undefined),
    confirm: () => record('confirm', true),
    log: () => Effect.void,
  };
  return { ops, calls };
}

const CHANGING = /^(create|destroy|markReady|saveState|setup|firewall|deploy|rebalance|waitForSsh)/;
const changes = (calls: string[]): string[] => calls.filter((call) => CHANGING.test(call));

let output: string;
let logSpy: ReturnType<typeof vi.spyOn>;
let stdoutSpy: ReturnType<typeof vi.spyOn>;
const originalExitCode = process.exitCode;

function setTty(value: boolean | undefined): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });
  return () => {
    if (descriptor === undefined) {
      Reflect.deleteProperty(process.stdin, 'isTTY');
    } else {
      Object.defineProperty(process.stdin, 'isTTY', descriptor);
    }
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  output = '';
  process.exitCode = undefined;
  vi.stubEnv('HCLOUD_TOKEN', 'token-for-tests');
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

describe('cmdScale', () => {
  it('fails when the config has no fleet with a provider', async () => {
    mocks.loadProviderFleets.mockResolvedValue([]);
    await cmdScale(process.cwd(), undefined, {});
    expect(mocks.ui.error).toHaveBeenCalledWith('No fleet with a provider in this config. Add .provider(...) to a fleet.');
    expect(process.exitCode).toBe(1);
    expect(mocks.liveScaleOps).not.toHaveBeenCalled();
  });

  it('lists the known fleets when the name is unknown', async () => {
    await cmdScale(process.cwd(), 'nope', {});
    expect(mocks.ui.error).toHaveBeenCalledWith("No fleet with a provider named 'nope'. Known fleets: web");
    expect(process.exitCode).toBe(1);
    expect(mocks.liveScaleOps).not.toHaveBeenCalled();
  });

  it('hands no credential to the operations: it passes the environment and nothing else', async () => {
    const fake = fakeOps([]);
    mocks.liveScaleOps.mockReturnValue(fake.ops);
    await cmdScale(process.cwd(), undefined, { dryRun: true });
    expect(output).not.toContain('token-for-tests');
    expect(JSON.stringify(mocks.ui.error.mock.calls)).not.toContain('token-for-tests');
    expect(mocks.liveScaleOps).toHaveBeenCalledWith(expect.objectContaining({ env: process.env, project: 'shop' }));
    expect(mocks.liveScaleOps.mock.calls[0]?.[0]).not.toHaveProperty('token');
  });

  it('a missing credential surfaces as the provider\'s own connect failure, and nothing is changed', async () => {
    const fake = fakeOps([live(1)]);
    mocks.liveScaleOps.mockReturnValue({
      ...fake.ops,
      listLive: () =>
        Effect.fail(new ScaleFailed({ step: 'connect', message: 'HCLOUD_TOKEN is not set. export HCLOUD_TOKEN=...' })),
    });
    await cmdScale(process.cwd(), undefined, { yes: true });
    expect(mocks.ui.error).toHaveBeenCalledWith(expect.stringContaining('HCLOUD_TOKEN is not set'));
    expect(mocks.ui.error).toHaveBeenCalledWith(expect.stringContaining('scale: connect failed'));
    expect(process.exitCode).toBe(1);
    expect(changes(fake.calls)).toEqual([]);
  });

  it('refuses a fleet whose app does not say how many replicas, before any call', async () => {
    mocks.loadProviderFleets.mockResolvedValue([fleet({ apps: [{ name: 'api', replicas: undefined, autoscale: undefined }] })]);
    await cmdScale(process.cwd(), undefined, { yes: true });
    expect(mocks.ui.error).toHaveBeenCalledWith(expect.stringContaining('has no .replicas(n)'));
    expect(process.exitCode).toBe(1);
    expect(mocks.liveScaleOps).not.toHaveBeenCalled();
  });

  it('accepts an autoscaled app: the guard only refuses apps that say nothing', async () => {
    mocks.loadProviderFleets.mockResolvedValue([
      fleet({ apps: [{ name: 'api', replicas: undefined, autoscale: { min: 2, max: 4, load: 70 } }] }),
    ]);
    const fake = fakeOps([live(1), live(2), live(3)]);
    mocks.liveScaleOps.mockReturnValue(fake.ops);
    await cmdScale(process.cwd(), undefined, { dryRun: true });
    expect(mocks.ui.error).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    expect(output).toContain('fleet web: wants 3 server(s) from hetzner, has 3');
    expect(changes(fake.calls)).toEqual([]);
  });

  it('brings an autoscaled fleet above its max down to it', async () => {
    mocks.loadProviderFleets.mockResolvedValue([
      fleet({ apps: [{ name: 'api', replicas: undefined, autoscale: { min: 1, max: 2, load: 70 } }] }),
    ]);
    const fake = fakeOps([live(1), live(2), live(3)]);
    mocks.liveScaleOps.mockReturnValue(fake.ops);
    await cmdScale(process.cwd(), undefined, { dryRun: true });
    expect(output).toContain('fleet web: wants 2 server(s) from hetzner, has 3');
    expect(output).toContain('remove: shop-web-3');
  });

  it('--dry-run prints the plan and calls nothing that changes anything', async () => {
    const fake = fakeOps([live(1)]);
    mocks.liveScaleOps.mockReturnValue(fake.ops);
    await cmdScale(process.cwd(), undefined, { dryRun: true, yes: true });
    expect(output).toContain('fleet web: wants 2 server(s) from hetzner, has 1');
    expect(output).toContain('create: shop-web-2');
    expect(changes(fake.calls)).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });

  it('--json prints one document and changes nothing', async () => {
    const fake = fakeOps([live(1), live(2), live(3)]);
    mocks.liveScaleOps.mockReturnValue(fake.ops);
    await cmdScale(process.cwd(), undefined, { json: true, yes: true });
    const parsed: unknown = JSON.parse(output);
    expect(parsed).toEqual({
      fleets: [{
        fleet: 'web',
        wantsServers: 2,
        has: 3,
        create: [],
        remove: [{ id: '3', name: 'shop-web-3', host: '10.0.0.3' }],
        finish: [],
        adopt: [
          { id: '1', name: 'shop-web-1', host: '10.0.0.1' },
          { id: '2', name: 'shop-web-2', host: '10.0.0.2' },
          { id: '3', name: 'shop-web-3', host: '10.0.0.3' },
        ],
        stale: [],
      }],
    });
    expect(changes(fake.calls)).toEqual([]);
  });

  it('says nothing to do when the fleet already matches', async () => {
    const fake = fakeOps([live(1), live(2)]);
    mocks.liveScaleOps.mockReturnValue(fake.ops);
    mocks.readProviderState.mockResolvedValue({
      version: 1,
      fleets: { web: [{ name: 'shop-web-1', id: '1', host: '10.0.0.1' }, { name: 'shop-web-2', id: '2', host: '10.0.0.2' }] },
    });
    await cmdScale(process.cwd(), undefined, {});
    expect(output).toContain('nothing to do');
    expect(changes(fake.calls)).toEqual([]);
  });

  it('changes nothing on a scale down without --yes when there is no terminal', async () => {
    const restore = setTty(undefined);
    try {
      const fake = fakeOps([live(1), live(2), live(3)]);
      mocks.liveScaleOps.mockReturnValue(fake.ops);
      await cmdScale(process.cwd(), undefined, {});
      expect(output).toContain('remove: shop-web-3');
      expect(output).toContain('Nothing changed. Run again with --yes to delete servers, or --keep-servers to keep them.');
      expect(changes(fake.calls)).toEqual([]);
      expect(process.exitCode).toBeUndefined();
    } finally {
      restore();
    }
  });

  it('deletes on a scale down with --yes', async () => {
    const restore = setTty(undefined);
    try {
      const fake = fakeOps([live(1), live(2), live(3)]);
      mocks.liveScaleOps.mockReturnValue(fake.ops);
      await cmdScale(process.cwd(), undefined, { yes: true });
      expect(fake.calls).toContain('destroy:shop-web-3');
      expect(fake.calls).not.toContain('confirm');
      expect(mocks.ui.success).toHaveBeenCalledWith('Deleted shop-web-3');
    } finally {
      restore();
    }
  });

  it('removes servers from the fleet but destroys nothing with --keep-servers and no terminal', async () => {
    const restore = setTty(undefined);
    try {
      const fake = fakeOps([live(1), live(2), live(3)]);
      mocks.liveScaleOps.mockReturnValue(fake.ops);
      await cmdScale(process.cwd(), undefined, { keepServers: true });
      expect(fake.calls.some((call) => call.startsWith('destroy'))).toBe(false);
      expect(fake.calls).toContain('saveState:web:shop-web-1,shop-web-2');
    } finally {
      restore();
    }
  });

  it('--sync only saves the state: no create, no destroy, no deploy', async () => {
    const fake = fakeOps([live(1)]);
    mocks.liveScaleOps.mockReturnValue(fake.ops);
    await cmdScale(process.cwd(), undefined, { sync: true, yes: true });
    expect(changes(fake.calls)).toEqual(['saveState:web:shop-web-1']);
    expect(output).toContain('recorded 1 server(s)');
  });

  it('--sync with --dry-run saves nothing', async () => {
    const fake = fakeOps([live(1)]);
    mocks.liveScaleOps.mockReturnValue(fake.ops);
    await cmdScale(process.cwd(), undefined, { sync: true, dryRun: true });
    expect(changes(fake.calls)).toEqual([]);
  });

  it('scales up, sets up, firewalls and deploys the new servers', async () => {
    const fake = fakeOps([live(1)]);
    mocks.liveScaleOps.mockReturnValue(fake.ops);
    await cmdScale(process.cwd(), undefined, {});
    expect(fake.calls).toContain('create:shop-web-2');
    expect(fake.calls).toContain('setup:shop-web-2');
    expect(fake.calls).toContain('firewall:shop-web-2');
  });

  it('--no-deploy creates and records without setup', async () => {
    const fake = fakeOps([live(1)]);
    mocks.liveScaleOps.mockReturnValue(fake.ops);
    await cmdScale(process.cwd(), undefined, { deploy: false });
    expect(fake.calls).toContain('create:shop-web-2');
    expect(fake.calls.some((call) => call.startsWith('setup'))).toBe(false);
  });

  it('--no-deploy warns that a created server is not set up yet, and marks nothing ready', async () => {
    const fake = fakeOps([live(1)]);
    mocks.liveScaleOps.mockReturnValue(fake.ops);
    await cmdScale(process.cwd(), undefined, { deploy: false });
    expect(mocks.ui.warn).toHaveBeenCalledWith(
      'shop-web-2 is not set up yet. Run shipnode scale again without --no-deploy to finish it.',
    );
    expect(fake.calls.some((call) => call.startsWith('markReady'))).toBe(false);
    expect(mocks.ui.success).not.toHaveBeenCalledWith('Ready shop-web-2');
  });

  it('prints Ready for each server it made ready', async () => {
    const fake = fakeOps([live(1)]);
    mocks.liveScaleOps.mockReturnValue(fake.ops);
    await cmdScale(process.cwd(), undefined, {});
    expect(fake.calls).toContain('markReady:shop-web-2');
    expect(mocks.ui.success).toHaveBeenCalledWith('Ready shop-web-2');
  });

  it('reports a failing step and exits 1', async () => {
    const fake = fakeOps([live(1)]);
    mocks.liveScaleOps.mockReturnValue({
      ...fake.ops,
      create: (name) => Effect.fail(new ScaleFailed({ step: 'create', server: name, message: 'quota exceeded' })),
    });
    await cmdScale(process.cwd(), undefined, {});
    expect(mocks.ui.error).toHaveBeenCalledWith('scale: create on shop-web-2 failed: quota exceeded');
    expect(process.exitCode).toBe(1);
  });

  describe('pending servers', () => {
    const recordedBoth = {
      version: 1,
      fleets: { web: [{ name: 'shop-web-1', id: '1', host: '10.0.0.1' }, { name: 'shop-web-2', id: '2', host: '10.0.0.2' }] },
    };

    it('prints the finish line and does not say nothing to do', async () => {
      const fake = fakeOps([live(1), pending(2)]);
      mocks.liveScaleOps.mockReturnValue(fake.ops);
      mocks.readProviderState.mockResolvedValue(recordedBoth);
      await cmdScale(process.cwd(), undefined, { dryRun: true });
      expect(output).toContain('  finish (created earlier, not ready yet): shop-web-2');
      expect(output).not.toContain('nothing to do');
    });

    it('a fleet with only pending work calls applyScale: it sets the server up and makes it ready, without --yes or a terminal', async () => {
      const restore = setTty(undefined);
      try {
        const fake = fakeOps([live(1), pending(2)]);
        mocks.liveScaleOps.mockReturnValue(fake.ops);
        mocks.readProviderState.mockResolvedValue(recordedBoth);
        await cmdScale(process.cwd(), undefined, {});
        expect(fake.calls).toContain('waitForSsh:shop-web-2');
        expect(fake.calls).toContain('setup:shop-web-2');
        expect(fake.calls).toContain('markReady:shop-web-2');
        expect(fake.calls.some((call) => call.startsWith('create') || call.startsWith('destroy'))).toBe(false);
        expect(mocks.ui.success).toHaveBeenCalledWith('Ready shop-web-2');
        expect(output).not.toContain('Nothing changed');
      } finally {
        restore();
      }
    });

    it('--dry-run and --json show the work and call nothing that changes anything', async () => {
      const fake = fakeOps([live(1), pending(2)]);
      mocks.liveScaleOps.mockReturnValue(fake.ops);
      mocks.readProviderState.mockResolvedValue(recordedBoth);
      await cmdScale(process.cwd(), undefined, { dryRun: true, yes: true });
      expect(changes(fake.calls)).toEqual([]);

      output = '';
      await cmdScale(process.cwd(), undefined, { json: true });
      const parsed: unknown = JSON.parse(output);
      expect(parsed).toMatchObject({ fleets: [{ fleet: 'web', create: [], remove: [], finish: ['shop-web-2'] }] });
      expect(changes(fake.calls)).toEqual([]);
    });

    it('with --no-deploy a pending server stays pending and is not marked ready', async () => {
      const fake = fakeOps([live(1), pending(2)]);
      mocks.liveScaleOps.mockReturnValue(fake.ops);
      mocks.readProviderState.mockResolvedValue(recordedBoth);
      await cmdScale(process.cwd(), undefined, { deploy: false });
      expect(fake.calls.some((call) => /^(setup|markReady|waitForSsh)/.test(call))).toBe(false);
    });
  });
});
