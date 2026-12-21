import { describe, expect, it } from 'vitest';
import { instancePorts, webInstances } from '../../src/domain/pm2/instances.js';

const web = (instances?: number) => ({ apps: [{ name: 'api', port: 3000, instances }] });

describe('webInstances', () => {
  it('is the web process instance count for a PM2 backend', () => {
    expect(webInstances({ appType: 'backend', pm2: web(3) })).toBe(3);
  });

  it('is 1 without instances, for a frontend, and for a worker-only app', () => {
    expect(webInstances({ appType: 'backend', pm2: web() })).toBe(1);
    expect(webInstances({ appType: 'frontend', pm2: web(3) })).toBe(1);
    expect(webInstances({ appType: 'backend', pm2: { apps: [{ name: 'jobs', instances: 4 }] } })).toBe(1);
  });

  it('is 1 under watt and orange, where instances means something else', () => {
    expect(webInstances({ appType: 'backend', runtime: 'watt', pm2: web(3) })).toBe(1);
    expect(webInstances({ appType: 'backend', runtime: 'orange', pm2: web(3) })).toBe(1);
  });
});

describe('instancePorts', () => {
  it('counts up from the base port', () => {
    expect(instancePorts(3000, 3)).toEqual([3000, 3001, 3002]);
    expect(instancePorts(13000, 1)).toEqual([13000]);
    expect(instancePorts(3000, 0)).toEqual([3000]);
  });
});
