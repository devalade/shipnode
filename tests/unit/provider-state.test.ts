import { mkdtemp, readFile, readdir, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProvidedServer } from '../../src/domain/provider/contract.js';
import {
  PROVIDER_STATE_PATH,
  readProviderState,
  stateFromServers,
  withFleet,
  writeProviderState,
  type ProviderState,
} from '../../src/config/provider-state.js';

let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'shipnode-state-'));
});

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

describe('provider state file', () => {
  it('reads a missing file as an empty state', async () => {
    expect(await readProviderState(cwd)).toEqual({ version: 1, fleets: {} });
  });

  it('round-trips and ends with a newline', async () => {
    const state: ProviderState = {
      version: 1,
      fleets: { web: [{ name: 'shop-web-1', id: '1', host: '203.0.113.1', privateAddress: '10.0.0.2' }] },
    };
    await writeProviderState(cwd, state);
    expect(await readProviderState(cwd)).toEqual(state);
    const raw = await readFile(join(cwd, PROVIDER_STATE_PATH), 'utf8');
    expect(raw.endsWith('}\n')).toBe(true);
    expect(await readdir(join(cwd, '.shipnode'))).toEqual(['servers.json']);
  });

  it('writes fleets and servers in a stable order', async () => {
    await writeProviderState(cwd, {
      version: 1,
      fleets: {
        worker: [{ name: 'b-2', id: '2', host: '2.2.2.2' }, { name: 'b-1', id: '1', host: '1.1.1.1' }],
        api: [{ name: 'a-1', id: '3', host: '3.3.3.3' }],
      },
    });
    const parsed: unknown = JSON.parse(await readFile(join(cwd, PROVIDER_STATE_PATH), 'utf8'));
    expect(JSON.stringify(parsed)).toBe(JSON.stringify({
      version: 1,
      fleets: {
        api: [{ name: 'a-1', id: '3', host: '3.3.3.3' }],
        worker: [{ name: 'b-1', id: '1', host: '1.1.1.1' }, { name: 'b-2', id: '2', host: '2.2.2.2' }],
      },
    }));
  });

  it('names the file and the fix when the JSON is invalid', async () => {
    await mkdir(join(cwd, '.shipnode'));
    await writeFile(join(cwd, PROVIDER_STATE_PATH), '{ nope', 'utf8');
    await expect(readProviderState(cwd)).rejects.toThrow(
      /\.shipnode\/servers\.json.*shipnode scale <fleet> --sync/,
    );
  });

  it('rejects a wrong shape', async () => {
    await mkdir(join(cwd, '.shipnode'));
    await writeFile(join(cwd, PROVIDER_STATE_PATH), JSON.stringify({ version: 2, fleets: {} }), 'utf8');
    await expect(readProviderState(cwd)).rejects.toThrow('expected shape');
    await writeFile(
      join(cwd, PROVIDER_STATE_PATH),
      JSON.stringify({ version: 1, fleets: { web: [{ name: 'x' }] } }),
      'utf8',
    );
    await expect(readProviderState(cwd)).rejects.toThrow('shipnode scale <fleet> --sync');
  });
});

describe('withFleet', () => {
  const base: ProviderState = {
    version: 1,
    fleets: { web: [{ name: 'w-1', id: '1', host: '1.1.1.1' }] },
  };

  it('returns a new object and leaves the input alone', () => {
    const next = withFleet(base, 'api', [{ name: 'a-1', id: '2', host: '2.2.2.2' }]);
    expect(Object.keys(next.fleets).sort()).toEqual(['api', 'web']);
    expect(Object.keys(base.fleets)).toEqual(['web']);
    expect(next).not.toBe(base);
    expect(next.fleets.web).not.toBe(base.fleets.web);
  });

  it('replaces a fleet', () => {
    const next = withFleet(base, 'web', [{ name: 'w-9', id: '9', host: '9.9.9.9' }]);
    expect(next.fleets.web?.map((s) => s.name)).toEqual(['w-9']);
  });

  it('removes a fleet given an empty list', () => {
    expect(withFleet(base, 'web', []).fleets).toEqual({});
    expect(base.fleets.web).toHaveLength(1);
  });
});

describe('stateFromServers', () => {
  function provided(overrides: Partial<ProvidedServer>): ProvidedServer {
    return { id: '1', name: 's', host: '1.1.1.1', privateAddress: undefined, created: undefined, pending: false, ...overrides };
  }

  it('records the private address the provider reported', () => {
    const servers = [provided({ id: 'abc', name: 'w-1', privateAddress: '10.0.0.2' })];
    expect(stateFromServers(servers)).toEqual([
      { name: 'w-1', id: 'abc', host: '1.1.1.1', privateAddress: '10.0.0.2' },
    ]);
  });

  it('leaves privateAddress out when the provider reported none', () => {
    expect(stateFromServers([provided({})])).toEqual([{ name: 's', id: '1', host: '1.1.1.1' }]);
  });

  it('skips servers without a public address', () => {
    expect(stateFromServers([provided({ host: undefined })])).toEqual([]);
  });
});

describe('numeric ids in an older state file', () => {
  it('are read as strings, and written back as strings', async () => {
    await mkdir(join(cwd, '.shipnode'));
    await writeFile(
      join(cwd, PROVIDER_STATE_PATH),
      JSON.stringify({
        version: 1,
        fleets: { web: [{ name: 'w-1', id: 12345, host: '1.1.1.1', privateAddress: '10.0.0.2' }, { name: 'w-2', id: 'abc', host: '2.2.2.2' }] },
      }),
      'utf8',
    );

    const state = await readProviderState(cwd);

    expect(state).toEqual({
      version: 1,
      fleets: {
        web: [
          { name: 'w-1', id: '12345', host: '1.1.1.1', privateAddress: '10.0.0.2' },
          { name: 'w-2', id: 'abc', host: '2.2.2.2' },
        ],
      },
    });
    await writeProviderState(cwd, state);
    const written: unknown = JSON.parse(await readFile(join(cwd, PROVIDER_STATE_PATH), 'utf8'));
    expect(written).toMatchObject({ version: 1, fleets: { web: [{ id: '12345' }, { id: 'abc' }] } });
  });

  it('still rejects an id that is neither a number nor a string', async () => {
    await mkdir(join(cwd, '.shipnode'));
    await writeFile(
      join(cwd, PROVIDER_STATE_PATH),
      JSON.stringify({ version: 1, fleets: { web: [{ name: 'w-1', id: { n: 1 }, host: '1.1.1.1' }] } }),
      'utf8',
    );
    await expect(readProviderState(cwd)).rejects.toThrow('expected shape');
  });
});
