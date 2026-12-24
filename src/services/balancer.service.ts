import type { RemoteExecutor } from '../domain/remote/executor.js';
import type { ShipnodeApp, ShipnodeConfig, SshConfig } from '../shared/types.js';
import { CaddyService } from './caddy.service.js';

export async function applyBalancer(
  config: ShipnodeConfig,
  app: ShipnodeApp,
  connect: (ssh: SshConfig) => Promise<{ executor: RemoteExecutor; close: () => void }>,
): Promise<void> {
  if (app.balancer === undefined) {
    return;
  }

  const serverName = app.balancer.on;
  const ssh = config.servers[serverName];
  if (ssh === undefined) {
    throw new Error(`App '${app.name}' has its balancer on unknown server '${serverName}'`);
  }

  const { executor, close } = await connect(ssh);
  try {
    const caddy = new CaddyService(executor, config);
    await caddy.configureBalancer(app);
    // Before the reload, so every slot name resolves when the site is loaded.
    await caddy.assignBalancerSlots(app);
    // As the caddy user, not root: validating opens every log file the config
    // names, and a new site's log created by root (mode 600) cannot be opened
    // by the service, so the reload that follows fails with "permission denied".
    await executor.execOrThrow(
      `sudo -u caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`,
    );
    await caddy.reload();
  } finally {
    close();
  }
}
