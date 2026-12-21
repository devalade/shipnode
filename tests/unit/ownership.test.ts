import { describe, expect, it } from 'vitest';
import {
  BALANCER_PROJECT_PREFIX,
  PROJECT_LABEL,
  balancerProjectHeader,
  isSafeProjectName,
  parseBalancerProject,
  projectMarkerPath,
  writeProjectMarkerCommand,
} from '../../src/shared/ownership.js';

describe('ownership markers', () => {
  it('names the docker label and balancer header prefix', () => {
    expect(PROJECT_LABEL).toBe('shipnode.project');
    expect(BALANCER_PROJECT_PREFIX).toBe('# shipnode project: ');
  });

  it('puts the app marker under .shipnode/project', () => {
    expect(projectMarkerPath('/var/www/shop/api')).toBe('/var/www/shop/api/.shipnode/project');
  });

  it('accepts safe project names and rejects unsafe or empty ones', () => {
    expect(isSafeProjectName('shop')).toBe(true);
    expect(isSafeProjectName('my_app-2')).toBe(true);
    expect(isSafeProjectName('a'.repeat(100))).toBe(true);
    expect(isSafeProjectName('')).toBe(false);
    expect(isSafeProjectName('a'.repeat(101))).toBe(false);
    expect(isSafeProjectName('shop;rm -rf /')).toBe(false);
    expect(isSafeProjectName('shop name')).toBe(false);
    expect(isSafeProjectName('../../etc')).toBe(false);
  });

  it('builds a quoted shell command writing the project marker', () => {
    const command = writeProjectMarkerCommand('/var/www/shop/api', 'shop');

    expect(command).toBe(
      "mkdir -p '/var/www/shop/api/.shipnode' && " +
      "printf '%s\\n' 'shop' > '/var/www/shop/api/.shipnode/project'",
    );
  });

  it('quotes paths and project names containing single quotes', () => {
    const command = writeProjectMarkerCommand("/var/www/it's/api", 'shop');

    expect(command).toContain("'/var/www/it'\"'\"'s/api/.shipnode'");
    expect(command).toContain("> '/var/www/it'\"'\"'s/api/.shipnode/project'");
  });

  it('writes a balancer header only for a safe project name', () => {
    expect(balancerProjectHeader('shop')).toBe('# shipnode project: shop\n');
    expect(balancerProjectHeader(undefined)).toBe('');
    expect(balancerProjectHeader('bad;name')).toBe('');
    expect(balancerProjectHeader('')).toBe('');
  });

  it('parses the project name from the first balancer line', () => {
    expect(parseBalancerProject('# shipnode project: shop')).toBe('shop');
    expect(parseBalancerProject('# shipnode project: shop\n')).toBe('shop');
    expect(parseBalancerProject('# shipnode project: my_app-2')).toBe('my_app-2');
    expect(parseBalancerProject('api.example.com {')).toBeUndefined();
    expect(parseBalancerProject('# shipnode project: bad;name')).toBeUndefined();
    expect(parseBalancerProject('# shipnode project: ')).toBeUndefined();
  });
});
