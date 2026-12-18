import { execa } from 'execa';
import type { ShipnodeConfig } from '../shared/types.js';
import type { RemoteExecutor } from '../domain/remote/executor.js';
import type { FileTransport } from '../domain/remote/transport.js';
import { DeployLock } from '../domain/release/manager.js';
import { HealthCheckService } from '../services/health.service.js';
import { CaddyService } from '../services/caddy.service.js';
import { AccessoryService } from '../services/accessory.service.js';
import { DeployOrchestrator, type ReplicaRole } from '../domain/deploy/orchestrator.js';
import type { StrategyRegistry } from '../domain/deploy/registry.js';
import type { DeployEventListener } from '../domain/deploy/events.js';

export interface DeployServiceDeps {
  lock: DeployLock;
  healthCheck: HealthCheckService;
  caddy: CaddyService;
  accessories: AccessoryService;
  strategies: StrategyRegistry;
  onEvent: DeployEventListener;
  transport: FileTransport;
}

export class DeployService {
  private orchestrator: DeployOrchestrator;

  constructor(
    executor: RemoteExecutor,
    config: ShipnodeConfig,
    deps: Partial<DeployServiceDeps> = {},
  ) {
    const lock = deps.lock ?? new DeployLock(executor, config.remotePath);
    const healthCheck = deps.healthCheck ?? new HealthCheckService(executor, config);
    const caddy = deps.caddy ?? new CaddyService(executor, config);
    const accessories = deps.accessories ?? new AccessoryService(executor, config);

    this.orchestrator = new DeployOrchestrator(
      config,
      executor,
      lock,
      healthCheck,
      caddy,
      accessories,
      deps.strategies,
      deps.onEvent,
      deps.transport,
    );
  }

  async execute(
    cwd: string,
    skipBuild = false,
    releaseId?: string,
    fleetRole?: ReplicaRole,
  ): Promise<void> {
    const gitCommit = await getGitCommit(cwd);

    await this.orchestrator.deploy({
      cwd,
      skipBuild,
      gitCommit,
      releaseId,
      fleetRole,
    });
  }
}

async function getGitCommit(cwd: string): Promise<string | undefined> {
  try {
    const result = await execa('git', ['rev-parse', '--short', 'HEAD'], { cwd });
    return result.stdout.trim();
  } catch {
    return undefined;
  }
}
