import { Effect, Predicate } from 'effect';
import { Sleep } from '../provider/sleep.js';
import {
  DigitalOceanApiError,
  DigitalOceanNotFound,
  DigitalOceanTimeout,
  DigitalOceanUnexpectedResponse,
} from './errors.js';
import { DigitalOceanHttp } from './services.js';

/**
 * Set from creation until the server is set up, deployed and in the balancer.
 * `shipnode scale` and `shipnode autoscale` finish pending servers first.
 */
export const PENDING_TAG = 'shipnode:pending';

/** Autoscale passes in a row the server was dead, as `shipnode:silent:<n>`. Absent when 0. */
export const SILENT_TAG_PREFIX = 'shipnode:silent:';

export interface DigitalOceanDroplet {
  id: number;
  name: string;
  status: string;
  ipv4: string | undefined;
  privateIpv4: string | undefined;
  vpcUuid: string | undefined;
  tags: string[];
  /** When DigitalOcean created the droplet (ISO 8601); undefined when the API did not say. */
  created: string | undefined;
}

type ApiFailure = DigitalOceanApiError | DigitalOceanUnexpectedResponse;

// ------------------------------------------------------------------ names/tags

const NAME_IN_TAG = /^[a-z0-9_-]{1,63}$/;

/** Tags are case-insensitive at DigitalOcean, so only lowercase names are unambiguous. */
export function isValidTagName(value: string): boolean {
  return NAME_IN_TAG.test(value);
}

/** Its own prefix, so no project or fleet name can spell the pending or silent tag. */
export function fleetTag(project: string, fleet: string): string {
  return `shipnode:fleet:${project}:${fleet}`;
}

export function isSilentTag(tag: string): boolean {
  return tag.startsWith(SILENT_TAG_PREFIX);
}

/** The highest dead-pass count among the tags; 0 without one. */
export function silentCount(tags: string[]): number {
  let highest = 0;
  for (const tag of tags) {
    const count = isSilentTag(tag) ? Number(tag.slice(SILENT_TAG_PREFIX.length)) : 0;
    if (Number.isInteger(count) && count > highest) {
      highest = count;
    }
  }
  return highest;
}

// --------------------------------------------------------------------- parsing

function parseAddress(networks: unknown, type: 'public' | 'private'): string | undefined {
  if (!Predicate.isObject(networks) || !Array.isArray(networks.v4)) {
    return undefined;
  }
  for (const entry of networks.v4) {
    if (Predicate.isObject(entry) && entry.type === type && typeof entry.ip_address === 'string' && entry.ip_address !== '') {
      return entry.ip_address;
    }
  }
  return undefined;
}

/** A droplet object from the API; undefined when it has no id or name. */
export function parseDroplet(value: unknown): DigitalOceanDroplet | undefined {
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
    ipv4: parseAddress(value.networks, 'public'),
    privateIpv4: parseAddress(value.networks, 'private'),
    vpcUuid: typeof value.vpc_uuid === 'string' ? value.vpc_uuid : undefined,
    tags: Array.isArray(value.tags) ? value.tags.filter((tag): tag is string => typeof tag === 'string') : [],
    created: typeof value.created_at === 'string' ? value.created_at : undefined,
  };
}

function unexpected(operation: string, detail: string): DigitalOceanUnexpectedResponse {
  return new DigitalOceanUnexpectedResponse({ operation, detail });
}

function dropletFrom(
  operation: string,
  json: unknown,
): Effect.Effect<DigitalOceanDroplet, DigitalOceanUnexpectedResponse> {
  const droplet = Predicate.isObject(json) ? parseDroplet(json.droplet) : undefined;
  return droplet === undefined
    ? Effect.fail(unexpected(operation, 'no valid "droplet" in the answer'))
    : Effect.succeed(droplet);
}

function hasNextPage(json: unknown): boolean {
  if (!Predicate.isObject(json) || !Predicate.isObject(json.links)) {
    return false;
  }
  const pages = json.links.pages;
  return Predicate.isObject(pages) && typeof pages.next === 'string';
}

// ------------------------------------------------------------------ operations

/** Every entry of a paginated list. `path` may already carry a query string. */
function listAll(path: string, key: string): Effect.Effect<unknown[], ApiFailure, DigitalOceanHttp> {
  return Effect.gen(function* () {
    const http = yield* DigitalOceanHttp;
    const separator = path.includes('?') ? '&' : '?';
    const entries: unknown[] = [];
    let page = 1;
    while (true) {
      const { json } = yield* http.request({ method: 'GET', path: `${path}${separator}page=${page}&per_page=200` });
      const list = Predicate.isObject(json) ? json[key] : undefined;
      if (!Array.isArray(list)) {
        return yield* Effect.fail(unexpected(`GET ${path.split('?')[0] ?? path}`, `no "${key}" list in the answer`));
      }
      entries.push(...list);
      if (!hasNextPage(json)) {
        return entries;
      }
      page += 1;
    }
  });
}

/** The ids of the SSH keys with these names. A name shared by several keys gives all of them. */
export function findSshKeyIds(
  names: string[],
): Effect.Effect<number[], ApiFailure | DigitalOceanNotFound, DigitalOceanHttp> {
  return Effect.gen(function* () {
    const keys = yield* listAll('/account/keys', 'ssh_keys');
    const ids = new Set<number>();
    for (const name of names) {
      let found = false;
      for (const key of keys) {
        if (Predicate.isObject(key) && key.name === name && typeof key.id === 'number') {
          ids.add(key.id);
          found = true;
        }
      }
      if (!found) {
        return yield* Effect.fail(new DigitalOceanNotFound({ what: `SSH key "${name}"` }));
      }
    }
    return [...ids];
  });
}

/** Every droplet carrying `tag`, sorted by name. */
export function listDroplets(tag: string): Effect.Effect<DigitalOceanDroplet[], ApiFailure, DigitalOceanHttp> {
  return Effect.gen(function* () {
    const entries = yield* listAll(`/droplets?tag_name=${encodeURIComponent(tag)}`, 'droplets');
    const droplets: DigitalOceanDroplet[] = [];
    for (const entry of entries) {
      const droplet = parseDroplet(entry);
      if (droplet === undefined) {
        return yield* Effect.fail(unexpected('GET /droplets', 'a droplet without id or name'));
      }
      droplets.push(droplet);
    }
    return droplets.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  });
}

export interface CreateDropletInput {
  name: string;
  region: string;
  size: string;
  image: string;
  sshKeys: number[];
  tags: string[];
  vpc?: string;
}

export function createDroplet(
  input: CreateDropletInput,
): Effect.Effect<DigitalOceanDroplet, ApiFailure, DigitalOceanHttp> {
  return Effect.gen(function* () {
    const http = yield* DigitalOceanHttp;
    const { json } = yield* http.request({
      method: 'POST',
      path: '/droplets',
      body: {
        name: input.name,
        region: input.region,
        size: input.size,
        image: input.image,
        ssh_keys: input.sshKeys,
        tags: input.tags,
        ...(input.vpc === undefined ? {} : { vpc_uuid: input.vpc }),
      },
    });
    return yield* dropletFrom('POST /droplets', json);
  });
}

export function getDroplet(id: number): Effect.Effect<DigitalOceanDroplet, ApiFailure, DigitalOceanHttp> {
  return Effect.gen(function* () {
    const http = yield* DigitalOceanHttp;
    const { json } = yield* http.request({ method: 'GET', path: `/droplets/${id}` });
    return yield* dropletFrom('GET /droplets/{id}', json);
  });
}

function tagResources(id: number): { resources: { resource_id: string; resource_type: string }[] } {
  return { resources: [{ resource_id: String(id), resource_type: 'droplet' }] };
}

/** Put a tag on a droplet, creating the tag first. */
export function addTag(id: number, tag: string): Effect.Effect<void, ApiFailure, DigitalOceanHttp> {
  return Effect.gen(function* () {
    const http = yield* DigitalOceanHttp;
    // 400, 409 and 422 mean the tag already exists.
    yield* http.request({ method: 'POST', path: '/tags', body: { name: tag } }).pipe(
      Effect.catchIf(
        (error): error is DigitalOceanApiError =>
          error._tag === 'DigitalOceanApiError' && [400, 409, 422].includes(error.status),
        () => Effect.void,
      ),
    );
    yield* http.request({
      method: 'POST',
      path: `/tags/${encodeURIComponent(tag)}/resources`,
      body: tagResources(id),
    });
  });
}

/** Take a tag off a droplet. A 404 counts as done. */
export function removeTag(id: number, tag: string): Effect.Effect<void, ApiFailure, DigitalOceanHttp> {
  return Effect.gen(function* () {
    const http = yield* DigitalOceanHttp;
    yield* http.request({
      method: 'DELETE',
      path: `/tags/${encodeURIComponent(tag)}/resources`,
      body: tagResources(id),
    });
  }).pipe(
    Effect.catchIf(
      (error): error is DigitalOceanApiError => error._tag === 'DigitalOceanApiError' && error.status === 404,
      () => Effect.void,
    ),
  );
}

/** Delete a droplet. A droplet that is already gone counts as deleted. */
export function deleteDroplet(id: number): Effect.Effect<void, ApiFailure, DigitalOceanHttp> {
  return Effect.gen(function* () {
    const http = yield* DigitalOceanHttp;
    yield* http.request({ method: 'DELETE', path: `/droplets/${id}` });
  }).pipe(
    Effect.catchIf(
      (error): error is DigitalOceanApiError => error._tag === 'DigitalOceanApiError' && error.status === 404,
      () => Effect.void,
    ),
  );
}

export interface WaitOptions {
  timeoutSeconds?: number;
  intervalMs?: number;
  /** Also wait for a private address in this VPC. */
  needPrivateIpIn?: string;
}

/** Poll until the droplet is active, has a public address, and (if asked) a private one. */
export function waitForDroplet(
  id: number,
  options: WaitOptions = {},
): Effect.Effect<DigitalOceanDroplet, ApiFailure | DigitalOceanTimeout, DigitalOceanHttp | Sleep> {
  const timeoutSeconds = options.timeoutSeconds ?? 300;
  const intervalMs = options.intervalMs ?? 3000;
  const vpc = options.needPrivateIpIn;
  return Effect.gen(function* () {
    const clock = yield* Sleep;
    let waitedMs = 0;
    while (true) {
      const droplet = yield* getDroplet(id);
      const hasPrivate = vpc === undefined || (droplet.vpcUuid === vpc && droplet.privateIpv4 !== undefined);
      if (droplet.status === 'active' && droplet.ipv4 !== undefined && hasPrivate) {
        return droplet;
      }
      if (waitedMs + intervalMs > timeoutSeconds * 1000) {
        return yield* Effect.fail(new DigitalOceanTimeout({ operation: `waiting for droplet ${id}`, seconds: timeoutSeconds }));
      }
      yield* clock.sleep(intervalMs);
      waitedMs += intervalMs;
    }
  });
}
