import { describe, expect, it } from 'vitest';
import { composition } from '../../src/compose/compile.js';
import { listProviderFleets, wantedServers, type ProviderFleet } from '../../src/compose/provider-fleets.js';
import { backend, fleet, server } from '../../src/compose/resources.js';
import { hetzner } from '../../src/domain/hetzner/provider.js';
import { fakeProvider } from '../testing/fake-provider.js';

describe('listProviderFleets', () => {
  it('lists only fleets with a provider, without compiling, even when they are empty', () => {
    const web = fleet('web')
      .provider(hetzner({ type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'] }))
      .balancer()
      .minReplicas(1);
    const plain = fleet('batch').add(server('one').ssh('203.0.113.1'));
    const fixedProvided = fleet('edge')
      .add(server('edge-0').ssh('203.0.113.2'))
      .provider(hetzner({ type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'] }));

    const value = composition([
      backend('worker').on(web).replicas(2).domain('worker.example.com'),
      backend('api').on(web).replicas(4).domain('api.example.com'),
      backend('quiet').on(web).domain('quiet.example.com'),
      backend('jobs').on(plain).port(3000),
      fixedProvided,
    ]);

    const fleets = listProviderFleets(value);

    expect(fleets.map((item) => item.name)).toEqual(['edge', 'web']);
    const [edge, found] = fleets;
    expect(edge?.fixedServers).toEqual(['edge-0']);
    expect(edge?.apps).toEqual([]);
    expect(edge === undefined ? undefined : wantedServers(edge, 1)).toBe(0);
    expect(edge?.balancer).toBe(false);
    expect(edge?.minReplicas).toBeUndefined();
    expect(found === undefined ? undefined : wantedServers(found, 0)).toBe(4);
    expect(found).toMatchObject({
      name: 'web',
      fixedServers: [],
      minReplicas: 1,
      balancer: true,
      apps: [
        { name: 'api', replicas: 4, autoscale: undefined },
        { name: 'quiet', replicas: undefined, autoscale: undefined },
        { name: 'worker', replicas: 2, autoscale: undefined },
      ],
    });
    expect(found?.provider.name).toBe('hetzner');
    expect(found?.provider.ssh).toEqual({ user: 'deploy' });
  });

  it('returns nothing for a composition without provider fleets', () => {
    expect(listProviderFleets(composition([backend('api').on(server('a').ssh('203.0.113.1'))]))).toEqual([]);
  });
});

describe('wantedServers', () => {
  const none = { name: 'x', replicas: undefined, autoscale: undefined };
  const base: ProviderFleet = {
    name: 'web',
    provider: fakeProvider().provider,
    fixedServers: [],
    minReplicas: undefined,
    balancer: true,
    apps: [],
  };
  const scaled = (min: number, max: number): ProviderFleet['apps'][number] => ({
    name: 'api',
    replicas: undefined,
    autoscale: { min, max, load: 70 },
  });
  const fixed = (replicas: number): ProviderFleet['apps'][number] => ({ name: 'api', replicas, autoscale: undefined });

  it('is 0 when no app says', () => {
    expect(wantedServers(base, 3)).toBe(0);
    expect(wantedServers({ ...base, apps: [none] }, 3)).toBe(0);
  });

  it('is the highest replicas', () => {
    expect(wantedServers({ ...base, apps: [fixed(2), { ...fixed(4), name: 'b' }] }, 0)).toBe(4);
    expect(wantedServers({ ...base, apps: [fixed(4)] }, 9)).toBe(4);
  });

  it('keeps an autoscaled fleet at the count it has while that is inside the limits', () => {
    const fleet = { ...base, apps: [scaled(2, 6)] };
    expect(wantedServers(fleet, 2)).toBe(2);
    expect(wantedServers(fleet, 4)).toBe(4);
    expect(wantedServers(fleet, 6)).toBe(6);
  });

  it('grows an autoscaled fleet to min and shrinks it to max', () => {
    const fleet = { ...base, apps: [scaled(2, 6)] };
    expect(wantedServers(fleet, 0)).toBe(2);
    expect(wantedServers(fleet, 1)).toBe(2);
    expect(wantedServers(fleet, 9)).toBe(6);
  });

  it('takes the highest of a mix of fixed and autoscaled apps', () => {
    const fleet = { ...base, apps: [fixed(3), { ...scaled(2, 6), name: 'b' }] };
    expect(wantedServers(fleet, 2)).toBe(3);
    expect(wantedServers(fleet, 5)).toBe(5);
    expect(wantedServers(fleet, 9)).toBe(6);
  });
});

describe('listProviderFleets: autoscale', () => {
  it('carries the limits of each app', () => {
    const web = fleet('web').provider(hetzner({ type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'] }));
    const limits = { min: 2, max: 6, load: 70 };
    const [found] = listProviderFleets(
      composition([
        backend('api').on(web).autoscale(limits).domain('api.example.com'),
        backend('jobs').on(web).replicas(2),
      ]),
    );
    expect(found?.apps).toEqual([
      { name: 'api', replicas: undefined, autoscale: limits },
      { name: 'jobs', replicas: 2, autoscale: undefined },
    ]);
  });

  it('marks only the apps on the Watt runtime', () => {
    const web = fleet('web').provider(hetzner({ type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'] }));
    const [found] = listProviderFleets(
      composition([
        backend('api').on(web).watt({ main: 'dist/server.js' }).domain('api.example.com'),
        backend('jobs').on(web).replicas(2),
      ]),
    );
    expect(found?.apps.map((app) => app.watt)).toEqual([true, undefined]);
  });
});
