import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import type { ProviderFleet } from '../../src/compose/provider-fleets.js';
import type { ProvidedServer } from '../../src/domain/provider/contract.js';
import { fakeProvider } from '../testing/fake-provider.js';
import { AutoscaleFailed } from '../../src/domain/autoscale/errors.js';
import {
  averageLoad,
  EVENT_LOOP_WINDOW_SECONDS,
  eventLoopCommand,
  LOAD_COMMAND,
  parseEventLoop,
  parseLoad,
} from '../../src/domain/autoscale/measure.js';
import { autoscalePass } from '../../src/domain/autoscale/pass.js';
import { runAutoscale } from '../../src/domain/autoscale/run.js';
import { AutoscaleOps } from '../../src/domain/autoscale/services.js';

describe('parseLoad', () => {
  it('is the higher of the 1-minute and 5-minute load, divided by the cores, in percent', () => {
    expect(parseLoad('1.40 1.40 2')).toBe(70);
    expect(parseLoad('1.40 1.40 2\n')).toBe(70);
    expect(parseLoad('  0.00  0.00   4  ')).toBe(0);
    expect(parseLoad('3 3 2')).toBe(150);
  });

  it('sees a fleet that just got busy: the 1-minute load is ahead', () => {
    expect(parseLoad('1.80 0.40 2')).toBe(90);
  });

  it('keeps seeing a fleet that was busy: the 5-minute load is behind', () => {
    expect(parseLoad('0.10 1.60 2')).toBe(80);
  });

  it('is undefined for anything but three numbers', () => {
    expect(parseLoad('')).toBeUndefined();
    expect(parseLoad('garbage')).toBeUndefined();
    expect(parseLoad('1.40')).toBeUndefined();
    expect(parseLoad('1.40 2')).toBeUndefined();
    expect(parseLoad('1.40 1.40 2 3')).toBeUndefined();
    expect(parseLoad('a b c')).toBeUndefined();
    expect(parseLoad('-1 1 2')).toBeUndefined();
    expect(parseLoad('1 -1 2')).toBeUndefined();
    expect(parseLoad('1.4 1.4 -2')).toBeUndefined();
    expect(parseLoad('1.4 1.4 2.5')).toBeUndefined();
    expect(parseLoad('NaN 1 2')).toBeUndefined();
    expect(parseLoad('Infinity 1 2')).toBeUndefined();
    expect(parseLoad('bash: /proc/loadavg: No such file 2')).toBeUndefined();
  });

  it('is undefined for zero cores', () => {
    expect(parseLoad('1.40 1.40 0')).toBeUndefined();
  });

  it('reads /proc/loadavg fields 1 and 2, and nproc', () => {
    expect(LOAD_COMMAND).toBe('echo "$(cut -d\' \' -f1,2 /proc/loadavg) $(nproc)"');
  });
});

describe('averageLoad', () => {
  it('averages the servers that answered and lists the silent one', () => {
    expect(
      averageLoad([
        { server: 'a', percent: 60 },
        { server: 'b', percent: undefined },
        { server: 'c', percent: 100 },
      ]),
    ).toEqual({ percent: 80, answered: ['a', 'c'], silent: ['b'] });
  });

  it('is undefined when nobody answered', () => {
    expect(averageLoad([{ server: 'a', percent: undefined }, { server: 'b', percent: undefined }])).toBeUndefined();
    expect(averageLoad([])).toBeUndefined();
  });
});

function fleet(overrides: Partial<ProviderFleet> = {}): ProviderFleet {
  return {
    name: 'web',
    provider: fakeProvider().provider,
    fixedServers: [],
    minReplicas: undefined,
    balancer: true,
    apps: [{ name: 'api', replicas: undefined, autoscale: { min: 2, max: 6, load: 70 } }],
    ...overrides,
  };
}

function live(index: number, created?: string): ProvidedServer {
  return {
    id: String(index),
    name: `shop-web-${index}`,
    host: `10.0.0.${index}`,
    privateAddress: undefined,
    created,
    pending: false,
  };
}

function fakeOps(
  answers: Record<string, number | undefined>,
  loops: Record<string, Record<string, number | undefined>> = {},
): { ops: AutoscaleOps['Service']; measured: string[] } {
  const measured: string[] = [];
  return {
    measured,
    ops: {
      measure: (server) => {
        measured.push(server);
        const load = answers[server];
        return Effect.succeed(load === undefined ? undefined : { load, eventLoop: loops[server] ?? {} });
      },
      reachable: () => Effect.succeed(true),
      now: () => Effect.succeed(new Date('2026-06-01T12:00:00Z')),
      log: () => Effect.void,
    },
  };
}

describe('autoscalePass', () => {
  it('measures every server and averages the ones that answer', async () => {
    const { ops, measured } = fakeOps({ 'shop-web-1': 100, 'shop-web-2': 100, 'shop-web-3': undefined });
    const servers = ['shop-web-1', 'shop-web-2', 'shop-web-3'];
    const decision = await runAutoscale(autoscalePass({ pending: [], fleet: fleet(), servers, live: servers.map((_, i) => live(i + 1)) }), ops);
    expect(measured.sort()).toEqual(servers);
    expect(decision).toMatchObject({
      current: 3,
      wanted: 5,
      measured: 100,
      answered: ['shop-web-1', 'shop-web-2'],
      silent: ['shop-web-3'],
    });
  });

  it('does not scale down while a server does not answer', async () => {
    const answers = { 'shop-web-1': 5, 'shop-web-2': 5, 'shop-web-3': undefined };
    const servers = ['shop-web-1', 'shop-web-2', 'shop-web-3'];
    const lives = servers.map((_, i) => live(i + 1));
    const partial = await runAutoscale(autoscalePass({ pending: [], fleet: fleet(), servers, live: lives }), fakeOps(answers).ops);
    expect(partial).toMatchObject({ current: 3, wanted: 3, reason: 'not scaling down: 1 server(s) did not answer' });
    const full = await runAutoscale(
      autoscalePass({ pending: [], fleet: fleet(), servers, live: lives }),
      fakeOps({ ...answers, 'shop-web-3': 5 }).ops,
    );
    expect(full).toMatchObject({ current: 3, wanted: 2 });
  });

  it('fails, and decides nothing, when no replica answers', async () => {
    const { ops } = fakeOps({});
    const servers = ['shop-web-1', 'shop-web-2'];
    await expect(
      runAutoscale(autoscalePass({ pending: [], fleet: fleet(), servers, live: [live(1), live(2)] }), ops),
    ).rejects.toThrow('autoscale web: no replica answered, nothing changed');
  });

  it('fails with a typed error underneath', async () => {
    const { ops } = fakeOps({});
    const exit = await Effect.runPromise(
      Effect.flip(
        autoscalePass({ pending: [], fleet: fleet(), servers: ['a', 'b'], live: [] }).pipe(Effect.provideService(AutoscaleOps, ops)),
      ),
    );
    expect(exit).toBeInstanceOf(AutoscaleFailed);
  });

  it('grows to min without measuring when the fleet is below it', async () => {
    const { ops, measured } = fakeOps({ 'shop-web-1': 5 });
    const decision = await runAutoscale(autoscalePass({ pending: [], fleet: fleet(), servers: ['shop-web-1'], live: [live(1)] }), ops);
    expect(decision).toMatchObject({ current: 1, wanted: 2, measured: undefined, reason: 'below min' });
    expect(measured).toEqual([]);
  });

  it('uses the creation time of the newest live server for the cooldown', async () => {
    const answers = { 'shop-web-1': 5, 'shop-web-2': 5, 'shop-web-3': 5 };
    const servers = ['shop-web-1', 'shop-web-2', 'shop-web-3'];
    const old = '2026-06-01T10:00:00Z';
    const fresh = '2026-06-01T11:57:00Z';
    const cooling = await runAutoscale(
      autoscalePass({ pending: [], fleet: fleet(), servers, live: [live(1, old), live(2, old), live(3, fresh)] }),
      fakeOps(answers).ops,
    );
    expect(cooling.wanted).toBe(3);
    expect(cooling.reason).toContain('cooling down');
    const settled = await runAutoscale(
      autoscalePass({ pending: [], fleet: fleet(), servers, live: [live(1, old), live(2, old), live(3, old)] }),
      fakeOps(answers).ops,
    );
    expect(settled.wanted).toBe(2);
  });

  it('takes the highest wanted of several autoscaled apps', async () => {
    const two = fleet({
      apps: [
        { name: 'api', replicas: undefined, autoscale: { min: 2, max: 8, load: 90 } },
        { name: 'web', replicas: undefined, autoscale: { min: 2, max: 8, load: 40 } },
        { name: 'static', replicas: undefined, autoscale: undefined },
      ],
    });
    const servers = ['shop-web-1', 'shop-web-2'];
    const decision = await runAutoscale(
      autoscalePass({ pending: [], fleet: two, servers, live: [live(1), live(2)] }),
      fakeOps({ 'shop-web-1': 80, 'shop-web-2': 80 }).ops,
    );
    // api: 80/90 is within tolerance of 90? no: 0.89 is -11%, so 2 * 0.89 -> 2 stays; web: 80/40 -> 4.
    expect(decision.wanted).toBe(4);
  });

  it('counts a pending server but never measures it and never lists it as silent', async () => {
    const { ops, measured } = fakeOps({ 'shop-web-1': 100, 'shop-web-2': 100 });
    const servers = ['shop-web-1', 'shop-web-2', 'shop-web-3'];
    const decision = await runAutoscale(
      autoscalePass({ pending: ['shop-web-3'], fleet: fleet(), servers, live: servers.map((_, i) => live(i + 1)) }),
      ops,
    );
    expect(measured.sort()).toEqual(['shop-web-1', 'shop-web-2']);
    expect(decision).toMatchObject({
      current: 3,
      wanted: 5,
      measured: 100,
      answered: ['shop-web-1', 'shop-web-2'],
      silent: [],
      pending: ['shop-web-3'],
    });
  });

  it('can scale down with a pending server, because pending is not silent', async () => {
    const { ops } = fakeOps({ 'shop-web-1': 5, 'shop-web-2': 5, 'shop-web-3': 5 });
    const servers = ['shop-web-1', 'shop-web-2', 'shop-web-3', 'shop-web-4'];
    const decision = await runAutoscale(
      autoscalePass({ pending: ['shop-web-4'], fleet: fleet(), servers, live: servers.map((_, i) => live(i + 1, '2026-06-01T10:00:00Z')) }),
      ops,
    );
    expect(decision).toMatchObject({ current: 4, silent: [], pending: ['shop-web-4'] });
    expect(decision.reason).not.toContain('did not answer');
  });

  it('fails and measures nothing when every server is pending', async () => {
    const { ops, measured } = fakeOps({ 'shop-web-1': 5, 'shop-web-2': 5 });
    const servers = ['shop-web-1', 'shop-web-2'];
    await expect(
      runAutoscale(autoscalePass({ pending: servers, fleet: fleet(), servers, live: [live(1), live(2)] }), ops),
    ).rejects.toThrow('autoscale web: no ready replica to measure, nothing changed');
    expect(measured).toEqual([]);
  });

  it('still grows a fleet below min to min when its only server is pending', async () => {
    const { ops, measured } = fakeOps({});
    const decision = await runAutoscale(
      autoscalePass({ pending: ['shop-web-1'], fleet: fleet(), servers: ['shop-web-1'], live: [live(1)] }),
      ops,
    );
    expect(decision).toMatchObject({ current: 1, wanted: 2, reason: 'below min', pending: ['shop-web-1'] });
    expect(measured).toEqual([]);
  });

  it('refuses a fleet with no autoscaled app', async () => {
    const plain = fleet({ apps: [{ name: 'api', replicas: 2, autoscale: undefined }] });
    await expect(
      runAutoscale(autoscalePass({ pending: [], fleet: plain, servers: ['a', 'b'], live: [] }), fakeOps({}).ops),
    ).rejects.toThrow('autoscale web:');
  });
});

describe('parseEventLoop', () => {
  const line = (worker: number, value: string): string =>
    `nodejs_eventloop_utilization{applicationId="web",workerId="${worker}"} ${value}`;

  it('is the mean over the workers, in percent', () => {
    expect(parseEventLoop(`${line(0, '0.2')}\n${line(1, '0.6')}\n`)).toBeCloseTo(40);
    expect(parseEventLoop(line(0, '1.2e-05'))).toBeCloseTo(0.0012);
    expect(parseEventLoop(line(0, '1'))).toBe(100);
    expect(parseEventLoop(line(0, '0'))).toBe(0);
  });

  it('is undefined without a line or with a bad value', () => {
    expect(parseEventLoop('')).toBeUndefined();
    expect(parseEventLoop('curl: (7) Failed to connect')).toBeUndefined();
    expect(parseEventLoop(line(0, 'NaN'))).toBeUndefined();
    expect(parseEventLoop(line(0, ''))).toBeUndefined();
    expect(parseEventLoop(`${line(0, '0.5')}\n${line(1, '1.5')}`)).toBeUndefined();
    expect(parseEventLoop(line(0, '-0.1'))).toBeUndefined();
  });
});

describe('eventLoopCommand', () => {
  it('reads twice, one window apart', () => {
    const command = eventLoopCommand('shipnode-shop-api');
    expect(command).toContain('systemctl show shipnode-shop-api -p MainPID --value');
    expect(command.match(/curl /g)).toHaveLength(2);
    expect(command).toContain(`>/dev/null && sleep ${EVENT_LOOP_WINDOW_SECONDS} && curl `);
  });
});

describe('autoscalePass: Watt apps', () => {
  const limits = { min: 2, max: 8, load: 70 };
  const api = { name: 'api', replicas: undefined, autoscale: limits, watt: true as const };
  const watt = fleet({ apps: [api] });
  const names = (count: number): string[] => Array.from({ length: count }, (_, i) => `shop-web-${i + 1}`);

  function pass(loads: number[], loops: (number | undefined)[], on: ProviderFleet = watt) {
    const servers = names(loads.length);
    const { ops } = fakeOps(
      Object.fromEntries(servers.map((server, i) => [server, loads[i]])),
      Object.fromEntries(servers.map((server, i) => [server, { api: loops[i] }])),
    );
    return runAutoscale(
      autoscalePass({ pending: [], fleet: on, servers, live: servers.map((_, i) => live(i + 1)) }),
      ops,
    );
  }

  it('grows on event loop use while the load is low', async () => {
    expect(await pass([5, 5], [100, 80])).toMatchObject({
      wanted: 3,
      measured: 5,
      eventLoop: [{ app: 'api', percent: 90, target: 70 }],
    });
  });

  it('does not grow on load alone', async () => {
    expect(await pass([140, 140], [70, 70])).toMatchObject({ wanted: 2 });
  });

  it('holds when no server could be read', async () => {
    expect(await pass([5, 5, 5], [undefined, undefined, undefined])).toMatchObject({
      wanted: 3,
      reason: 'api: event loop use could not be read',
      eventLoop: [{ app: 'api', percent: undefined, target: 70 }],
    });
  });

  it('does not shrink, but may grow, when one server of three could not be read', async () => {
    expect(await pass([5, 5, 5], [5, 5, undefined])).toMatchObject({
      wanted: 3,
      reason: "not scaling down: api's event loop use could not be read on 1 server(s)",
    });
    expect(await pass([5, 5, 5], [100, 100, undefined])).toMatchObject({ wanted: 5 });
  });

  it('takes the highest of a PM2 app and a Watt app', async () => {
    const mixed = fleet({
      apps: [api, { name: 'web', replicas: undefined, autoscale: { min: 2, max: 8, load: 40 } }],
    });
    expect(await pass([80, 80], [30, 30], mixed)).toMatchObject({ wanted: 4 });
    expect(await pass([10, 10], [100, 100], mixed)).toMatchObject({ wanted: 3 });
  });
});
