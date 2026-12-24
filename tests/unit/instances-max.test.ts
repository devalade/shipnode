import { describe, expect, it } from 'vitest';
import { MAX_INSTANCES, instanceCount, reservedInstances, resolveInstances, webInstances, withCoreCount } from '../../src/domain/pm2/instances.js';
import { Pm2AppSchema } from '../../src/config/schema.js';
import { backend } from '../../src/compose/resources.js';
import { FakeRemoteExecutor } from '../testing/fake-executor.js';
import type { ShipnodeConfig } from '../../src/shared/types.js';

function configWith(instances: number | 'max'): ShipnodeConfig {
  return {
    apps: [{ name: 'api', appType: 'backend', pm2: { apps: [{ name: 'api', port: 3000, instances }] } }],
  } as unknown as ShipnodeConfig;
}

describe("instances('max')", () => {
  it('is accepted by the composition and kept until a server is known', () => {
    expect(backend('api').instances('max').definition.instances).toBe('max');
    expect(Pm2AppSchema.parse({ name: 'api', instances: 'max' }).instances).toBe('max');
    expect(() => Pm2AppSchema.parse({ name: 'api', instances: 'all' })).toThrow();
    const [app] = configWith('max').apps;
    expect(app === undefined ? 0 : webInstances(app)).toBe(1);
  });

  it('counts as one until resolved and reserves the most ports it can take', () => {
    expect(instanceCount('max')).toBe(1);
    expect(instanceCount(4)).toBe(4);
    expect(reservedInstances('max')).toBe(MAX_INSTANCES);
    expect(reservedInstances(3)).toBe(3);
  });

  it('becomes the core count of the server', async () => {
    const executor = new FakeRemoteExecutor();
    executor.when((command) => command === 'nproc', { stdout: '4\n', stderr: '', exitCode: 0 });
    const resolved = await resolveInstances(executor, configWith('max'));
    expect(resolved.apps[0]?.pm2?.apps[0]?.instances).toBe(4);
    const [app] = resolved.apps;
    expect(app === undefined ? 0 : webInstances(app)).toBe(4);
  });

  it('is capped, and never below one', () => {
    expect(withCoreCount(configWith('max'), 96).apps[0]?.pm2?.apps[0]?.instances).toBe(MAX_INSTANCES);
    expect(withCoreCount(configWith('max'), 0).apps[0]?.pm2?.apps[0]?.instances).toBe(1);
  });

  it('does not ask the server when the count is a number', async () => {
    const executor = new FakeRemoteExecutor();
    const config = configWith(2);
    expect(await resolveInstances(executor, config)).toBe(config);
    expect(executor.getHistory()).toEqual([]);
  });

  it('fails with a clear message when the cores cannot be counted', async () => {
    const executor = new FakeRemoteExecutor();
    executor.when((command) => command === 'nproc', { stdout: '', stderr: 'not found', exitCode: 127 });
    await expect(resolveInstances(executor, configWith('max'))).rejects.toThrow(/CPU cores/);
  });
});
