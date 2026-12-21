import { describe, expect, it } from 'vitest';
import type { ProviderFleet } from '../../src/compose/provider-fleets.js';
import type { ProviderServer } from '../../src/config/provider-state.js';
import { PENDING_LABEL, type HetznerServer } from '../../src/domain/hetzner/client.js';
import { planScale } from '../../src/domain/scale/plan.js';

function fleet(overrides: Partial<ProviderFleet> = {}): ProviderFleet {
  return {
    name: 'web',
    hetzner: { type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'], image: 'ubuntu-24.04', user: 'deploy' },
    fixedServers: [],
    minReplicas: undefined,
    balancer: true,
    apps: [{ name: 'api', replicas: 2, autoscale: undefined }],
    ...overrides,
  };
}

function live(name: string, id: number): HetznerServer {
  return { id, name, status: 'running', ipv4: `10.0.0.${id}`, privateIps: [], labels: {}, created: undefined };
}

function recorded(name: string, id: number): ProviderServer {
  return { name, id, host: `10.0.0.${id}` };
}

const names = (servers: HetznerServer[]): string[] => servers.map((server) => server.name);

describe('planScale', () => {
  it('has nothing to do when live matches the config', () => {
    const plan = planScale({
      project: 'shop',
      fleet: fleet(),
      recorded: [recorded('shop-web-1', 1), recorded('shop-web-2', 2)],
      live: [live('shop-web-1', 1), live('shop-web-2', 2)],
    });
    expect(plan.create).toEqual([]);
    expect(plan.remove).toEqual([]);
    expect(plan.adopt).toEqual([]);
    expect(plan.stale).toEqual([]);
    expect(names(plan.keep)).toEqual(['shop-web-1', 'shop-web-2']);
    expect(plan.wantedHetzner).toBe(2);
  });

  it('creates <project>-<fleet>-1 and -2 when the fleet is empty', () => {
    const plan = planScale({ project: 'shop', fleet: fleet(), recorded: [], live: [] });
    expect(plan.create).toEqual(['shop-web-1', 'shop-web-2']);
    expect(plan.remove).toEqual([]);
  });

  it('fills a gap in the indices first', () => {
    const plan = planScale({
      project: 'shop',
      fleet: fleet({ apps: [{ name: 'api', replicas: 3, autoscale: undefined }] }),
      recorded: [],
      live: [live('shop-web-1', 1), live('shop-web-3', 3)],
    });
    expect(plan.create).toEqual(['shop-web-2']);
  });

  it('creates several names in a gap and then after the highest index', () => {
    const plan = planScale({
      project: 'shop',
      fleet: fleet({ apps: [{ name: 'api', replicas: 4, autoscale: undefined }] }),
      recorded: [],
      live: [live('shop-web-2', 2)],
    });
    expect(plan.create).toEqual(['shop-web-1', 'shop-web-3', 'shop-web-4']);
  });

  it('counts fixed members towards what the apps ask for', () => {
    const plan = planScale({
      project: 'shop',
      fleet: fleet({ apps: [{ name: 'api', replicas: 3, autoscale: undefined }], fixedServers: ['edge'] }),
      recorded: [],
      live: [],
    });
    expect(plan.wantedHetzner).toBe(2);
    expect(plan.create).toEqual(['shop-web-1', 'shop-web-2']);
  });

  it('never asks for a negative number of servers when fixed members are enough', () => {
    const plan = planScale({
      project: 'shop',
      fleet: fleet({ apps: [{ name: 'api', replicas: 1, autoscale: undefined }], fixedServers: ['a', 'b'] }),
      recorded: [],
      live: [live('shop-web-1', 1)],
    });
    expect(plan.wantedHetzner).toBe(0);
    expect(names(plan.remove)).toEqual(['shop-web-1']);
  });

  it('removes the highest index first when scaling down', () => {
    const plan = planScale({
      project: 'shop',
      fleet: fleet({ apps: [{ name: 'api', replicas: 1, autoscale: undefined }] }),
      recorded: [],
      live: [live('shop-web-1', 1), live('shop-web-10', 10), live('shop-web-2', 2)],
    });
    expect(names(plan.remove)).toEqual(['shop-web-10', 'shop-web-2']);
    expect(names(plan.keep)).toEqual(['shop-web-1']);
    expect(plan.create).toEqual([]);
  });

  it('removes a server whose name has no index last', () => {
    const plan = planScale({
      project: 'shop',
      fleet: fleet({ apps: [{ name: 'api', replicas: 1, autoscale: undefined }] }),
      recorded: [],
      live: [live('mystery', 9), live('shop-web-1', 1), live('shop-web-2', 2)],
    });
    expect(names(plan.remove)).toEqual(['shop-web-2', 'shop-web-1']);
    expect(names(plan.keep)).toEqual(['mystery']);
  });

  it('removes everything when no app asks for servers', () => {
    const plan = planScale({
      project: 'shop',
      fleet: fleet({ apps: [] }),
      recorded: [],
      live: [live('shop-web-1', 1), live('shop-web-2', 2)],
    });
    expect(names(plan.remove)).toEqual(['shop-web-2', 'shop-web-1']);
    expect(plan.keep).toEqual([]);
  });

  it('reports adopted and stale servers', () => {
    const plan = planScale({
      project: 'shop',
      fleet: fleet(),
      recorded: [recorded('shop-web-1', 1), recorded('gone', 7)],
      live: [live('shop-web-1', 1), live('shop-web-2', 2)],
    });
    expect(names(plan.adopt)).toEqual(['shop-web-2']);
    expect(plan.stale.map((server) => server.name)).toEqual(['gone']);
    expect(plan.create).toEqual([]);
  });

  it('matches servers by id, not by name', () => {
    const plan = planScale({
      project: 'shop',
      fleet: fleet(),
      recorded: [recorded('shop-web-1', 1), recorded('shop-web-2', 2)],
      live: [live('shop-web-1', 1), live('shop-web-2', 22)],
    });
    expect(names(plan.adopt)).toEqual(['shop-web-2']);
    expect(plan.stale.map((server) => server.id)).toEqual([2]);
  });

  it('keeps names stable when the project and fleet contain characters serverName sanitises', () => {
    const odd = fleet({ name: 'Web.One', apps: [{ name: 'api', replicas: 3, autoscale: undefined }] });
    const first = planScale({ project: 'My_Shop', fleet: odd, recorded: [], live: [] });
    expect(first.create).toEqual(['my-shop-web-one-1', 'my-shop-web-one-2', 'my-shop-web-one-3']);

    // Run again with the first two live: the same names are recognised, so only the third is new.
    const second = planScale({
      project: 'My_Shop',
      fleet: odd,
      recorded: [],
      live: [live('my-shop-web-one-1', 1), live('my-shop-web-one-2', 2)],
    });
    expect(second.create).toEqual(['my-shop-web-one-3']);

    const down = planScale({
      project: 'My_Shop',
      fleet: { ...odd, apps: [{ name: 'api', replicas: 1, autoscale: undefined }] },
      recorded: [],
      live: [live('my-shop-web-one-1', 1), live('my-shop-web-one-2', 2)],
    });
    expect(names(down.remove)).toEqual(['my-shop-web-one-2']);
  });
});

describe('planScale: autoscaled fleets', () => {
  const scaled = (min: number, max: number): Partial<ProviderFleet> => ({
    apps: [{ name: 'api', replicas: undefined, autoscale: { min, max, load: 70 } }],
  });
  const servers = (count: number): HetznerServer[] =>
    Array.from({ length: count }, (_, index) => live(`shop-web-${index + 1}`, index + 1));

  it('has nothing to do while the count is inside its limits', () => {
    for (const count of [2, 3, 4, 5, 6]) {
      const plan = planScale({ project: 'shop', fleet: fleet(scaled(2, 6)), recorded: [], live: servers(count) });
      expect(plan.create).toEqual([]);
      expect(plan.remove).toEqual([]);
      expect(plan.wantedHetzner).toBe(count);
    }
  });

  it('creates up to min when the fleet is below it', () => {
    const plan = planScale({ project: 'shop', fleet: fleet(scaled(3, 6)), recorded: [], live: servers(1) });
    expect(plan.create).toEqual(['shop-web-2', 'shop-web-3']);
    expect(plan.remove).toEqual([]);
  });

  it('removes down to max when the fleet is above it', () => {
    const plan = planScale({ project: 'shop', fleet: fleet(scaled(2, 4)), recorded: [], live: servers(6) });
    expect(names(plan.remove)).toEqual(['shop-web-6', 'shop-web-5']);
    expect(plan.create).toEqual([]);
  });

  it('counts fixed members in the total it holds inside the limits', () => {
    const plan = planScale({
      project: 'shop',
      fleet: fleet({ ...scaled(2, 4), fixedServers: ['edge'] }),
      recorded: [],
      live: servers(4),
    });
    expect(plan.wantedHetzner).toBe(3);
    expect(names(plan.remove)).toEqual(['shop-web-4']);
  });

  it('lets wantedTotal override what the apps ask for', () => {
    const up = planScale({ project: 'shop', fleet: fleet(scaled(2, 6)), recorded: [], live: servers(3), wantedTotal: 5 });
    expect(up.create).toEqual(['shop-web-4', 'shop-web-5']);
    const down = planScale({ project: 'shop', fleet: fleet(scaled(2, 6)), recorded: [], live: servers(3), wantedTotal: 2 });
    expect(names(down.remove)).toEqual(['shop-web-3']);
    const fixedOnes = planScale({
      project: 'shop',
      fleet: fleet({ fixedServers: ['edge'] }),
      recorded: [],
      live: servers(2),
      wantedTotal: 2,
    });
    expect(fixedOnes.wantedHetzner).toBe(1);
    expect(names(fixedOnes.remove)).toEqual(['shop-web-2']);
    const zero = planScale({ project: 'shop', fleet: fleet(), recorded: [], live: servers(2), wantedTotal: 0 });
    expect(zero.wantedHetzner).toBe(0);
  });
});


describe('planScale: pending servers', () => {
  const pending = (name: string, id: number): HetznerServer => ({ ...live(name, id), labels: { [PENDING_LABEL]: 'true' } });

  it('lists kept pending servers in finish, sorted by name, and no others', () => {
    const plan = planScale({
      project: 'shop',
      fleet: fleet({ apps: [{ name: 'api', replicas: 4, autoscale: undefined }] }),
      recorded: [],
      live: [pending('shop-web-4', 4), live('shop-web-1', 1), pending('shop-web-2', 2), live('shop-web-3', 3)],
    });
    expect(names(plan.finish)).toEqual(['shop-web-2', 'shop-web-4']);
    expect(names(plan.keep)).toEqual(['shop-web-4', 'shop-web-1', 'shop-web-2', 'shop-web-3']);
    expect(plan.create).toEqual([]);
    expect(plan.remove).toEqual([]);
  });

  it('has an empty finish when nothing is pending', () => {
    const plan = planScale({ project: 'shop', fleet: fleet(), recorded: [], live: [live('shop-web-1', 1), live('shop-web-2', 2)] });
    expect(plan.finish).toEqual([]);
  });

  it('puts a pending server chosen for removal in remove, never in finish', () => {
    const plan = planScale({
      project: 'shop',
      fleet: fleet(),
      recorded: [],
      live: [live('shop-web-1', 1), live('shop-web-2', 2), pending('shop-web-3', 3)],
    });
    expect(names(plan.remove)).toEqual(['shop-web-3']);
    expect(plan.finish).toEqual([]);
  });

  it('does not treat a label with another value as pending', () => {
    const odd: HetznerServer = { ...live('shop-web-1', 1), labels: { [PENDING_LABEL]: 'false' } };
    const plan = planScale({ project: 'shop', fleet: fleet({ apps: [{ name: 'api', replicas: 1, autoscale: undefined }] }), recorded: [], live: [odd] });
    expect(plan.finish).toEqual([]);
  });
});
