import { describe, expect, it } from 'vitest';
import { fleetTag, isSilentTag } from '../../src/domain/digitalocean/client.js';
import { digitalocean } from '../../src/domain/digitalocean/provider.js';
import type { ProvidedServer, ProviderContext } from '../../src/domain/provider/contract.js';

const TOKEN = 'dop-secret-for-provider-tests';
const OWNER = 'shipnode:fleet:shop:web';
const ENDPOINT = 'http://digitalocean.invalid';
const OPTIONS = { size: 's-1vcpu-1gb', region: 'fra1', sshKeys: ['laptop'] };

interface Recorded {
  method: string;
  path: string;
  body: unknown;
}

interface Droplet {
  id: number;
  name: string;
  tags: string[];
  vpc?: string;
}

function wire(droplet: Droplet, status = 'active'): Record<string, unknown> {
  return {
    id: droplet.id,
    name: droplet.name,
    status,
    created_at: '2026-06-01T10:00:00Z',
    tags: droplet.tags,
    vpc_uuid: droplet.vpc ?? 'default-vpc',
    networks: {
      v4: status === 'new' ? [] : [
        { ip_address: '10.0.0.5', type: 'private' },
        { ip_address: `203.0.113.${droplet.id % 250}`, type: 'public' },
      ],
    },
  };
}

/** A small stateful fake of the DigitalOcean API. It never opens a connection. */
function fakeApi(initial: Droplet[] = [], options: { pageSize?: number } = {}) {
  const droplets = new Map<number, Droplet>(initial.map((entry) => [entry.id, entry]));
  const requests: Recorded[] = [];
  let nextId = 500;
  let polls = 0;
  const reply = (body: unknown, status = 200): Promise<Response> =>
    Promise.resolve(new Response(JSON.stringify(body), { status }));
  const empty = (): Promise<Response> => Promise.resolve(new Response(null, { status: 204 }));
  const impl = (input: string | URL | globalThis.Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const path = url.pathname;
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    requests.push({ method, path, body });
    if (method === 'GET' && path === '/account/keys') {
      return reply({ ssh_keys: [{ id: 11, name: 'laptop' }, { id: 12, name: 'laptop' }, { id: 13, name: 'ci' }], links: {} });
    }
    if (method === 'GET' && path === '/droplets') {
      const all = [...droplets.values()];
      const size = options.pageSize ?? 200;
      const page = Number(url.searchParams.get('page'));
      const next = page * size < all.length ? { next: 'more' } : {};
      return reply({ droplets: all.slice((page - 1) * size, page * size).map((entry) => wire(entry)), links: { pages: next } });
    }
    if (method === 'POST' && path === '/droplets') {
      const sent = body as { name: string; tags: string[]; vpc_uuid?: string };
      nextId += 1;
      const created: Droplet = {
        id: nextId,
        name: sent.name,
        tags: [...sent.tags],
        ...(sent.vpc_uuid === undefined ? {} : { vpc: sent.vpc_uuid }),
      };
      droplets.set(created.id, created);
      return reply({ droplet: { ...wire(created, 'new'), tags: [] } }, 202);
    }
    if (method === 'POST' && path === '/tags') {
      return reply({ tag: {} }, 201);
    }
    const tagged = /^\/tags\/([^/]+)\/resources$/.exec(path);
    if (tagged !== null) {
      const tag = decodeURIComponent(tagged[1] ?? '');
      const sent = body as { resources: { resource_id: string }[] };
      const target = droplets.get(Number(sent.resources[0]?.resource_id));
      if (target !== undefined) {
        const others = target.tags.filter((entry) => entry !== tag);
        target.tags = method === 'POST' ? [...others, tag] : others;
      }
      return empty();
    }
    const match = /^\/droplets\/(\d+)$/.exec(path);
    const id = Number(match?.[1]);
    const found = droplets.get(id);
    if (method === 'GET' && found !== undefined) {
      polls += 1;
      return reply({ droplet: wire(found, polls < 2 ? 'new' : 'active') });
    }
    if (method === 'DELETE' && found !== undefined) {
      droplets.delete(id);
      return empty();
    }
    return reply({ id: 'not_found', message: 'gone' }, 404);
  };
  return { fetch: impl, requests, droplets };
}

const noSleep = (): Promise<void> => Promise.resolve();

function context(overrides: Partial<ProviderContext> = {}): ProviderContext {
  return {
    project: 'shop',
    fleet: 'web',
    env: { DIGITALOCEAN_ACCESS_TOKEN: TOKEN, DIGITALOCEAN_ENDPOINT: ENDPOINT },
    ...overrides,
  };
}

function connect(api: ReturnType<typeof fakeApi>, extra: { vpc?: string; sshKeys?: string[] } = {}) {
  return digitalocean({ ...OPTIONS, ...extra }, { fetch: api.fetch, sleep: noSleep }).connect(context());
}

function ghost(id: string): ProvidedServer {
  return { id, name: 'stranger', host: undefined, privateAddress: undefined, created: undefined, pending: true };
}

function writes(requests: Recorded[]): Recorded[] {
  return requests.filter((request) => request.method !== 'GET');
}

describe('digitalocean(): settings and connect', () => {
  it('has its name, default user and problems', () => {
    const provider = digitalocean(OPTIONS);
    expect(provider.name).toBe('digitalocean');
    expect(provider.ssh).toEqual({ user: 'deploy' });
    expect(provider.problems()).toEqual([]);
    expect(digitalocean({ size: '', region: '', sshKeys: [] }).problems()).toEqual([
      'digitalocean() needs a size and a region',
      'digitalocean() needs at least one SSH key name',
    ]);
  });

  it('rejects a missing token or a bad name without a request', async () => {
    const api = fakeApi();
    const provider = digitalocean(OPTIONS, { fetch: api.fetch, sleep: noSleep });
    await expect(provider.connect(context({ env: {} }))).rejects.toThrow('DIGITALOCEAN_ACCESS_TOKEN is not set');
    await expect(provider.connect(context({ project: 'Shop' }))).rejects.toThrow('a DigitalOcean tag needs lowercase letters');
    await expect(provider.connect(context({ fleet: 'web.tier' }))).rejects.toThrow('fleet name "web.tier"');
    expect(api.requests).toEqual([]);
  });

  it('never puts the token in an error', async () => {
    const denied = (): Promise<Response> =>
      Promise.resolve(new Response(JSON.stringify({ id: 'unauthorized', message: `token ${TOKEN} is invalid` }), { status: 401 }));
    const session = await digitalocean(OPTIONS, { fetch: denied, sleep: noSleep }).connect(context());
    const message = await session.list().then(() => '', (error: unknown) => String(error));
    expect(message).toContain('(check DIGITALOCEAN_ACCESS_TOKEN)');
    expect(message).not.toContain(TOKEN);
  });
});

describe('digitalocean(): list and create', () => {
  it('paginates, drops a droplet without the tag and maps the fields', async () => {
    const api = fakeApi(
      [
        { id: 2, name: 'shop-web-2', tags: [OWNER, 'shipnode:pending', 'shipnode:silent:1', 'shipnode:silent:3'] },
        { id: 3, name: 'stranger', tags: [] },
        { id: 1, name: 'shop-web-1', tags: [OWNER] },
      ],
      { pageSize: 2 },
    );
    const session = await connect(api);
    const common = { privateAddress: undefined, created: '2026-06-01T10:00:00Z' };
    expect(await session.list()).toEqual([
      { ...common, id: '1', name: 'shop-web-1', host: '203.0.113.1', pending: false },
      { ...common, id: '2', name: 'shop-web-2', host: '203.0.113.2', pending: true, silentPasses: 3 },
    ]);
    expect(api.requests).toHaveLength(2);
  });

  it('sends key ids and tags, waits for the address, and keeps the sent tags when the answer lags', async () => {
    const api = fakeApi();
    const session = await connect(api);
    const created = await session.create('shop-web-1');
    expect(api.requests.find((request) => request.method === 'POST')?.body).toEqual({
      name: 'shop-web-1',
      region: 'fra1',
      size: 's-1vcpu-1gb',
      image: 'ubuntu-24-04-x64',
      ssh_keys: [11, 12],
      tags: [OWNER, 'shipnode:pending'],
    });
    expect(created).toMatchObject({ id: '501', host: '203.0.113.1', privateAddress: undefined, pending: true });
    expect(api.requests.filter((request) => request.path === '/droplets/501')).toHaveLength(2);
  });

  it('reports the private address with a vpc', async () => {
    const api = fakeApi();
    const session = await connect(api, { vpc: 'vpc-1' });
    expect((await session.create('shop-web-1')).privateAddress).toBe('10.0.0.5');
    expect(api.requests.find((request) => request.method === 'POST')?.body).toMatchObject({ vpc_uuid: 'vpc-1' });
  });

  it('creates nothing for an unknown SSH key', async () => {
    const api = fakeApi();
    const session = await connect(api, { sshKeys: ['nope'] });
    await expect(session.create('shop-web-1')).rejects.toThrow('SSH key "nope" was not found');
    expect(writes(api.requests)).toEqual([]);
  });
});

describe('digitalocean(): marks and destroy', () => {
  it('markReady removes only the pending tag, and the silent count goes 1, 2, 0', async () => {
    const api = fakeApi([{ id: 1, name: 'shop-web-1', tags: [OWNER, 'team', 'shipnode:pending'] }]);
    const session = await connect(api);
    const [listed] = await session.list();
    if (listed === undefined || session.setSilentPasses === undefined) {
      throw new Error('expected a server and setSilentPasses');
    }
    await session.markReady(listed);
    expect(api.droplets.get(1)?.tags).toEqual([OWNER, 'team']);
    await session.setSilentPasses(listed, 1);
    await session.setSilentPasses(listed, 2);
    expect(api.droplets.get(1)?.tags).toEqual([OWNER, 'team', 'shipnode:silent:2']);
    expect((await session.list())[0]?.silentPasses).toBe(2);
    await session.setSilentPasses(listed, 0);
    expect(api.droplets.get(1)?.tags).toEqual([OWNER, 'team']);
  });

  it('destroy deletes, and counts a 404 as deleted', async () => {
    const api = fakeApi([{ id: 1, name: 'shop-web-1', tags: [OWNER] }]);
    const session = await connect(api);
    const [listed] = await session.list();
    await session.destroy(listed ?? ghost('1'));
    expect(api.droplets.size).toBe(0);
    await session.destroy(listed ?? ghost('1'));
  });

  it('refuses, with no request, an id it never returned or a droplet without the tag', async () => {
    const api = fakeApi([{ id: 9, name: 'stranger', tags: [] }]);
    const session = await connect(api);
    await session.list();
    const before = api.requests.length;
    await expect(session.destroy(ghost('9'))).rejects.toThrow('refusing to delete stranger');
    await expect(session.markReady(ghost('9'))).rejects.toThrow('refusing to change stranger');
    expect(api.requests).toHaveLength(before);
  });
});

it('no project and fleet name can spell the dead-pass tag', () => {
  expect(isSilentTag(fleetTag('silent', '3'))).toBe(false);
});
