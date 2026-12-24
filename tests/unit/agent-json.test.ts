import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  accessory,
  backend,
  fleet,
  frontend,
  postgres,
  redis,
  server,
  worker,
} from '../../src/compose/resources.js';
import { RESOURCE_CATALOG, type CatalogFactory } from '../../src/compose/catalog.js';
import { cmdConfigValidate, cmdValidate } from '../../src/cli/commands/config.js';
import { cmdSchema } from '../../src/cli/commands/schema.js';
import { cmdStatus } from '../../src/cli/commands/status.js';

const srcIndex = join(process.cwd(), 'src/index.ts').replace(/\\/g, '/');

const validComposition = `
import { defineConfig, server, postgres, backend } from '${srcIndex}';

const production = server('production').ssh('203.0.113.10');
const database = postgres('database').on(production).password('secret');
const api = backend('api')
  .source('apps/api')
  .on(production)
  .port(3000)
  .connect(database);

export default defineConfig([api, database, production]);
`;

const invalidComposition = `
import { defineConfig, server, postgres, backend } from '${srcIndex}';

const a = server('a').ssh('10.0.0.1');
const b = server('b');
const database = postgres('database').on(a).password(undefined);
const api = backend('api').on(a).port(3000).connect(database);

export default defineConfig([api, database, a, b]);
`;

const allFeaturesComposition = `
import { defineConfig, server, postgres, backend } from '${srcIndex}';

const production = server('production').ssh('203.0.113.10').cloudflareAccess();
const database = postgres('database').on(production).password('secret').backup({ s3Bucket: 'backups' });
const api = backend('api')
  .source('apps/api')
  .on(production)
  .port(3000)
  .watt({ main: 'dist/server.js' })
  .prebuilt();
const edge = backend('edge')
  .source('apps/edge')
  .on(production)
  .port(3001)
  .orange({ config: 'wrangler.jsonc' })
  .connect(database);

export default defineConfig([api, edge, database], { cloudflare: { zone: 'example.com' } });
`;

async function captureStdout(run: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return chunks.join('');
}

function publicMethodNames(instance: object): string[] {
  const names = new Set<string>();
  let proto: object | null = Object.getPrototypeOf(instance);
  while (proto !== null && proto !== Object.prototype) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      // withDefinition is protected in TypeScript but still present on the prototype at runtime.
      if (key === 'constructor' || key === 'withDefinition') {
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(proto, key);
      if (descriptor !== undefined && typeof descriptor.value === 'function') {
        names.add(key);
      }
    }
    proto = Object.getPrototypeOf(proto);
  }
  return [...names];
}

const factoryInstances: Record<CatalogFactory, () => object> = {
  server: () => server('probe'),
  fleet: () => fleet('probe'),
  backend: () => backend('probe'),
  frontend: () => frontend('probe'),
  worker: () => worker('probe'),
  postgres: () => postgres('probe'),
  redis: () => redis('probe'),
  accessory: () => accessory('probe'),
};

describe('validate output', () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'shipnode-agent-json-'));
    await writeFile(join(dir, 'shipnode.config.ts'), validComposition);
    await writeFile(join(dir, 'shipnode.invalid.config.ts'), invalidComposition);
    await writeFile(join(dir, 'shipnode.features.config.ts'), allFeaturesComposition);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('prints ok resources for a valid composition', async () => {
    const output = await captureStdout(() => cmdValidate(dir, { json: true }));
    const parsed: unknown = JSON.parse(output);

    expect(parsed).toEqual({
      ok: true,
      apps: ['api'],
      servers: ['production'],
      accessories: ['database', 'database-pooler'],
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('prints ok resources for a composition using every runtime, prebuilt, Cloudflare and backup', async () => {
    const output = await captureStdout(() =>
      cmdValidate(dir, { json: true, config: 'shipnode.features.config.ts' }),
    );
    const parsed: unknown = JSON.parse(output);

    expect(parsed).toEqual({
      ok: true,
      apps: ['api', 'edge'],
      servers: ['production'],
      accessories: ['database', 'database-pooler'],
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('shares the same JSON output through config validate', async () => {
    const topLevel = await captureStdout(() => cmdValidate(dir, { json: true }));
    const nested = await captureStdout(() => cmdConfigValidate(dir, { json: true }));

    expect(nested).toBe(topLevel);
  });

  it('reports every composition issue and sets exitCode 1', async () => {
    const output = await captureStdout(() =>
      cmdValidate(dir, { json: true, config: 'shipnode.invalid.config.ts' }),
    );
    const parsed: unknown = JSON.parse(output);

    expect(parsed).toMatchObject({ ok: false });
    if (typeof parsed === 'object' && parsed !== null && 'issues' in parsed) {
      expect(Array.isArray(parsed.issues)).toBe(true);
      if (Array.isArray(parsed.issues)) {
        const issues: unknown[] = parsed.issues;
        expect(issues).toContainEqual({
          resource: 'server:b',
          message: 'has no address',
          hint: 'call .ssh("203.0.113.10")',
        });
        expect(issues).toContainEqual({
          resource: 'accessory:database',
          message: 'needs a password',
          hint: 'call .password(process.env.DB_PASSWORD)',
        });
      }
    }
    expect(process.exitCode).toBe(1);
  });

  it('reports a missing config file with ok false and exitCode 1', async () => {
    const missing = await mkdtemp(join(tmpdir(), 'shipnode-agent-json-missing-'));
    try {
      const output = await captureStdout(() => cmdValidate(missing, { json: true }));
      const parsed: unknown = JSON.parse(output);

      expect(parsed).toMatchObject({
        ok: false,
        issues: [{ resource: 'config', hint: '' }],
      });
      expect(process.exitCode).toBe(1);
    } finally {
      await rm(missing, { recursive: true, force: true });
    }
  });
});

describe('status --json', () => {
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('prints an issue object and exitCode 1 when the config cannot load', async () => {
    const missing = await mkdtemp(join(tmpdir(), 'shipnode-agent-json-status-'));
    try {
      const output = await captureStdout(() => cmdStatus(missing, { json: true }));
      const parsed: unknown = JSON.parse(output);

      expect(parsed).toMatchObject({
        ok: false,
        issues: [{ resource: 'status', hint: '' }],
      });
      expect(process.exitCode).toBe(1);
    } finally {
      await rm(missing, { recursive: true, force: true });
    }
  });
});

describe('schema --json and catalog', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prints the package version, resource catalog and config JSON Schema', async () => {
    const output = await captureStdout(() => cmdSchema({ json: true }));
    const parsed: unknown = JSON.parse(output);
    const pkg: unknown = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    );

    expect(typeof parsed).toBe('object');
    if (typeof parsed !== 'object' || parsed === null) {
      return;
    }
    let pkgVersion: unknown;
    if (typeof pkg === 'object' && pkg !== null && 'version' in pkg) {
      pkgVersion = pkg.version;
    }
    expect(parsed).toMatchObject({ version: pkgVersion });
    if ('resources' in parsed) {
      expect(parsed.resources).toEqual(RESOURCE_CATALOG);
    }
    if ('config' in parsed) {
      expect(parsed.config).toMatchObject({ type: 'object' });
    }
  });

  it('lists every factory and keeps each catalog entry in sync with the real class', () => {
    expect(RESOURCE_CATALOG.map((entry) => entry.factory).sort()).toEqual(
      Object.keys(factoryInstances).sort(),
    );

    for (const entry of RESOURCE_CATALOG) {
      const instance = factoryInstances[entry.factory]();
      for (const method of entry.methods) {
        expect(typeof Reflect.get(instance, method.name)).toBe('function');
      }
      const catalogNames = entry.methods.map((method) => method.name).sort();
      const runtimeNames = publicMethodNames(instance).sort();
      expect(runtimeNames).toEqual(catalogNames);
    }
  });
});
