import { describe, expect, it } from 'vitest';
import { composition } from '../../src/compose/compile.js';
import { listProviderFleets } from '../../src/compose/provider-fleets.js';
import { backend, fleet, server } from '../../src/compose/resources.js';

describe('listProviderFleets', () => {
  it('lists only Hetzner fleets, without compiling, even when they are empty', () => {
    const web = fleet('web')
      .hetzner({ type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'] })
      .balancer()
      .minReplicas(1);
    const plain = fleet('batch').add(server('one').ssh('203.0.113.1'));
    const fixedHetzner = fleet('edge')
      .add(server('edge-0').ssh('203.0.113.2'))
      .hetzner({ type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'] });

    const value = composition([
      backend('worker').on(web).replicas(2).domain('worker.example.com'),
      backend('api').on(web).replicas(4).domain('api.example.com'),
      backend('quiet').on(web).domain('quiet.example.com'),
      backend('jobs').on(plain).port(3000),
      fixedHetzner,
    ]);

    const fleets = listProviderFleets(value);

    expect(fleets.map((item) => item.name)).toEqual(['edge', 'web']);
    const [edge, found] = fleets;
    expect(edge?.fixedServers).toEqual(['edge-0']);
    expect(edge?.apps).toEqual([]);
    expect(edge?.wantedServers).toBe(0);
    expect(edge?.balancer).toBe(false);
    expect(edge?.minReplicas).toBeUndefined();
    expect(found).toMatchObject({
      name: 'web',
      fixedServers: [],
      minReplicas: 1,
      balancer: true,
      wantedServers: 4,
      apps: [
        { name: 'api', replicas: 4 },
        { name: 'quiet', replicas: undefined },
        { name: 'worker', replicas: 2 },
      ],
      hetzner: { type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'], image: 'ubuntu-24.04', user: 'deploy' },
    });
  });

  it('returns nothing for a composition without Hetzner fleets', () => {
    expect(listProviderFleets(composition([backend('api').on(server('a').ssh('203.0.113.1'))]))).toEqual([]);
  });
});
