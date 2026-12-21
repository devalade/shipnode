import { Cause, Effect, Exit } from 'effect';
import { describe, expect, it } from 'vitest';
import { CompositionInvalid, describeCompositionIssues, type CompositionIssue } from '../../src/compose/errors.js';
import {
  buildGraph,
  definitionsEqual,
  type CompositionGraph,
  type ResourceInput,
} from '../../src/compose/graph.js';
import {
  RESOURCE_BRAND,
  backend,
  fleet,
  frontend,
  postgres,
  server,
  worker,
  type AccessoryResource,
  type Resource,
} from '../../src/compose/resources.js';

interface MutableApp {
  readonly kind: 'app';
  readonly name: string;
  readonly id: string;
  readonly definition: {
    readonly appKind: 'backend';
    readonly connect: MutableApp[];
    readonly env: Readonly<Record<string, string>>;
  };
  readonly [RESOURCE_BRAND]: true;
}

function mutableApp(name: string): MutableApp {
  return {
    kind: 'app',
    name,
    id: `app:${name}`,
    definition: { appKind: 'backend', connect: [], env: {} },
    [RESOURCE_BRAND]: true,
  };
}

function asResource(value: MutableApp): Resource {
  return value as unknown as Resource;
}

async function runGraph(input: ResourceInput): Promise<CompositionGraph> {
  return Effect.runPromise(buildGraph(input));
}

async function failureIssues(input: ResourceInput): Promise<ReadonlyArray<CompositionIssue>> {
  const exit = await Effect.runPromiseExit(buildGraph(input));
  if (Exit.isSuccess(exit)) {
    throw new Error('expected buildGraph to fail');
  }
  const error: unknown = Cause.squash(exit.cause);
  if (!(error instanceof CompositionInvalid)) {
    throw new Error(`unexpected error: ${String(error)}`);
  }
  return error.issues;
}

describe('composition graph discovery', () => {
  it('walks nested arrays and references through on, connect and fleet members', async () => {
    const production = server('production').ssh('203.0.113.10');
    const live = fleet('production').add(production);
    const db = postgres('database').on(production);
    const api = backend('api').on(live).connect(db);

    const graph = await runGraph([[[api]]]);

    expect(graph.resources.map((resource) => resource.id)).toEqual([
      'server:production',
      'accessory:database',
      'fleet:production',
      'app:api',
    ]);
    expect(graph.edges).toEqual([
      { from: 'accessory:database', to: 'server:production', kind: 'on' },
      { from: 'app:api', to: 'accessory:database', kind: 'connect' },
      { from: 'app:api', to: 'fleet:production', kind: 'on' },
      { from: 'fleet:production', to: 'server:production', kind: 'member' },
    ]);
    expect(graph.byId('server:production')).toBe(production);
    expect(graph.byId('app:missing')).toBeUndefined();
  });

  it('includes the same object once even when reached several times', async () => {
    const api = backend('api');
    const graph = await runGraph([api, [api, [api]]]);

    expect(graph.resources.map((resource) => resource.id)).toEqual(['app:api']);
  });

  it('discovers a dedicated balancer server without declaring it at the top level', async () => {
    const a = server('a').ssh('203.0.113.10');
    const b = server('b').ssh('203.0.113.11');
    const lb = server('lb').ssh('203.0.113.20');
    const web = fleet('web').add(a, b).balancer(lb);
    const api = backend('api').on(web).domain('api.example.com');

    const graph = await runGraph([api]);

    expect(graph.resources.map((resource) => resource.id)).toEqual([
      'server:a',
      'server:b',
      'server:lb',
      'fleet:web',
      'app:api',
    ]);
    expect(graph.edges).toContainEqual({
      from: 'fleet:web',
      to: 'server:lb',
      kind: 'balancer',
    });
  });

  it('accepts equal duplicates returned by a component called twice', async () => {
    function apiComponent(): Resource {
      const production = server('production').ssh('203.0.113.10');
      const db = postgres('database').on(production);
      return backend('api').source('apps/api').on(production).connect(db);
    }

    const graph = await runGraph([apiComponent(), [apiComponent()]]);

    expect(graph.resources.map((resource) => resource.id)).toEqual([
      'server:production',
      'accessory:database',
      'app:api',
    ]);
  });

  it('reports a conflicting duplicate once with the first differing key', async () => {
    const first = backend('api').port(3000);
    const second = backend('api').port(4000);
    const issues = await failureIssues([first, second]);

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      resource: 'app:api',
      message: 'is defined twice with different settings',
    });
    expect(issues[0]?.hint).toContain('port');
  });

  it('compares nested resources by id and definition', () => {
    const productionA = server('production').ssh('203.0.113.10');
    const productionB = server('production').ssh('203.0.113.10');
    const other = server('production').ssh('203.0.113.11');

    expect(definitionsEqual(backend('api').on(productionA), backend('api').on(productionB))).toBe(
      true,
    );
    expect(definitionsEqual(backend('api').on(productionA), backend('api').on(other))).toBe(false);
    expect(
      definitionsEqual(
        backend('api').on(productionA),
        backend('api').on(server('staging').ssh('203.0.113.10')),
      ),
    ).toBe(false);
  });
});

describe('composition graph reference checks', () => {
  it('reports connecting an app to a server', async () => {
    const production = server('production');
    const api = backend('api').connect(production as unknown as AccessoryResource);
    const issues = await failureIssues([api]);

    expect(issues).toEqual([
      {
        resource: 'app:api',
        message: 'cannot connect to server:production',
        hint: 'connect() takes apps and databases; use .on() for servers',
      },
    ]);
  });

  it('reports an app connecting to itself', async () => {
    const self = mutableApp('self');
    self.definition.connect.push(self);
    const issues = await failureIssues([asResource(self)]);

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      resource: 'app:self',
      message: 'cannot connect to itself',
    });
  });

  it('reports a non-server balancer target', async () => {
    const a = server('a');
    const notAServer = backend('api');
    const web = fleet('web').add(a).balancer(notAServer as unknown as typeof a);
    const issues = await failureIssues([backend('consumer').on(web)]);

    expect(issues).toContainEqual({
      resource: 'fleet:web',
      message: 'cannot balance on app:api',
      hint: 'balancer() takes a server',
    });
  });
});

describe('composition graph cycles', () => {
  it('reports a two-node cycle once from its lowest id', async () => {
    const a = mutableApp('a');
    const b = mutableApp('b');
    a.definition.connect.push(b);
    b.definition.connect.push(a);

    const issues = await failureIssues([asResource(b), asResource(a)]);

    expect(issues).toEqual([
      {
        resource: 'app:a',
        message: 'has a dependency cycle: app:a → app:b → app:a',
        hint: 'remove one of these connect() calls',
      },
    ]);
  });

  it('reports a three-node cycle once with its full path', async () => {
    const a = mutableApp('a');
    const b = mutableApp('b');
    const c = mutableApp('c');
    a.definition.connect.push(b);
    b.definition.connect.push(c);
    c.definition.connect.push(a);

    const issues = await failureIssues([asResource(c), asResource(a), asResource(b)]);

    expect(issues).toEqual([
      {
        resource: 'app:a',
        message: 'has a dependency cycle: app:a → app:b → app:c → app:a',
        hint: 'remove one of these connect() calls',
      },
    ]);
  });
});

describe('composition graph ordering', () => {
  function resources(): {
    production: Resource;
    db: Resource;
    api: Resource;
    web: Resource;
    jobs: Resource;
  } {
    const production = server('production');
    const db = postgres('database').on(production);
    const api = backend('api').on(production).connect(db);
    const web = frontend('web').on(production).connect(api);
    const jobs = worker('jobs').on(production).connect(db);
    return { production, db, api, web, jobs };
  }

  it('places dependencies before dependents', async () => {
    const { production, db, api, web, jobs } = resources();
    const graph = await runGraph([web, jobs, api, db, production]);

    expect(graph.resources.map((resource) => resource.id)).toEqual([
      'server:production',
      'accessory:database',
      'app:api',
      'app:jobs',
      'app:web',
    ]);
  });

  it('produces the same result regardless of input order', async () => {
    const { production, db, api, web, jobs } = resources();
    const orders: ReadonlyArray<ResourceInput> = [
      [api, web, jobs, db, production],
      [production, db, [jobs, [web, api]]],
      [[[web]], api, db, jobs, production],
      [jobs, web, api, db, production],
    ];

    const graphs = await Promise.all(orders.map((order) => runGraph(order)));
    const baseline = graphs[0];
    for (const graph of graphs) {
      expect(graph.resources.map((resource) => resource.id)).toEqual(
        baseline.resources.map((resource) => resource.id),
      );
      expect(graph.edges).toEqual(baseline.edges);
    }
  });
});

describe('composition failure collection', () => {
  it('collects duplicate, reference and cycle issues in one failure', async () => {
    const first = backend('dup').port(3000);
    const second = backend('dup').port(4000);
    const production = server('production');
    const badConnect = backend('api').connect(production as unknown as AccessoryResource);
    const self = mutableApp('self');
    self.definition.connect.push(self);
    const a = mutableApp('cycle-a');
    const b = mutableApp('cycle-b');
    a.definition.connect.push(b);
    b.definition.connect.push(a);

    const issues = await failureIssues([
      [first, second],
      badConnect,
      asResource(self),
      asResource(b),
      asResource(a),
    ]);

    expect(issues).toHaveLength(4);
    expect(
      issues.some(
        (issue) =>
          issue.resource === 'app:dup' &&
          issue.message === 'is defined twice with different settings',
      ),
    ).toBe(true);
    expect(
      issues.some(
        (issue) =>
          issue.resource === 'app:api' &&
          issue.message === 'cannot connect to server:production',
      ),
    ).toBe(true);
    expect(
      issues.some(
        (issue) => issue.resource === 'app:self' && issue.message === 'cannot connect to itself',
      ),
    ).toBe(true);
    expect(
      issues.some(
        (issue) =>
          issue.resource === 'app:cycle-a' &&
          issue.message === 'has a dependency cycle: app:cycle-a → app:cycle-b → app:cycle-a',
      ),
    ).toBe(true);
  });

  it('describes one readable line per issue', () => {
    const text = describeCompositionIssues([
      {
        resource: 'app:dup',
        message: 'is defined twice with different settings',
        hint: 'first difference at "port"',
      },
      {
        resource: 'app:api',
        message: 'cannot connect to server:production',
        hint: 'connect() takes apps and databases; use .on() for servers',
      },
    ]);

    expect(text.split('\n')).toEqual([
      'app:dup: is defined twice with different settings. First difference at "port".',
      'app:api: cannot connect to server:production. Connect() takes apps and databases; use .on() for servers.',
    ]);
  });

  it('formats hints as sentences', () => {
    const text = describeCompositionIssues([
      { resource: 'server:a', message: 'has no address', hint: 'call .ssh(host)' },
      { resource: 'server:b', message: 'has no address', hint: '' },
      { resource: 'server:c', message: 'has no address', hint: 'already a sentence.' },
    ]);

    expect(text.split('\n')).toEqual([
      'server:a: has no address. Call .ssh(host).',
      'server:b: has no address.',
      'server:c: has no address. Already a sentence.',
    ]);
  });
});
