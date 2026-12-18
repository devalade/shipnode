import { execa } from 'execa';
import { pathExists } from 'fs-extra';
import { resolve } from 'path';
import type { ShipnodeConfig, ShipnodeApp } from '../../shared/types.js';
import { getRunCommand, detectPkgManager } from '../framework/detector.js';
import { resolveFilteredBuildCommand } from '../framework/monorepo.js';
import { expandTarget } from '../servers.js';
import type { DeploymentStrategy, StrategyContext } from './strategy.js';
import { releaseCopyArgs } from '../../infrastructure/ssh/rsync.js';

export class FrontendStrategy implements DeploymentStrategy {
  readonly name = 'frontend';

  constructor(
    private workspace: ShipnodeConfig,
    private app: ShipnodeApp,
    private cwd: string,
  ) {}

  async stage(ctx: StrategyContext): Promise<void> {
    if (!ctx.skipBuild) {
      await this.buildFrontend();
    }

    const buildDir = await this.detectFrontendBuildDir();
    const sourceDir = this.app.appRoot
      ? resolve(this.cwd, this.app.appRoot, buildDir)
      : resolve(this.cwd, buildDir);
    const ignoreFile = resolve(this.cwd, '.shipnodeignore');
    const hasIgnoreFile = await pathExists(ignoreFile);
    const copyArgs = releaseCopyArgs(ctx.hasPreviousRelease, this.siblingApps());

    await ctx.transport.sync({
      sources: [`${sourceDir}/`],
      destination: `${ctx.workDir}/`,
      stream: true,
      checksum: copyArgs.includes('--checksum'),
      copyDests: copyArgs
        .filter((arg) => arg.startsWith('--copy-dest='))
        .map((arg) => arg.slice('--copy-dest='.length)),
      delete: true,
      excludes: ['shared/', '.shipnode/', 'releases/', 'current'],
      excludeFrom: hasIgnoreFile ? ignoreFile : undefined,
    });
  }

  private async buildFrontend(): Promise<void> {
    const pkgManager = await this.resolvePkgManager();
    const filtered = await resolveFilteredBuildCommand(this.cwd, this.app.appRoot, pkgManager);
    if (filtered !== null) {
      await execa('sh', ['-c', filtered], {
        cwd: this.cwd,
        stdio: 'inherit',
        env: this.app.buildEnv,
      });
      return;
    }

    const runCmd = getRunCommand(pkgManager);
    await execa(runCmd.split(' ')[0], [...runCmd.split(' ').slice(1), 'build'], {
      cwd: this.cwd,
      stdio: 'inherit',
      env: this.app.buildEnv,
    });
  }

  private async detectFrontendBuildDir(): Promise<string> {
    if (this.app.buildDir) return this.app.buildDir;
    const base = this.app.appRoot ? resolve(this.cwd, this.app.appRoot) : this.cwd;
    if (await pathExists(`${base}/build`)) return 'build';
    if (await pathExists(`${base}/public`)) return 'public';
    if (await pathExists(`${base}/dist`)) return 'dist';
    if (await pathExists(`${base}/out`)) return 'out';
    if (await pathExists(`${base}/.output`)) return '.output';

    return 'dist';
  }

  private async resolvePkgManager() {
    if (this.workspace.pkgManager) return this.workspace.pkgManager;
    const detectionDir = this.app.appRoot ? resolve(this.cwd, this.app.appRoot) : this.cwd;
    const detected = await detectPkgManager(detectionDir);
    return detected ?? 'npm';
  }

  private siblingApps(): string[] {
    const servers = new Set(expandTarget(this.workspace, this.app.on));
    return this.workspace.apps
      .filter((other) => other.name !== this.app.name)
      .filter((other) => expandTarget(this.workspace, other.on).some((server) => servers.has(server)))
      .map((other) => other.name);
  }
}
