import { Effect } from 'effect';
import { CompositionInvalid, type CompositionIssue } from './errors.js';
import { isResource, type Resource } from './resources.js';

export type ResourceInput = Resource | ReadonlyArray<ResourceInput>;

export type EdgeKind = 'on' | 'connect' | 'member' | 'balancer';

export interface Edge {
  readonly from: string;
  readonly to: string;
  readonly kind: EdgeKind;
}

export interface CompositionGraph {
  readonly resources: ReadonlyArray<Resource>;
  readonly edges: ReadonlyArray<Edge>;
  readonly byId: (id: string) => Resource | undefined;
}

const CONNECT_HINT = 'connect() takes apps and databases; use .on() for servers';

function compareStrings(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function compareEdges(a: Edge, b: Edge): number {
  const from = compareStrings(a.from, b.from);
  if (from !== 0) {
    return from;
  }
  const to = compareStrings(a.to, b.to);
  if (to !== 0) {
    return to;
  }
  return compareStrings(a.kind, b.kind);
}

function alreadyCompared(a: object, b: object, seen: Map<object, Set<object>>): boolean {
  const matches = seen.get(a);
  if (matches?.has(b) === true) {
    return true;
  }
  if (matches === undefined) {
    seen.set(a, new Set([b]));
  } else {
    matches.add(b);
  }
  return false;
}

function firstDifference(
  a: unknown,
  b: unknown,
  path: string,
  seen: Map<object, Set<object>>,
): string | undefined {
  if (Object.is(a, b)) {
    return undefined;
  }
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) {
    return path.length > 0 ? path : 'value';
  }
  if (isResource(a) || isResource(b)) {
    if (!isResource(a) || !isResource(b)) {
      return path.length > 0 ? path : 'resource';
    }
    if (a.id !== b.id) {
      return path.length > 0 ? path : 'id';
    }
    if (alreadyCompared(a, b, seen)) {
      return undefined;
    }
    return firstDifference(a.definition, b.definition, path, seen);
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return path.length > 0 ? path : 'value';
    }
    if (alreadyCompared(a, b, seen)) {
      return undefined;
    }
    for (let index = 0; index < a.length; index += 1) {
      const difference = firstDifference(a[index], b[index], `${path}[${index}]`, seen);
      if (difference !== undefined) {
        return difference;
      }
    }
    return undefined;
  }
  if (alreadyCompared(a, b, seen)) {
    return undefined;
  }
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(compareStrings);
  for (const key of keys) {
    const keyPath = path.length > 0 ? `${path}.${key}` : key;
    const hasA = Object.prototype.hasOwnProperty.call(a, key);
    const hasB = Object.prototype.hasOwnProperty.call(b, key);
    if (!hasA || !hasB) {
      return keyPath;
    }
    const aValue: unknown = Reflect.get(a, key);
    const bValue: unknown = Reflect.get(b, key);
    const difference = firstDifference(aValue, bValue, keyPath, seen);
    if (difference !== undefined) {
      return difference;
    }
  }
  return undefined;
}

export function definitionsEqual(a: unknown, b: unknown): boolean {
  return firstDifference(a, b, '', new Map()) === undefined;
}

function isResourceInputArray(value: ResourceInput): value is ReadonlyArray<ResourceInput> {
  return Array.isArray(value);
}

function referencesOf(resource: Resource): ReadonlyArray<unknown> {
  switch (resource.kind) {
    case 'server':
      return [];
    case 'fleet': {
      const references: unknown[] = [...resource.definition.servers];
      const balancer = resource.definition.balancer;
      if (balancer !== undefined && balancer !== true) {
        references.push(balancer);
      }
      return references;
    }
    case 'app': {
      const references: unknown[] = [];
      if (resource.definition.on !== undefined) {
        references.push(resource.definition.on);
      }
      references.push(...resource.definition.connect);
      return references;
    }
    case 'accessory':
      return [
        ...(resource.definition.on === undefined ? [] : [resource.definition.on]),
        ...(resource.definition.service === 'postgres' && resource.definition.replica !== undefined
          ? [resource.definition.replica]
          : []),
      ];
  }
}

function referencedId(value: unknown): string {
  if (isResource(value)) {
    return value.id;
  }
  if (typeof value === 'object' && value !== null && 'id' in value) {
    const id: unknown = Reflect.get(value, 'id');
    if (typeof id === 'string') {
      return id;
    }
  }
  return String(value);
}

function validateResource(
  resource: Resource,
  addEdge: (from: string, to: string, kind: EdgeKind) => void,
  issues: CompositionIssue[],
): void {
  switch (resource.kind) {
    case 'server':
      return;
    case 'fleet': {
      const members: ReadonlyArray<unknown> = resource.definition.servers;
      for (const member of members) {
        if (!isResource(member) || member.kind !== 'server') {
          issues.push({
            resource: resource.id,
            message: `cannot add ${referencedId(member)} to a fleet`,
            hint: 'fleet.add() takes servers',
          });
          continue;
        }
        addEdge(resource.id, member.id, 'member');
      }
      const balancer: unknown = resource.definition.balancer;
      if (balancer !== undefined && balancer !== true) {
        if (!isResource(balancer) || balancer.kind !== 'server') {
          issues.push({
            resource: resource.id,
            message: `cannot balance on ${referencedId(balancer)}`,
            hint: 'balancer() takes a server',
          });
        } else {
          addEdge(resource.id, balancer.id, 'balancer');
        }
      }
      return;
    }
    case 'app': {
      const on: unknown = resource.definition.on;
      if (on !== undefined) {
        if (!isResource(on)) {
          issues.push({
            resource: resource.id,
            message: `cannot run on ${referencedId(on)}`,
            hint: 'on() takes a server or a fleet',
          });
        } else if (on.kind === 'server' || on.kind === 'fleet') {
          addEdge(resource.id, on.id, 'on');
        } else {
          issues.push({
            resource: resource.id,
            message: `cannot run on ${on.id}`,
            hint: 'on() takes a server or a fleet',
          });
        }
      }
      const targets: ReadonlyArray<unknown> = resource.definition.connect;
      for (const target of targets) {
        if (!isResource(target)) {
          issues.push({
            resource: resource.id,
            message: `cannot connect to ${referencedId(target)}`,
            hint: CONNECT_HINT,
          });
          continue;
        }
        if (target.kind !== 'app' && target.kind !== 'accessory') {
          issues.push({
            resource: resource.id,
            message: `cannot connect to ${target.id}`,
            hint: CONNECT_HINT,
          });
          continue;
        }
        if (target.id === resource.id) {
          issues.push({
            resource: resource.id,
            message: 'cannot connect to itself',
            hint: `remove ${target.id} from connect()`,
          });
          continue;
        }
        addEdge(resource.id, target.id, 'connect');
      }
      return;
    }
    case 'accessory': {
      const on: unknown = resource.definition.on;
      if (on !== undefined) {
        if (!isResource(on)) {
          issues.push({
            resource: resource.id,
            message: `cannot run on ${referencedId(on)}`,
            hint: 'on() takes a server',
          });
        } else if (on.kind === 'server') {
          addEdge(resource.id, on.id, 'on');
        } else {
          issues.push({
            resource: resource.id,
            message: `cannot run on ${on.id}`,
            hint: 'on() takes a server',
          });
        }
      }
      return;
    }
  }
}

function findCycles(edges: ReadonlyArray<Edge>, ids: ReadonlyArray<string>): CompositionIssue[] {
  const adjacency = new Map<string, string[]>();
  for (const edge of edges) {
    const neighbors = adjacency.get(edge.from) ?? [];
    if (!neighbors.includes(edge.to)) {
      neighbors.push(edge.to);
    }
    adjacency.set(edge.from, neighbors);
  }
  for (const neighbors of adjacency.values()) {
    neighbors.sort(compareStrings);
  }
  const sortedIds = [...ids].sort(compareStrings);
  const issues: CompositionIssue[] = [];
  const seenCycles = new Set<string>();
  for (const start of sortedIds) {
    const stack: string[] = [start];
    const visited = new Set<string>([start]);
    const walk = (current: string): void => {
      const neighbors = adjacency.get(current);
      if (neighbors === undefined) {
        return;
      }
      for (const neighbor of neighbors) {
        if (neighbor === start) {
          const cycle = [...stack, start];
          const key = cycle.join('\u0000');
          if (!seenCycles.has(key)) {
            seenCycles.add(key);
            issues.push({
              resource: start,
              message: `has a dependency cycle: ${cycle.join(' → ')}`,
              hint: 'remove one of these connect() calls',
            });
          }
          continue;
        }
        if (compareStrings(neighbor, start) < 0) {
          continue;
        }
        if (visited.has(neighbor)) {
          continue;
        }
        visited.add(neighbor);
        stack.push(neighbor);
        walk(neighbor);
        stack.pop();
        visited.delete(neighbor);
      }
    };
    walk(start);
  }
  return issues;
}

function orderResources(resources: ReadonlyArray<Resource>, edges: ReadonlyArray<Edge>): Resource[] {
  const byId = new Map<string, Resource>();
  const dependencies = new Map<string, Set<string>>();
  const dependents = new Map<string, Set<string>>();
  for (const resource of resources) {
    byId.set(resource.id, resource);
    dependencies.set(resource.id, new Set());
    dependents.set(resource.id, new Set());
  }
  for (const edge of edges) {
    const deps = dependencies.get(edge.from);
    const reverse = dependents.get(edge.to);
    if (deps === undefined || reverse === undefined) {
      continue;
    }
    deps.add(edge.to);
    reverse.add(edge.from);
  }
  const remaining = new Map<string, number>();
  const ready: string[] = [];
  for (const [id, deps] of dependencies) {
    remaining.set(id, deps.size);
    if (deps.size === 0) {
      ready.push(id);
    }
  }
  ready.sort(compareStrings);
  const ordered: Resource[] = [];
  while (ready.length > 0) {
    const id = ready.shift();
    if (id === undefined) {
      break;
    }
    const resource = byId.get(id);
    if (resource !== undefined) {
      ordered.push(resource);
    }
    const next = dependents.get(id);
    if (next === undefined) {
      continue;
    }
    for (const dependent of next) {
      const count = remaining.get(dependent);
      if (count === undefined) {
        continue;
      }
      const updated = count - 1;
      remaining.set(dependent, updated);
      if (updated === 0) {
        ready.push(dependent);
      }
    }
    ready.sort(compareStrings);
  }
  return ordered;
}

export function analyzeGraph(input: ResourceInput): {
  readonly graph: CompositionGraph;
  readonly issues: CompositionIssue[];
} {
  const issues: CompositionIssue[] = [];
  const resourcesById = new Map<string, Resource>();
  const visited = new Set<Resource>();
  const edges = new Map<string, Edge>();

  function addResource(resource: Resource): void {
    if (visited.has(resource)) {
      return;
    }
    visited.add(resource);
    const existing = resourcesById.get(resource.id);
    if (existing === undefined) {
      resourcesById.set(resource.id, resource);
    } else if (existing !== resource) {
      const difference = firstDifference(existing.definition, resource.definition, '', new Map());
      if (difference !== undefined) {
        issues.push({
          resource: resource.id,
          message: 'is defined twice with different settings',
          hint: `make both definitions match or rename one; they differ at "${difference}"`,
        });
      }
    }
    for (const reference of referencesOf(resource)) {
      if (isResource(reference)) {
        addResource(reference);
      }
    }
  }

  function discover(value: ResourceInput): void {
    if (isResourceInputArray(value)) {
      for (const item of value) {
        discover(item);
      }
      return;
    }
    if (isResource(value)) {
      addResource(value);
    }
  }

  discover(input);

  function addEdge(from: string, to: string, kind: EdgeKind): void {
    const edge: Edge = { from, to, kind };
    edges.set(`${from}\u0000${to}\u0000${kind}`, edge);
  }

  for (const resource of resourcesById.values()) {
    validateResource(resource, addEdge, issues);
  }

  const sortedEdges = [...edges.values()].sort(compareEdges);
  const sortedIds = [...resourcesById.keys()].sort(compareStrings);
  const cycleIssues = findCycles(sortedEdges, sortedIds);
  issues.push(...cycleIssues);
  const ordered = sortedIds
    .map((id) => resourcesById.get(id))
    .filter((resource): resource is Resource => resource !== undefined);
  const resources = cycleIssues.length > 0
    ? ordered
    : orderResources(ordered, sortedEdges);
  return {
    graph: {
      resources,
      edges: sortedEdges,
      byId: (id: string) => resourcesById.get(id),
    },
    issues,
  };
}

export function buildGraph(input: ResourceInput): Effect.Effect<CompositionGraph, CompositionInvalid> {
  return Effect.gen(function* () {
    const { graph, issues } = analyzeGraph(input);
    if (issues.length > 0) {
      return yield* Effect.fail(new CompositionInvalid({ issues }));
    }
    return graph;
  });
}
