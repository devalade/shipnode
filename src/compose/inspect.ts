import { Cause, Effect, Exit } from 'effect';
import { ZodError } from 'zod';
import { expandTarget } from '../domain/servers.js';
import { ConfigError } from '../shared/errors.js';
import type { ShipnodeConfig } from '../shared/types.js';
import { compileComposition, type Composition } from './compile.js';
import { CompositionInvalid, type CompositionIssue } from './errors.js';
import { analyzeGraph, type Edge } from './graph.js';
import type { AccessoryService, AppKind, Resource } from './resources.js';

type GraphEdge = { from: string; to: string; kind: 'on' | 'connect' | 'member' };

export type GraphView =
  | {
      ok: true;
      resources: Array<{
        id: string;
        kind: 'server' | 'fleet' | 'app' | 'accessory';
        name: string;
        appKind?: AppKind;
        service?: AccessoryService;
        placement: string[];
      }>;
      edges: GraphEdge[];
      order: string[];
    }
  | { ok: false; issues: CompositionIssue[] };

type GraphResource = Extract<GraphView, { ok: true }>['resources'][number];

function compareStrings(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function sortedEdges(edges: ReadonlyArray<Edge>): GraphEdge[] {
  return [...edges]
    .sort((a, b) => {
      const from = compareStrings(a.from, b.from);
      if (from !== 0) {
        return from;
      }
      const to = compareStrings(a.to, b.to);
      if (to !== 0) {
        return to;
      }
      return compareStrings(a.kind, b.kind);
    })
    .map((edge) => ({ from: edge.from, to: edge.to, kind: edge.kind }));
}

function serviceOf(image: string): AccessoryService | undefined {
  const base = image.split('/').pop() ?? image;
  const name = base.split(':')[0];
  if (name === 'postgres') {
    return 'postgres';
  }
  if (name === 'redis') {
    return 'redis';
  }
  return undefined;
}

function compositionPlacement(resource: Resource, config: ShipnodeConfig): string[] {
  switch (resource.kind) {
    case 'server':
      return [resource.name];
    case 'fleet':
      return resource.definition.servers.map((member) => member.name);
    case 'accessory': {
      const compiled = config.accessories?.[resource.name];
      return compiled?.on === undefined ? [] : expandTarget(config, compiled.on);
    }
    case 'app': {
      const compiled = config.apps.find((candidate) => candidate.name === resource.name);
      return compiled === undefined ? [] : expandTarget(config, compiled.on);
    }
  }
}

function describeCompositionResource(resource: Resource, config: ShipnodeConfig): GraphResource {
  const placement = compositionPlacement(resource, config);
  switch (resource.kind) {
    case 'server':
      return { id: resource.id, kind: 'server', name: resource.name, placement };
    case 'fleet':
      return { id: resource.id, kind: 'fleet', name: resource.name, placement };
    case 'app':
      return {
        id: resource.id,
        kind: 'app',
        name: resource.name,
        appKind: resource.definition.appKind,
        placement,
      };
    case 'accessory':
      return {
        id: resource.id,
        kind: 'accessory',
        name: resource.name,
        service: resource.definition.service,
        placement,
      };
  }
}

export function configErrorIssues(error: unknown): CompositionIssue[] {
  if (error instanceof ConfigError) {
    return [{ resource: 'config', message: error.message, hint: '' }];
  }
  if (error instanceof ZodError) {
    return error.issues.map((issue) => {
      const path = issue.path.map(String).join('.');
      return {
        resource: 'config',
        message: issue.message,
        hint: path === '' ? '' : `check ${path}`,
      };
    });
  }
  if (error instanceof Error) {
    return [{ resource: 'config', message: error.message, hint: '' }];
  }
  return [{ resource: 'config', message: String(error), hint: '' }];
}

export function inspectComposition(c: Composition): GraphView {
  const exit = Effect.runSyncExit(compileComposition(c));

  if (Exit.isFailure(exit)) {
    const error = Cause.squash(exit.cause);
    if (error instanceof CompositionInvalid) {
      return { ok: false, issues: [...error.issues] };
    }
    throw error;
  }

  const config = exit.value;
  const graph = analyzeGraph(c.resources).graph;
  const resources = graph.resources.map((resource) =>
    describeCompositionResource(resource, config),
  );
  return {
    ok: true,
    resources,
    edges: sortedEdges(graph.edges),
    order: graph.resources.map((resource) => resource.id),
  };
}

export function inspectConfig(config: ShipnodeConfig): GraphView {
  const resources: GraphResource[] = [];
  const order: string[] = [];
  const edges: Edge[] = [];

  for (const key of Object.keys(config.servers)) {
    const id = `server:${key}`;
    resources.push({ id, kind: 'server', name: key, placement: [key] });
    order.push(id);
  }

  const accessories = config.accessories ?? {};
  for (const name of Object.keys(accessories).sort(compareStrings)) {
    const accessory = accessories[name];
    if (accessory === undefined) {
      continue;
    }
    const id = `accessory:${name}`;
    const placement = expandTarget(config, accessory.on);
    const service = serviceOf(accessory.image);
    if (service === undefined) {
      resources.push({ id, kind: 'accessory', name, placement });
    } else {
      resources.push({ id, kind: 'accessory', name, service, placement });
    }
    for (const serverName of placement) {
      edges.push({ from: id, to: `server:${serverName}`, kind: 'on' });
    }
    order.push(id);
  }

  for (const app of config.apps) {
    const id = `app:${app.name}`;
    const placement = expandTarget(config, app.on);
    resources.push({
      id,
      kind: 'app',
      name: app.name,
      appKind: app.appType,
      placement,
    });
    for (const serverName of placement) {
      edges.push({ from: id, to: `server:${serverName}`, kind: 'on' });
    }
    for (const dependency of app.dependsOn ?? []) {
      edges.push({ from: id, to: `accessory:${dependency}`, kind: 'connect' });
    }
    order.push(id);
  }

  return { ok: true, resources, edges: sortedEdges(edges), order };
}
