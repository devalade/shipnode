import { describe, expect, it } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectNameFrom, readProjectName } from '../../src/config/project-name.js';

describe('projectNameFrom', () => {
  it('removes a scope and replaces unsafe characters', () => {
    expect(projectNameFrom('@acme/shop.api', '/x/y')).toBe('shop-api');
  });

  it('falls back to the sanitized directory name', () => {
    expect(projectNameFrom(undefined, '/x/my app')).toBe('my-app');
  });

  it('falls back to app when the package and directory names are empty', () => {
    expect(projectNameFrom('', '/')).toBe('app');
  });
});

describe('readProjectName', () => {
  it('reads the package name and sanitizes it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'shipnode-project-name-'));
    try {
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@acme/shop.api' }));
      await expect(readProjectName(dir)).resolves.toBe('shop-api');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('falls back to the directory name when package.json is missing or has no name', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'shipnode-project-name-'));
    try {
      const dirName = dir.split('/').pop() ?? '';
      await expect(readProjectName(dir)).resolves.toBe(dirName.replace(/[^a-zA-Z0-9_-]/g, '-'));
      await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: {} }));
      await expect(readProjectName(dir)).resolves.toBe(dirName.replace(/[^a-zA-Z0-9_-]/g, '-'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
