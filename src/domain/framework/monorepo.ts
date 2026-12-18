import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathExists } from 'fs-extra';
import type { PkgManager } from '../../shared/types.js';
import { detectPkgManager } from './detector.js';

export type WorkspaceTool = 'turbo' | 'nx' | 'pnpm' | 'npm' | 'yarn' | 'bun';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readPackageJsonObject(path: string): Promise<Record<string, unknown> | null> {
  try {
    if (!(await pathExists(path))) return null;
    const parsed: unknown = JSON.parse(await readFile(path, 'utf-8'));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function detectWorkspaceTool(repoRoot: string): Promise<WorkspaceTool | null> {
  if (await pathExists(resolve(repoRoot, 'turbo.json'))) return 'turbo';
  if (await pathExists(resolve(repoRoot, 'nx.json'))) return 'nx';
  if (await pathExists(resolve(repoRoot, 'pnpm-workspace.yaml'))) return 'pnpm';

  const pkg = await readPackageJsonObject(resolve(repoRoot, 'package.json'));
  if (pkg !== null && pkg['workspaces'] !== undefined) {
    return detectPkgManager(repoRoot);
  }
  return null;
}

function execPrefix(pkgManager: PkgManager): string {
  switch (pkgManager) {
    case 'pnpm':
      return 'pnpm exec';
    case 'yarn':
      return 'yarn';
    case 'bun':
      return 'bunx';
    case 'npm':
      return 'npx';
  }
}

export function filteredBuildCommand(
  tool: WorkspaceTool,
  pkgManager: PkgManager,
  packageName: string,
  appRoot: string,
): string {
  switch (tool) {
    case 'turbo':
      return `${execPrefix(pkgManager)} turbo run build --filter=${packageName}`;
    case 'nx':
      return `${execPrefix(pkgManager)} nx run ${packageName}:build`;
    case 'pnpm':
      return `pnpm --filter "${packageName}..." run build`;
    case 'npm':
      return `npm run build --workspace ${appRoot.replace(/\\/g, '/')} --if-present`;
    case 'yarn':
      return `yarn workspace ${packageName} run build`;
    case 'bun':
      return `bun run --filter ${packageName} build`;
  }
}

export async function resolveFilteredBuildCommand(
  repoRoot: string,
  appRoot: string | undefined,
  pkgManager: PkgManager,
): Promise<string | null> {
  if (!appRoot) return null;

  const tool = await detectWorkspaceTool(repoRoot);
  if (tool === null) return null;

  const pkg = await readPackageJsonObject(resolve(repoRoot, appRoot, 'package.json'));
  const name = pkg?.['name'];
  if (typeof name !== 'string' || name.length === 0) return null;

  return filteredBuildCommand(tool, pkgManager, name, appRoot);
}
