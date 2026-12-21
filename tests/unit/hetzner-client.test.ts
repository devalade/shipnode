import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  createServer,
  deleteServer,
  findNetworkId,
  fleetLabels,
  getServer,
  isPending,
  isValidLabelValue,
  listServers,
  parseServer,
  PENDING_LABEL,
  serverIndex,
  serverName,
  updateLabels,
  waitForServer,
} from '../../src/domain/hetzner/client.js';
import { runHetzner } from '../../src/domain/hetzner/run.js';
import { endpointFromEnv, tokenFromEnv } from '../../src/domain/hetzner/services.js';

const TOKEN = 'tok-secret-123';

interface Recorded {
  url: string;
  method: string;
  authorization: string | null;
  body: unknown;
}

interface Canned {
  status?: number;
  body: unknown;
}

function fakeFetch(answers: Canned[]): { fetch: typeof fetch; requests: Recorded[] } {
  const requests: Recorded[] = [];
  let next = 0;
  const impl = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    requests.push({
      url: String(input),
      method: init?.method ?? 'GET',
      authorization: headers.get('authorization'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const answer = answers[Math.min(next, answers.length - 1)];
    next += 1;
    if (answer === undefined) {
      return Promise.reject(new Error('no canned answer'));
    }
    const text = typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body);
    return Promise.resolve(new Response(text, { status: answer.status ?? 200 }));
  };
  return { fetch: impl, requests };
}

function server(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1,
    name: 'shop-web-1',
    status: 'running',
    public_net: { ipv4: { ip: '203.0.113.1' } },
    private_net: [],
    labels: { 'shipnode.project': 'shop' },
    ...overrides,
  };
}

function noSleep(): { sleep: (ms: number) => Promise<void>; slept: number[] } {
  const slept: number[] = [];
  return {
    slept,
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve();
    },
  };
}

describe('hetzner client', () => {
  it('sends the bearer token and calls the documented URLs', async () => {
    const { fetch, requests } = fakeFetch([
      { body: { networks: [{ id: 42, name: 'internal' }] } },
      { body: { server: server() } },
      { body: { action: { id: 7 } } },
    ]);
    const deps = { token: TOKEN, fetch };
    expect(await runHetzner(findNetworkId('internal'), deps)).toBe(42);
    expect((await runHetzner(getServer(1), deps)).name).toBe('shop-web-1');
    await runHetzner(deleteServer(1), deps);
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      'GET https://api.hetzner.cloud/v1/networks?name=internal',
      'GET https://api.hetzner.cloud/v1/servers/1',
      'DELETE https://api.hetzner.cloud/v1/servers/1',
    ]);
    expect(requests.every((r) => r.authorization === `Bearer ${TOKEN}`)).toBe(true);
  });

  it('tolerates a trailing slash on the endpoint', async () => {
    const { fetch, requests } = fakeFetch([{ body: { server: server() } }]);
    await runHetzner(getServer(1), { token: TOKEN, fetch, endpoint: 'http://localhost:9/v1/' });
    expect(requests[0]?.url).toBe('http://localhost:9/v1/servers/1');
  });

  it('reports a missing network', async () => {
    const { fetch } = fakeFetch([{ body: { networks: [] } }]);
    await expect(runHetzner(findNetworkId('nope'), { token: TOKEN, fetch })).rejects.toThrow(
      'network "nope" was not found',
    );
  });

  it('creates a server with exactly the documented body', async () => {
    const { fetch, requests } = fakeFetch([
      { status: 201, body: { server: server({ id: 9, status: 'initializing' }), action: { id: 5 } } },
    ]);
    const input = {
      name: 'shop-web-2',
      type: 'cpx22',
      image: 'ubuntu-24.04',
      location: 'nbg1',
      sshKeys: ['laptop'],
      labels: fleetLabels('shop', 'web'),
    };
    const created = await runHetzner(createServer(input), { token: TOKEN, fetch });
    expect(created.actionId).toBe(5);
    expect(created.server.id).toBe(9);
    expect(requests[0]?.method).toBe('POST');
    expect(requests[0]?.body).toEqual({
      name: 'shop-web-2',
      server_type: 'cpx22',
      image: 'ubuntu-24.04',
      location: 'nbg1',
      ssh_keys: ['laptop'],
      labels: { 'shipnode.project': 'shop', 'shipnode.fleet': 'web' },
      start_after_create: true,
    });
  });

  it('adds networks only when a network id is given', async () => {
    const { fetch, requests } = fakeFetch([
      { status: 201, body: { server: server(), action: { id: 5 } } },
    ]);
    await runHetzner(
      createServer({
        name: 'a', type: 't', image: 'i', location: 'l', sshKeys: [], labels: {}, networkId: 42,
      }),
      { token: TOKEN, fetch },
    );
    expect(requests[0]?.body).toMatchObject({ networks: [42] });
  });

  it('lists every page and URL-encodes the label selector', async () => {
    const { fetch, requests } = fakeFetch([
      {
        body: {
          servers: [server({ id: 2, name: 'shop-web-2' })],
          meta: { pagination: { next_page: 2 } },
        },
      },
      {
        body: {
          servers: [server({ id: 1, name: 'shop-web-1' })],
          meta: { pagination: { next_page: null } },
        },
      },
    ]);
    const list = await runHetzner(listServers(fleetLabels('shop', 'web')), { token: TOKEN, fetch });
    expect(list.map((s) => s.name)).toEqual(['shop-web-1', 'shop-web-2']);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.url).toBe(
      'https://api.hetzner.cloud/v1/servers?label_selector='
        + 'shipnode.fleet%3Dweb%2Cshipnode.project%3Dshop&page=1&per_page=50',
    );
    expect(requests[1]?.url).toContain('&page=2&per_page=50');
  });

  it('replaces the labels with PUT /servers/{id} and parses the server', async () => {
    const labels = { 'shipnode.project': 'shop', 'shipnode.fleet': 'web' };
    const { fetch, requests } = fakeFetch([{ body: { server: server({ id: 9, labels }) } }]);
    const updated = await runHetzner(updateLabels(9, labels), { token: TOKEN, fetch });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe('PUT');
    expect(requests[0]?.url).toBe('https://api.hetzner.cloud/v1/servers/9');
    expect(requests[0]?.body).toEqual({ labels });
    expect(requests[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(updated.id).toBe(9);
    expect(updated.labels).toEqual(labels);
  });

  it('does not leak the token when updating labels fails', async () => {
    const { fetch } = fakeFetch([
      { status: 403, body: { error: { code: 'forbidden', message: `no ${TOKEN}` } } },
    ]);
    const failure = await runHetzner(updateLabels(1, {}), { token: TOKEN, fetch }).catch((error: unknown) => error);
    const message = failure instanceof Error ? failure.message : '';
    expect(message).toContain('403 forbidden');
    expect(message).not.toContain(TOKEN);
  });

  it('rejects an answer to updateLabels without a server', async () => {
    const { fetch } = fakeFetch([{ body: {} }]);
    await expect(runHetzner(updateLabels(1, {}), { token: TOKEN, fetch })).rejects.toThrow('no valid "server"');
  });

  it('treats a 404 on delete as success', async () => {
    const { fetch } = fakeFetch([
      { status: 404, body: { error: { code: 'not_found', message: 'server not found' } } },
    ]);
    await expect(runHetzner(deleteServer(3), { token: TOKEN, fetch })).resolves.toBeUndefined();
  });

  it('turns a 401 into a hint without leaking the token', async () => {
    const { fetch } = fakeFetch([
      { status: 401, body: { error: { code: 'unauthorized', message: `bad token ${TOKEN}` } } },
    ]);
    const failure = await runHetzner(getServer(1), { token: TOKEN, fetch }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const message = failure instanceof Error ? failure.message : '';
    expect(message).toContain('check HCLOUD_TOKEN');
    expect(message).toContain('401 unauthorized');
    expect(message).not.toContain(TOKEN);
  });

  it('surfaces the rate limit code', async () => {
    const { fetch } = fakeFetch([
      { status: 429, body: { error: { code: 'rate_limit_exceeded', message: 'slow down' } } },
    ]);
    await expect(runHetzner(getServer(1), { token: TOKEN, fetch })).rejects.toThrow(
      'rate_limit_exceeded',
    );
  });

  it('falls back to http_<status> when the error body is not Hetzner shaped', async () => {
    const { fetch } = fakeFetch([{ status: 502, body: 'Bad gateway' }]);
    await expect(runHetzner(getServer(1), { token: TOKEN, fetch })).rejects.toThrow('502 http_502');
  });

  it('rejects a success body that is not JSON', async () => {
    const { fetch } = fakeFetch([{ body: 'not json' }]);
    await expect(runHetzner(getServer(1), { token: TOKEN, fetch })).rejects.toThrow('not JSON');
  });

  it('waits through initializing until running', async () => {
    const { fetch, requests } = fakeFetch([
      { body: { server: server({ status: 'initializing', public_net: { ipv4: null } }) } },
      { body: { server: server({ status: 'running' }) } },
    ]);
    const { sleep, slept } = noSleep();
    const ready = await runHetzner(waitForServer(1), { token: TOKEN, fetch, sleep });
    expect(ready.status).toBe('running');
    expect(requests).toHaveLength(2);
    expect(slept).toEqual([3000]);
  });

  it('waits for the private IP when asked', async () => {
    const { fetch, requests } = fakeFetch([
      { body: { server: server({ private_net: [] }) } },
      { body: { server: server({ private_net: [{ network: 42, ip: '10.0.0.2' }] }) } },
    ]);
    const { sleep } = noSleep();
    const ready = await runHetzner(waitForServer(1, { needPrivateIpOn: 42 }), { token: TOKEN, fetch, sleep });
    expect(ready.privateIps).toEqual([{ network: 42, ip: '10.0.0.2' }]);
    expect(requests).toHaveLength(2);
  });

  it('times out when the server never runs', async () => {
    const { fetch } = fakeFetch([{ body: { server: server({ status: 'starting' }) } }]);
    const { sleep, slept } = noSleep();
    await expect(
      runHetzner(waitForServer(1, { timeoutSeconds: 9, intervalMs: 3000 }), { token: TOKEN, fetch, sleep }),
    ).rejects.toThrow('did not finish within 9 seconds');
    expect(slept).toEqual([3000, 3000, 3000]);
  });

  it('exposes typed failures to Effect callers', async () => {
    const { fetch } = fakeFetch([{ body: { networks: [] } }]);
    const { sleep } = noSleep();
    const program = findNetworkId('x').pipe(Effect.flip);
    const error = await runHetzner(program.pipe(Effect.map((e) => e._tag)), { token: TOKEN, fetch, sleep });
    expect(error).toBe('HetznerNotFound');
  });
});

describe('parseServer', () => {
  it('parses a full server', () => {
    expect(parseServer(server({ private_net: [{ network: 1, ip: '10.0.0.3' }] }))).toEqual({
      id: 1,
      name: 'shop-web-1',
      status: 'running',
      ipv4: '203.0.113.1',
      privateIps: [{ network: 1, ip: '10.0.0.3' }],
      labels: { 'shipnode.project': 'shop' },
    });
  });

  it('reads the creation time when it is a string', () => {
    expect(parseServer(server({ created: '2026-06-01T11:57:00+00:00' }))?.created).toBe('2026-06-01T11:57:00+00:00');
    expect(parseServer(server())?.created).toBeUndefined();
    expect(parseServer(server({ created: 1717243020 }))?.created).toBeUndefined();
  });

  it('rejects a server without an id', () => {
    expect(parseServer({ name: 'x' })).toBeUndefined();
    expect(parseServer(null)).toBeUndefined();
    expect(parseServer('server')).toBeUndefined();
  });

  it('leaves ipv4 undefined when there is none', () => {
    expect(parseServer(server({ public_net: { ipv4: null } }))?.ipv4).toBeUndefined();
    expect(parseServer(server({ public_net: undefined }))?.ipv4).toBeUndefined();
  });
});

describe('names and labels', () => {
  it('round-trips server names', () => {
    expect(serverName('shop', 'web', 3)).toBe('shop-web-3');
    expect(serverIndex('shop-web-3', 'shop', 'web')).toBe(3);
  });

  it('sanitises to a hostname', () => {
    const name = serverName('My_Shop.io', 'Web Tier', 2);
    expect(name).toBe('my-shop-io-web-tier-2');
    expect(serverIndex(name, 'My_Shop.io', 'Web Tier')).toBe(2);
  });

  it('returns undefined for names that are not the fleet\'s', () => {
    expect(serverIndex('shop-db-1', 'shop', 'web')).toBeUndefined();
    expect(serverIndex('shop-web-x', 'shop', 'web')).toBeUndefined();
    expect(serverIndex('shop-web-', 'shop', 'web')).toBeUndefined();
  });

  it('knows a pending server only by shipnode.pending=true', () => {
    const base = { id: 1, name: 'a', status: 'running', ipv4: undefined, privateIps: [], created: undefined };
    expect(PENDING_LABEL).toBe('shipnode.pending');
    expect(isPending({ ...base, labels: { [PENDING_LABEL]: 'true' } })).toBe(true);
    expect(isPending({ ...base, labels: { [PENDING_LABEL]: 'false' } })).toBe(false);
    expect(isPending({ ...base, labels: { [PENDING_LABEL]: '' } })).toBe(false);
    expect(isPending({ ...base, labels: {} })).toBe(false);
  });

  it('builds the ownership labels', () => {
    expect(fleetLabels('shop', 'web')).toEqual({
      'shipnode.project': 'shop',
      'shipnode.fleet': 'web',
    });
  });

  it('validates label values', () => {
    expect(isValidLabelValue('shop')).toBe(true);
    expect(isValidLabelValue('a')).toBe(true);
    expect(isValidLabelValue('my_shop.v-2')).toBe(true);
    expect(isValidLabelValue('a'.repeat(63))).toBe(true);
    expect(isValidLabelValue('a'.repeat(64))).toBe(false);
    expect(isValidLabelValue('')).toBe(false);
    expect(isValidLabelValue('-shop')).toBe(false);
    expect(isValidLabelValue('shop_')).toBe(false);
    expect(isValidLabelValue('my shop')).toBe(false);
  });
});

describe('environment', () => {
  it('reads and trims HCLOUD_TOKEN', async () => {
    expect(await Effect.runPromise(tokenFromEnv({ HCLOUD_TOKEN: '  abc \n' }))).toBe('abc');
  });

  it('fails when the token is missing or blank', async () => {
    for (const env of [{}, { HCLOUD_TOKEN: '' }, { HCLOUD_TOKEN: '   ' }]) {
      const error = await Effect.runPromise(Effect.flip(tokenFromEnv(env)));
      expect(error._tag).toBe('HetznerTokenMissing');
    }
  });

  it('reads HCLOUD_ENDPOINT', () => {
    expect(endpointFromEnv({ HCLOUD_ENDPOINT: ' http://x/v1 ' })).toBe('http://x/v1');
    expect(endpointFromEnv({})).toBeUndefined();
  });
});
