import { Effect, Predicate } from 'effect';
import { PROJECT_LABEL } from '../../shared/ownership.js';
import {
  HetznerApiError,
  HetznerNotFound,
  HetznerTimeout,
  HetznerUnexpectedResponse,
} from './errors.js';
import { HetznerHttp, Sleep } from './services.js';

export const FLEET_LABEL = 'shipnode.fleet';

/**
 * Set from creation until the server is set up, deployed and in the balancer.
 * `shipnode scale` and `shipnode autoscale` finish pending servers first.
 */
export const PENDING_LABEL = 'shipnode.pending';

export interface HetznerServer {
  id: number;
  name: string;
  status: string;
  ipv4: string | undefined;
  privateIps: { network: number; ip: string }[];
  labels: Record<string, string>;
  /** When Hetzner created the server (ISO 8601); undefined when the API did not say. */
  created: string | undefined;
}

type ApiFailure = HetznerApiError | HetznerUnexpectedResponse;

// ---------------------------------------------------------------- names/labels

const LABEL_VALUE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/;

/** Hetzner label values: up to 63 characters, alphanumeric at both ends. */
export function isValidLabelValue(value: string): boolean {
  return LABEL_VALUE.test(value);
}

export function fleetLabels(project: string, fleet: string): Record<string, string> {
  return { [PROJECT_LABEL]: project, [FLEET_LABEL]: fleet };
}

/** True when the server was created but not yet made ready. */
export function isPending(server: HetznerServer): boolean {
  return server.labels[PENDING_LABEL] === 'true';
}

function sanitizeName(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9-]/g, '-');
}

/** `<project>-<fleet>-<n>`, as a valid hostname. */
export function serverName(project: string, fleet: string, index: number): string {
  return sanitizeName(`${project}-${fleet}-${index}`);
}

/** The inverse of `serverName`; undefined when the name is not one of the fleet's. */
export function serverIndex(name: string, project: string, fleet: string): number | undefined {
  const prefix = sanitizeName(`${project}-${fleet}-`);
  if (!name.startsWith(prefix)) {
    return undefined;
  }
  const rest = name.slice(prefix.length);
  return /^\d+$/.test(rest) ? Number(rest) : undefined;
}

// --------------------------------------------------------------------- parsing

function parseLabels(value: unknown): Record<string, string> {
  const labels: Record<string, string> = {};
  if (Predicate.isObject(value)) {
    for (const [key, label] of Object.entries(value)) {
      if (typeof label === 'string') {
        labels[key] = label;
      }
    }
  }
  return labels;
}

function parseIpv4(value: unknown): string | undefined {
  if (!Predicate.isObject(value)) {
    return undefined;
  }
  const ipv4 = value.ipv4;
  if (!Predicate.isObject(ipv4)) {
    return undefined;
  }
  return typeof ipv4.ip === 'string' && ipv4.ip !== '' ? ipv4.ip : undefined;
}

function parsePrivateIps(value: unknown): { network: number; ip: string }[] {
  const result: { network: number; ip: string }[] = [];
  if (!Array.isArray(value)) {
    return result;
  }
  for (const entry of value) {
    if (Predicate.isObject(entry) && typeof entry.network === 'number' && typeof entry.ip === 'string') {
      result.push({ network: entry.network, ip: entry.ip });
    }
  }
  return result;
}

/** A server object from the API; undefined when it has no id or name. */
export function parseServer(value: unknown): HetznerServer | undefined {
  if (!Predicate.isObject(value)) {
    return undefined;
  }
  if (typeof value.id !== 'number' || typeof value.name !== 'string') {
    return undefined;
  }
  return {
    id: value.id,
    name: value.name,
    status: typeof value.status === 'string' ? value.status : 'unknown',
    ipv4: parseIpv4(value.public_net),
    privateIps: parsePrivateIps(value.private_net),
    labels: parseLabels(value.labels),
    created: typeof value.created === 'string' ? value.created : undefined,
  };
}

function unexpected(operation: string, detail: string): HetznerUnexpectedResponse {
  return new HetznerUnexpectedResponse({ operation, detail });
}

function serverFrom(operation: string, json: unknown): Effect.Effect<HetznerServer, HetznerUnexpectedResponse> {
  const server = Predicate.isObject(json) ? parseServer(json.server) : undefined;
  return server === undefined
    ? Effect.fail(unexpected(operation, 'no valid "server" in the answer'))
    : Effect.succeed(server);
}

// ------------------------------------------------------------------ operations

/** The id of an existing network, by exact name. */
export function findNetworkId(
  name: string,
): Effect.Effect<number, ApiFailure | HetznerNotFound, HetznerHttp> {
  return Effect.gen(function* () {
    const http = yield* HetznerHttp;
    const operation = 'GET /networks';
    const { json } = yield* http.request({ method: 'GET', path: `/networks?name=${encodeURIComponent(name)}` });
    const networks = Predicate.isObject(json) ? json.networks : undefined;
    if (!Array.isArray(networks)) {
      return yield* Effect.fail(unexpected(operation, 'no "networks" list in the answer'));
    }
    for (const network of networks) {
      if (Predicate.isObject(network) && typeof network.id === 'number') {
        return network.id;
      }
    }
    return yield* Effect.fail(new HetznerNotFound({ what: `network "${name}"` }));
  });
}

function labelSelector(labels: Record<string, string>): string {
  return Object.keys(labels)
    .sort()
    .map((key) => `${key}=${labels[key] ?? ''}`)
    .join(',');
}

function nextPage(json: unknown): number | undefined {
  if (!Predicate.isObject(json) || !Predicate.isObject(json.meta)) {
    return undefined;
  }
  const pagination = json.meta.pagination;
  if (!Predicate.isObject(pagination)) {
    return undefined;
  }
  return typeof pagination.next_page === 'number' ? pagination.next_page : undefined;
}

/** Every server carrying all of `labels`, sorted by name. */
export function listServers(
  labels: Record<string, string>,
): Effect.Effect<HetznerServer[], ApiFailure, HetznerHttp> {
  return Effect.gen(function* () {
    const http = yield* HetznerHttp;
    const selector = encodeURIComponent(labelSelector(labels));
    const servers: HetznerServer[] = [];
    let page: number | undefined = 1;
    while (page !== undefined) {
      const { json } = yield* http.request({
        method: 'GET',
        path: `/servers?label_selector=${selector}&page=${page}&per_page=50`,
      });
      const list = Predicate.isObject(json) ? json.servers : undefined;
      if (!Array.isArray(list)) {
        return yield* Effect.fail(unexpected('GET /servers', 'no "servers" list in the answer'));
      }
      for (const entry of list) {
        const server = parseServer(entry);
        if (server === undefined) {
          return yield* Effect.fail(unexpected('GET /servers', 'a server without id or name'));
        }
        servers.push(server);
      }
      page = nextPage(json);
    }
    return servers.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  });
}

export interface CreateServerInput {
  name: string;
  type: string;
  image: string;
  location: string;
  sshKeys: string[];
  labels: Record<string, string>;
  networkId?: number;
}

export function createServer(
  input: CreateServerInput,
): Effect.Effect<{ server: HetznerServer; actionId: number }, ApiFailure, HetznerHttp> {
  return Effect.gen(function* () {
    const http = yield* HetznerHttp;
    const operation = 'POST /servers';
    const { json } = yield* http.request({
      method: 'POST',
      path: '/servers',
      body: {
        name: input.name,
        server_type: input.type,
        image: input.image,
        location: input.location,
        ssh_keys: input.sshKeys,
        labels: input.labels,
        ...(input.networkId === undefined ? {} : { networks: [input.networkId] }),
        start_after_create: true,
      },
    });
    const server = yield* serverFrom(operation, json);
    const action = Predicate.isObject(json) ? json.action : undefined;
    if (!Predicate.isObject(action) || typeof action.id !== 'number') {
      return yield* Effect.fail(unexpected(operation, 'no valid "action" in the answer'));
    }
    return { server, actionId: action.id };
  });
}

export function getServer(id: number): Effect.Effect<HetznerServer, ApiFailure, HetznerHttp> {
  return Effect.gen(function* () {
    const http = yield* HetznerHttp;
    const { json } = yield* http.request({ method: 'GET', path: `/servers/${id}` });
    return yield* serverFrom('GET /servers/{id}', json);
  });
}

/**
 * Replace the whole label set of a server. Hetzner replaces, it does not merge:
 * pass every label the server should keep.
 */
export function updateLabels(
  id: number,
  labels: Record<string, string>,
): Effect.Effect<HetznerServer, ApiFailure, HetznerHttp> {
  return Effect.gen(function* () {
    const http = yield* HetznerHttp;
    const { json } = yield* http.request({ method: 'PUT', path: `/servers/${id}`, body: { labels } });
    return yield* serverFrom('PUT /servers/{id}', json);
  });
}

/** Delete a server. A server that is already gone counts as deleted. */
export function deleteServer(id: number): Effect.Effect<void, ApiFailure, HetznerHttp> {
  return Effect.gen(function* () {
    const http = yield* HetznerHttp;
    yield* http.request({ method: 'DELETE', path: `/servers/${id}` });
  }).pipe(
    Effect.catchIf(
      (error): error is HetznerApiError => error._tag === 'HetznerApiError' && error.status === 404,
      () => Effect.void,
    ),
  );
}

export interface WaitOptions {
  timeoutSeconds?: number;
  intervalMs?: number;
  /** Also wait for a private address on this network. */
  needPrivateIpOn?: number;
}

/** Poll until the server runs, has a public address, and (if asked) a private one. */
export function waitForServer(
  id: number,
  options: WaitOptions = {},
): Effect.Effect<HetznerServer, ApiFailure | HetznerTimeout, HetznerHttp | Sleep> {
  const timeoutSeconds = options.timeoutSeconds ?? 180;
  const intervalMs = options.intervalMs ?? 3000;
  const needNetwork = options.needPrivateIpOn;
  return Effect.gen(function* () {
    const clock = yield* Sleep;
    let waitedMs = 0;
    while (true) {
      const server = yield* getServer(id);
      const hasPrivate =
        needNetwork === undefined || server.privateIps.some((entry) => entry.network === needNetwork);
      if (server.status === 'running' && server.ipv4 !== undefined && hasPrivate) {
        return server;
      }
      if (waitedMs + intervalMs > timeoutSeconds * 1000) {
        return yield* Effect.fail(new HetznerTimeout({ operation: `waiting for server ${id}`, seconds: timeoutSeconds }));
      }
      yield* clock.sleep(intervalMs);
      waitedMs += intervalMs;
    }
  });
}
