import { Effect } from 'effect';
import type { ShipnodeApp, ShipnodeConfig } from '../../../shared/types.js';
import { rsyncRemoteShell } from '../../../infrastructure/ssh/rsync.js';
import { resolveNodeVersion } from '../../../shared/constants.js';
import { BackendStrategy } from '../../deploy/backend-strategy.js';
import type { StrategyContext } from '../../deploy/strategy.js';
import { getRunCommand, detectPkgManager } from '../../framework/detector.js';
import { ensureEngine } from './engine.js';
import { ORANGE_BIN, ORANGE_WORKER_DIR, packageRelease, uploadRelease } from './package.js';
import { runOrange } from './run.js';
import { Remote, localShell, remoteFrom } from './services.js';

/** The env file holding RIVET_ENDPOINT, outside the user's `.env` so `shipnode env` never drops it. */
export function endpointFile(workspace: ShipnodeConfig, app: ShipnodeApp): string {
  return `${workspace.remotePath}/${app.name}/shared/.rivet.env`;
}

/**
 * The app as PM2 should run it: from the release's `worker/` directory, with
 * the web process running `orange serve`. Workers keep their own commands.
 */
export function asOrangeApp(workspace: ShipnodeConfig, app: ShipnodeApp): ShipnodeApp {
  const config = app.orange?.config ?? 'wrangler.jsonc';
  const serve = `node --env-file=${endpointFile(workspace, app)} ../${ORANGE_BIN} serve --config ${config}`;
  return {
    ...app,
    appRoot: ORANGE_WORKER_DIR,
    pm2: app.pm2 && {
      apps: app.pm2.apps.map((proc) =>
        proc.port !== undefined && !proc.command ? { ...proc, command: serve } : proc,
      ),
    },
  };
}

/**
 * OpenOrange apps (ADR-0011). Building, packaging and the Rivet engine are
 * Effect programs; PM2, blue-green, health checks and Caddy come unchanged
 * from `BackendStrategy`.
 */
export class OrangeStrategy extends BackendStrategy {
  override readonly name: string = 'orange';

  constructor(workspace: ShipnodeConfig, app: ShipnodeApp, cwd: string) {
    super(workspace, asOrangeApp(workspace, app), cwd);
  }

  private services(ctx: StrategyContext) {
    return { remote: remoteFrom(ctx.executor, this.workspace.ssh.host), local: localShell };
  }

  override async stage(ctx: StrategyContext): Promise<void> {
    const build = ctx.skipBuild ? undefined : await this.buildCommand();
    const { ssh } = this.workspace;
    const pkg = { cwd: this.cwd, config: this.app.orange?.config ?? 'wrangler.jsonc', build };
    const program = Effect.gen(function* () {
      const release = yield* packageRelease(pkg);
      yield* uploadRelease({ release, user: ssh.user, host: ssh.host, remoteShell: rsyncRemoteShell(ssh), workDir: ctx.workDir });
    });
    await runOrange(program, this.services(ctx), 'stage');
  }

  override async setupEnvironment(ctx: StrategyContext): Promise<void> {
    await this.provisionFirstEnv(ctx);

    const install = [
      `cd "${ctx.workDir}"`,
      'export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"',
      `mise use -y "node@${resolveNodeVersion(this.workspace.nodeVersion)}"`,
      'mise install -y',
      // The runtime pins its package manager; scripts stay off as in OpenOrange's own image.
      `PM=$(node -p "require('./package.json').packageManager || 'pnpm@10'")`,
      'npx -y "$PM" install --frozen-lockfile --prod --ignore-scripts',
    ].join(' && ');

    const engine = {
      image: this.app.orange?.engineImage ?? 'rivetdev/engine:3.1.1',
      endpointFile: endpointFile(this.workspace, this.app),
    };
    const program = Effect.gen(function* () {
      yield* ensureEngine(engine);
      const remote = yield* Remote;
      yield* remote.run('Install the OpenOrange runtime', install);
    });
    await runOrange(program, this.services(ctx), 'install');
  }

  /** The release ships its runtime fully installed; there is nothing to relink. */
  protected override async relinkPackages(): Promise<void> {}

  private async buildCommand(): Promise<string> {
    if (this.app.orange?.build) return this.app.orange.build;
    const pkgManager = this.workspace.pkgManager ?? (await detectPkgManager(this.cwd)) ?? 'npm';
    return `${getRunCommand(pkgManager)} build`;
  }
}
