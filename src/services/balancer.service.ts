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
    await executor.execOrThrow(
      `SUDO=""; [ "$EUID" -ne 0 ] && SUDO="sudo"; ` +
      `$SUDO caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`,
    );
    await caddy.reload();
  } finally {
    close();
  }
}
