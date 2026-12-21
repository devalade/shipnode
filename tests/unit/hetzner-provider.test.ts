import { describe, expect, it } from 'vitest';
import { hetzner } from '../../src/domain/hetzner/provider.js';
import type { ProviderContext } from '../../src/domain/provider/contract.js';

const TOKEN = 'tok-secret-for-provider-tests';
const PROJECT = 'shop';
const OURS = { 'shipnode.project': PROJECT, 'shipnode.fleet': 'web' };

interface Request {
  method: string;
  url: string;
  body: unknown;
}

interface ApiServer {
  id: number;
  name: string;
  status?: string;
  ipv4?: string;
  privateNet?: { network: number; ip: string }[];
  labels: Record<string, string>;
  created?: string;
}

function wire(server: ApiServer): Record<string, unknown> {
  return {
    id: server.id,
    name: server.name,
    status: server.status ?? 'running',
    public_net: { ipv4: { ip: server.ipv4 ?? `203.0.113.${server.id}` } },
    private_net: server.privateNet ?? [],
    labels: server.labels,
    ...(server.created === undefined ? {} : { created: server.created }),
  };
}

/** A small fake of the Hetzner Cloud API. It never opens a connection. */
function fakeApi(initial: ApiServer[] = [], options: { networks?: { id: number; name: string }[]; afterCreate?: Partial<ApiServer> } = {}) {
  const servers = new Map<number, ApiServer>(initial.map((entry) => [entry.id, entry]));
  const requests: Request[] = [];
  let nextId = 500;
  const reply = (body: unknown, status = 200): Promise<Response> => Promise.resolve(new Response(JSON.stringify(body), { status }));
  const impl = (input: string | URL | Request | globalThis.Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    requests.push({ method, url, body });
    const path = url.replace('https://api.hetzner.cloud/v1', '').replace('http://hetzner.invalid', '');
    if (method === 'GET' && path.startsWith('/networks')) {
      return reply({ networks: options.networks ?? [] });
    }
    if (method === 'GET' && path.startsWith('/servers?')) {
      return reply({ servers: [...servers.values()].map(wire), meta: { pagination: { next_page: null } } });
    }
    if (method === 'POST' && path === '/servers') {
      const sent = typeof body === 'object' && body !== null ? body : {};
      const labels = 'labels' in sent && typeof sent.labels === 'object' && sent.labels !== null ? Object.fromEntries(Object.entries(sent.labels).map(([key, value]) => [key, String(value)])) : {};
      nextId += 1;
      const created: ApiServer = {
        id: nextId,
        name: 'name' in sent ? String(sent.name) : 'unnamed',
        labels,
        privateNet: [],
        created: '2026-06-01T10:00:00+00:00',
        ...options.afterCreate,
      };
      servers.set(created.id, created);
      return reply({ server: wire({ ...created, status: 'initializing' }), action: { id: 1 } }, 201);
    }
    const match = /^\/servers\/(\d+)$/.exec(path);
    const id = match === null ? undefined : Number(match[1]);
    const found = id === undefined ? undefined : servers.get(id);
    if (method === 'GET' && found !== undefined) {
      return reply({ server: wire(found) });
    }
    if (method === 'PUT' && found !== undefined) {
      const sent = typeof body === 'object' && body !== null && 'labels' in body && typeof body.labels === 'object' && body.labels !== null ? body.labels : {};
      found.labels = Object.fromEntries(Object.entries(sent).map(([key, value]) => [key, String(value)]));
      return reply({ server: wire(found) });
    }
    if (method === 'DELETE' && id !== undefined) {
      servers.delete(id);
      return reply({ action: { id: 2 } });
    }
    return reply({ error: { code: 'not_found', message: `no route for ${method} ${path}` } }, 404);
  };
  return { fetch: impl, requests, servers };
}

const noSleep = (): Promise<void> => Promise.resolve();

function context(overrides: Partial<ProviderContext> = {}): ProviderContext {
  return { project: PROJECT, fleet: 'web', env: { HCLOUD_TOKEN: TOKEN, HCLOUD_ENDPOINT: 'http://hetzner.invalid' }, ...overrides };
}

const OPTIONS = { type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'] };

function writes(requests: Request[]): Request[] {
  return requests.filter((request) => request.method !== 'GET');
}

describe('hetzner(): the dead-pass count', () => {
  it('stores it as a label, keeps every other label, and removes it at 0', async () => {
    const labels = { ...OURS, team: 'a' };
    const api = fakeApi([{ id: 1, name: 'shop-web-1', labels }]);
    const session = await hetzner(OPTIONS, { fetch: api.fetch, sleep: noSleep }).connect(context());
    const [first] = await session.list();
    if (first === undefined || session.setSilentPasses === undefined) {
      throw new Error('expected a server and setSilentPasses');
    }
    await session.setSilentPasses(first, 2);
    expect(api.servers.get(1)?.labels).toEqual({ ...labels, 'shipnode.silent': '2' });
    expect((await session.list())[0]?.silentPasses).toBe(2);
    await session.setSilentPasses(first, 0);
    expect(api.servers.get(1)?.labels).toEqual(labels);
  });
});

describe('hetzner(): the settings', () => {
  it('is named hetzner and logs in as deploy by default', () => {
    const provider = hetzner(OPTIONS);
    expect(provider.name).toBe('hetzner');
    expect(provider.ssh).toEqual({ user: 'deploy' });
    expect(provider.problems()).toEqual([]);
  });

  it('keeps an explicit user and identity file', () => {
    expect(hetzner({ ...OPTIONS, user: 'ops', identityFile: '/keys/web' }).ssh).toEqual({ user: 'ops', identityFile: '/keys/web' });
  });

  it('reports a missing type, location or SSH key without a network call', () => {
    expect(hetzner({ ...OPTIONS, type: '' }).problems()).toEqual(['hetzner() needs a type and a location']);
    expect(hetzner({ ...OPTIONS, location: '' }).problems()).toEqual(['hetzner() needs a type and a location']);
    expect(hetzner({ ...OPTIONS, sshKeys: [] }).problems()).toEqual(['hetzner() needs at least one SSH key name']);
    expect(hetzner({ type: '', location: '', sshKeys: [] }).problems()).toHaveLength(2);
  });

  it('copies the SSH key list it is given', async () => {
    const keys = ['laptop'];
    const api = fakeApi();
    const provider = hetzner({ ...OPTIONS, sshKeys: keys }, { fetch: api.fetch, sleep: noSleep });
    keys.push('ci');
    const session = await provider.connect(context());
    await session.create('shop-web-1');
    expect(api.requests.find((request) => request.method === 'POST')?.body).toMatchObject({ ssh_keys: ['laptop'] });
  });
});

describe('hetzner(): connect', () => {
  it('rejects without HCLOUD_TOKEN, says which variable to set, and makes no request', async () => {
    const api = fakeApi();
    const provider = hetzner(OPTIONS, { fetch: api.fetch, sleep: noSleep });
    await expect(provider.connect(context({ env: {} }))).rejects.toThrow('HCLOUD_TOKEN is not set');
    await expect(provider.connect(context({ env: { HCLOUD_TOKEN: '   ' } }))).rejects.toThrow('HCLOUD_TOKEN is not set');
    expect(api.requests).toEqual([]);
  });

  it('never puts the token in an error', async () => {
    const failing = (): Promise<Response> => Promise.reject(new Error(`connect ECONNREFUSED while sending Bearer ${TOKEN}`));
    const refused = hetzner(OPTIONS, { fetch: failing, sleep: noSleep });
    const session = await refused.connect(context());
    const errors: string[] = [];
    for (const call of [() => session.list(), () => session.create('shop-web-1')]) {
      try {
        await call();
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    expect(errors).toHaveLength(2);
    expect(errors.join('\n')).not.toContain(TOKEN);

    const unauthorized = fakeApi();
    const denied = (input: string | URL | globalThis.Request, init?: RequestInit): Promise<Response> => {
      void unauthorized.fetch(input, init);
      return Promise.resolve(new Response(JSON.stringify({ error: { code: 'unauthorized', message: `token ${TOKEN} is invalid` } }), { status: 401 }));
    };
    const other = await hetzner(OPTIONS, { fetch: denied, sleep: noSleep }).connect(context());
    const message = await other.list().then(() => '', (error: unknown) => (error instanceof Error ? error.message : String(error)));
    expect(message).toContain('401');
    expect(message).not.toContain(TOKEN);
    const missing = await hetzner(OPTIONS).connect(context({ env: {} })).then(() => '', (error: unknown) => (error instanceof Error ? error.message : String(error)));
    expect(missing).not.toContain(TOKEN);
  });

  it('sends the token as a bearer header to HCLOUD_ENDPOINT', async () => {
    const seen: { url: string; authorization: string | null }[] = [];
    const spy = (input: string | URL | globalThis.Request, init?: RequestInit): Promise<Response> => {
      seen.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization') });
      return Promise.resolve(new Response(JSON.stringify({ servers: [], meta: { pagination: { next_page: null } } }), { status: 200 }));
    };
    const session = await hetzner(OPTIONS, { fetch: spy, sleep: noSleep }).connect(context({ env: { HCLOUD_TOKEN: TOKEN, HCLOUD_ENDPOINT: 'http://localhost:9/v1/' } }));
    await session.list();
    expect(seen[0]?.url.startsWith('http://localhost:9/v1/servers?')).toBe(true);
    expect(seen[0]?.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('rejects a project or fleet name that cannot be a label value, and makes no request', async () => {
    const api = fakeApi();
    const provider = hetzner(OPTIONS, { fetch: api.fetch, sleep: noSleep });
    await expect(provider.connect(context({ project: 'my shop' }))).rejects.toThrow('project name "my shop"');
    await expect(provider.connect(context({ project: '-shop' }))).rejects.toThrow('project name');
    await expect(provider.connect(context({ fleet: 'web tier' }))).rejects.toThrow('fleet name "web tier"');
    await expect(provider.connect(context({ fleet: 'a'.repeat(64) }))).rejects.toThrow('fleet name');
    expect(api.requests).toEqual([]);
  });
});

describe('hetzner(): list', () => {
  it('asks for both labels, maps the fields, and drops a server lacking either label even if the API returned it', async () => {
    const api = fakeApi(
      [
        { id: 1, name: 'shop-web-1', labels: OURS, created: '2026-01-01T00:00:00+00:00', ipv4: '203.0.113.1' },
        { id: 2, name: 'shop-web-2', labels: { ...OURS, 'shipnode.pending': 'true' }, ipv4: '203.0.113.2' },
        { id: 3, name: 'half', labels: { 'shipnode.project': PROJECT } },
        { id: 4, name: 'other-project', labels: { 'shipnode.project': 'other', 'shipnode.fleet': 'web' } },
        { id: 5, name: 'other-fleet', labels: { 'shipnode.project': PROJECT, 'shipnode.fleet': 'db' } },
        { id: 6, name: 'stranger', labels: {} },
      ],
    );
    const session = await hetzner(OPTIONS, { fetch: api.fetch, sleep: noSleep }).connect(context());

    const listed = await session.list();

    expect(listed).toEqual([
      { id: '1', name: 'shop-web-1', host: '203.0.113.1', privateAddress: undefined, created: '2026-01-01T00:00:00+00:00', pending: false },
      { id: '2', name: 'shop-web-2', host: '203.0.113.2', privateAddress: undefined, created: undefined, pending: true },
    ]);
    const query = decodeURIComponent(api.requests[0]?.url ?? '');
    expect(query).toContain('label_selector=shipnode.fleet=web,shipnode.project=shop');
  });

  it('does not treat a pending label with another value as pending', async () => {
    const api = fakeApi([
      { id: 1, name: 'shop-web-1', labels: { ...OURS, 'shipnode.pending': 'false' } },
      { id: 2, name: 'shop-web-2', labels: { ...OURS, 'shipnode.pending': '' } },
    ]);
    const session = await hetzner(OPTIONS, { fetch: api.fetch, sleep: noSleep }).connect(context());
    expect((await session.list()).map((entry) => entry.pending)).toEqual([false, false]);
  });

  it('reports the private address on the fleet network, and none on another network', async () => {
    const api = fakeApi(
      [{ id: 1, name: 'shop-web-1', labels: OURS, privateNet: [{ network: 7, ip: '10.9.9.9' }, { network: 42, ip: '10.0.0.2' }] }],
      { networks: [{ id: 42, name: 'internal' }] },
    );
    const withNetwork = await hetzner({ ...OPTIONS, network: 'internal' }, { fetch: api.fetch, sleep: noSleep }).connect(context());
    expect((await withNetwork.list())[0]?.privateAddress).toBe('10.0.0.2');

    const without = await hetzner(OPTIONS, { fetch: api.fetch, sleep: noSleep }).connect(context());
    expect((await without.list())[0]?.privateAddress).toBeUndefined();
  });

  it('finds the network id once per session', async () => {
    const api = fakeApi([{ id: 1, name: 'shop-web-1', labels: OURS }], {
      networks: [{ id: 42, name: 'internal' }],
      afterCreate: { privateNet: [{ network: 42, ip: '10.0.0.8' }] },
    });
    const session = await hetzner({ ...OPTIONS, network: 'internal' }, { fetch: api.fetch, sleep: noSleep }).connect(context());
    await session.list();
    await session.list();
    await session.create('shop-web-2');
    expect(api.requests.filter((request) => request.url.includes('/networks'))).toHaveLength(1);
  });

  it('rejects when the network does not exist', async () => {
    const api = fakeApi([], { networks: [] });
    const session = await hetzner({ ...OPTIONS, network: 'nope' }, { fetch: api.fetch, sleep: noSleep }).connect(context());
    await expect(session.list()).rejects.toThrow('network "nope" was not found');
    await expect(session.create('shop-web-1')).rejects.toThrow('network "nope" was not found');
    expect(writes(api.requests)).toEqual([]);
  });
});

describe('hetzner(): create', () => {
  it('sends type, image, location, SSH keys, both labels, the pending label and the network id', async () => {
    const api = fakeApi([], { networks: [{ id: 42, name: 'internal' }], afterCreate: { privateNet: [{ network: 42, ip: '10.0.0.8' }] } });
    const session = await hetzner(
      { type: 'cx22', location: 'fsn1', sshKeys: ['a', 'b'], image: 'debian-12', network: 'internal' },
      { fetch: api.fetch, sleep: noSleep },
    ).connect(context());

    const created = await session.create('shop-web-3');

    const post = api.requests.find((request) => request.method === 'POST');
    expect(post?.body).toEqual({
      name: 'shop-web-3',
      server_type: 'cx22',
      image: 'debian-12',
      location: 'fsn1',
      ssh_keys: ['a', 'b'],
      labels: { 'shipnode.project': PROJECT, 'shipnode.fleet': 'web', 'shipnode.pending': 'true' },
      networks: [42],
      start_after_create: true,
    });
    expect(created).toMatchObject({ name: 'shop-web-3', host: `203.0.113.${created.id}`, privateAddress: '10.0.0.8', pending: true });
  });

  it('defaults the image to ubuntu-24.04 and sends no network without one', async () => {
    const api = fakeApi();
    const session = await hetzner(OPTIONS, { fetch: api.fetch, sleep: noSleep }).connect(context());
    await session.create('shop-web-1');
    const post = api.requests.find((request) => request.method === 'POST');
    expect(post?.body).toMatchObject({ image: 'ubuntu-24.04', server_type: 'cpx22', location: 'nbg1' });
    expect(post?.body).not.toHaveProperty('networks');
    expect(api.requests.some((request) => request.url.includes('/networks'))).toBe(false);
  });

  it('waits until the server runs and has an address', async () => {
    let polls = 0;
    const base = fakeApi();
    const fetchImpl = async (input: string | URL | globalThis.Request, init?: RequestInit): Promise<Response> => {
      const response = await base.fetch(input, init);
      if ((init?.method ?? 'GET') === 'GET' && /\/servers\/\d+$/.test(String(input))) {
        polls += 1;
        if (polls < 3) {
          const json: unknown = await response.json();
          const server = typeof json === 'object' && json !== null && 'server' in json && typeof json.server === 'object' && json.server !== null ? json.server : {};
          return new Response(JSON.stringify({ server: { ...server, status: 'starting' } }), { status: 200 });
        }
      }
      return response;
    };
    const slept: number[] = [];
    const session = await hetzner(OPTIONS, { fetch: fetchImpl, sleep: (ms) => { slept.push(ms); return Promise.resolve(); } }).connect(context());
    await session.create('shop-web-1');
    expect(polls).toBe(3);
    expect(slept).toHaveLength(2);
  });

  it('says what Hetzner did before it failed', async () => {
    const api = fakeApi();
    const never = (input: string | URL | globalThis.Request, init?: RequestInit): Promise<Response> => {
      if ((init?.method ?? 'GET') === 'POST') {
        return api.fetch(input, init);
      }
      return Promise.resolve(new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'slow down' } }), { status: 429 }));
    };
    const session = await hetzner(OPTIONS, { fetch: never, sleep: noSleep }).connect(context());
    await expect(session.create('shop-web-1')).rejects.toThrow(
      'If Hetzner created the server, it carries the fleet labels and the next shipnode scale adopts it',
    );
  });
});

describe('hetzner(): markReady and destroy', () => {
  it('markReady sends the labels it has, minus the pending one', async () => {
    const api = fakeApi([{ id: 2, name: 'shop-web-2', labels: { ...OURS, env: 'prod', 'shipnode.pending': 'true' } }]);
    const session = await hetzner(OPTIONS, { fetch: api.fetch, sleep: noSleep }).connect(context());
    const [pending] = await session.list();
    expect(pending?.pending).toBe(true);

    await session.markReady(pending ?? { id: '', name: '', host: undefined, privateAddress: undefined, created: undefined, pending: false });

    expect(writes(api.requests)).toEqual([
      { method: 'PUT', url: 'http://hetzner.invalid/servers/2', body: { labels: { ...OURS, env: 'prod' } } },
    ]);
  });

  it('markReady acts on the labels the session saw, not on labels the caller passes in', async () => {
    const api = fakeApi([{ id: 2, name: 'shop-web-2', labels: { ...OURS, 'shipnode.pending': 'true' } }]);
    const session = await hetzner(OPTIONS, { fetch: api.fetch, sleep: noSleep }).connect(context());
    const [listed] = await session.list();
    await session.markReady({ ...(listed ?? { id: '2', name: 'shop-web-2', host: undefined, privateAddress: undefined, created: undefined }), pending: false, name: 'renamed', id: '2' });
    expect(writes(api.requests).map((request) => request.url)).toEqual(['http://hetzner.invalid/servers/2']);
    expect(api.servers.get(2)?.labels).toEqual(OURS);
  });

  it('destroy deletes the listed server and counts an already deleted one as deleted', async () => {
    const api = fakeApi([{ id: 3, name: 'shop-web-3', labels: OURS }]);
    const session = await hetzner(OPTIONS, { fetch: api.fetch, sleep: noSleep }).connect(context());
    const [listed] = await session.list();
    const target = listed ?? { id: '3', name: 'shop-web-3', host: undefined, privateAddress: undefined, created: undefined, pending: false };
    await session.destroy(target);
    expect(writes(api.requests)).toEqual([{ method: 'DELETE', url: 'http://hetzner.invalid/servers/3', body: undefined }]);
    await session.destroy(target);
    expect(api.servers.size).toBe(0);
  });

  it('destroy and markReady reject, with no request, for an id the session never returned', async () => {
    const api = fakeApi([
      { id: 1, name: 'shop-web-1', labels: OURS },
      { id: 9, name: 'stranger', labels: {} },
    ]);
    const session = await hetzner(OPTIONS, { fetch: api.fetch, sleep: noSleep }).connect(context());
    await session.list();
    const before = api.requests.length;
    const unknown = { id: '9', name: 'stranger', host: undefined, privateAddress: undefined, created: undefined, pending: true };
    await expect(session.destroy(unknown)).rejects.toThrow('refusing to delete stranger');
    await expect(session.markReady(unknown)).rejects.toThrow('refusing to change stranger');
    expect(api.requests).toHaveLength(before);
    expect(api.servers.has(9)).toBe(true);
  });

  it('destroy and markReady reject, with no request, before anything was listed', async () => {
    const api = fakeApi([{ id: 1, name: 'shop-web-1', labels: OURS }]);
    const session = await hetzner(OPTIONS, { fetch: api.fetch, sleep: noSleep }).connect(context());
    const target = { id: '1', name: 'shop-web-1', host: undefined, privateAddress: undefined, created: undefined, pending: true };
    await expect(session.destroy(target)).rejects.toThrow('refusing to delete');
    await expect(session.markReady(target)).rejects.toThrow('refusing to change');
    expect(api.requests).toEqual([]);
  });

  it("destroy and markReady reject, with no request, for a server that lacks this project's or the fleet label", async () => {
    // The API hands back a server without the labels right after creating it.
    const variants: Record<string, string>[] = [{}, { 'shipnode.project': 'other', 'shipnode.fleet': 'web' }, { 'shipnode.project': PROJECT }, { 'shipnode.fleet': 'web' }];
    for (const labels of variants) {
      const api = fakeApi([], { afterCreate: { labels } });
      const session = await hetzner(OPTIONS, { fetch: api.fetch, sleep: noSleep }).connect(context());
      const created = await session.create('shop-web-1');
      const before = api.requests.length;
      await expect(session.destroy(created)).rejects.toThrow('refusing to delete shop-web-1');
      await expect(session.markReady(created)).rejects.toThrow('refusing to change shop-web-1');
      expect(api.requests).toHaveLength(before);
    }
  });

  it('a server created by this session can be marked ready and destroyed', async () => {
    const api = fakeApi();
    const session = await hetzner(OPTIONS, { fetch: api.fetch, sleep: noSleep }).connect(context());
    const created = await session.create('shop-web-1');
    expect(created.pending).toBe(true);
    await session.markReady(created);
    expect(api.servers.get(Number(created.id))?.labels).toEqual(OURS);
    await session.destroy(created);
    expect(api.servers.size).toBe(0);
  });

  it('does not share what one session knows with another', async () => {
    const api = fakeApi([{ id: 1, name: 'shop-web-1', labels: OURS }]);
    const provider = hetzner(OPTIONS, { fetch: api.fetch, sleep: noSleep });
    const first = await provider.connect(context());
    const second = await provider.connect(context());
    const [listed] = await first.list();
    const target = listed ?? { id: '1', name: 'shop-web-1', host: undefined, privateAddress: undefined, created: undefined, pending: false };
    await expect(second.destroy(target)).rejects.toThrow('refusing to delete');
    expect(writes(api.requests)).toEqual([]);
  });
});
