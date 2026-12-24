import { instancePorts, webInstances } from '../domain/pm2/instances.js';
import type { ShipnodeConfig, ShipnodeApp } from '../shared/types.js';
import type { RemoteExecutor } from '../domain/remote/executor.js';
import { getWebApp } from '../domain/pm2/apps.js';
import { BALANCED_FLEET_PORT, fleetListenPort, fleetReplicas, isFleet } from '../domain/servers.js';
import { hostForUrl } from '../domain/validation/ip.js';
import { balancerProjectHeader } from '../shared/ownership.js';

export function renderCaddyAppend(app: ShipnodeApp): string {
  const append = app.caddy?.append?.trim();
  return append ? `\n\n    ${append.replace(/\n/g, '\n    ')}\n` : '';
}

/**
 * The site address for an app's domain. `caddy.http` serves plain HTTP: TLS
 * terminates in front of the server (Cloudflare's Flexible mode), and a bare
 * domain would make Caddy redirect every proxied request back to HTTPS forever.
 */
export function siteAddress(app: ShipnodeApp): string {
  return app.caddy?.http ? `http://${app.domain}` : `${app.domain}`;
}

/**
 * The `reverse_proxy` block for a backend, indented for its place in the site.
 *
 * One instance is the single upstream it always was. Several instances each
 * listen on their own port (ADR-0021): Caddy spreads requests over them, tries
 * another when one refuses the connection, and leaves a failed one alone for a
 * while. `basePort` is the first port, or the live colour's first port.
 */
export function backendUpstreams(app: ShipnodeApp, basePort: number, indent = '    '): string {
  const ports = instancePorts(basePort, webInstances(app));
  if (ports.length === 1) {
    return `${indent}reverse_proxy localhost:${basePort}`;
  }
  return [
    `${indent}reverse_proxy ${ports.map((port) => `localhost:${port}`).join(' ')} {`,
    `${indent}    lb_policy least_conn`,
    `${indent}    lb_try_duration 5s`,
    `${indent}    fail_duration 10s`,
    `${indent}}`,
  ].join('\n');
}

/** Where the marker files that name each app's live colour are kept. */
export const CADDY_LIVE_DIR = '/etc/caddy/shipnode-live';

/** The two port bases of a blue-green backend. */
export interface ColourPorts {
  blue: number;
  green: number;
}

/** The file whose presence sends an app's traffic to green. Absent means blue. */
export function liveMarker(app: ShipnodeApp): string {
  return `${CADDY_LIVE_DIR}/${app.name}.green`;
}

/**
 * The proxy block of a backend, for one port base or for both colours.
 *
 * With both colours, the site names each one and picks per request by whether
 * the marker file exists. A deploy then moves traffic by creating or removing
 * that file: Caddy is not reloaded, so no client connection is closed and no
 * request is lost in the switch (ADR-0036).
 */
export function backendProxy(app: ShipnodeApp, upstream: number | ColourPorts, indent = '    '): string {
  if (typeof upstream === 'number') {
    return backendUpstreams(app, upstream, indent);
  }
  const inner = `${indent}    `;
  return [
    `${indent}@green file {`,
    `${inner}root ${CADDY_LIVE_DIR}`,
    `${inner}try_files /${app.name}.green`,
    `${indent}}`,
    `${indent}handle @green {`,
    backendUpstreams(app, upstream.green, inner),
    `${indent}}`,
    `${indent}handle {`,
    backendUpstreams(app, upstream.blue, inner),
    `${indent}}`,
  ].join('\n');
}

export function generateBackendCaddyfile(app: ShipnodeApp, port: number | ColourPorts): string {
  const append = renderCaddyAppend(app);
  return `${siteAddress(app)} {
${backendProxy(app, port)}

    encode gzip

    log {
        output file /var/log/caddy/${app.name}.log
    }
${append}}`;
}

/**
 * The site a fleet replica serves.
 *
 * A replica must not claim the app's public domain: every replica would then
 * race the others for a Let's Encrypt certificate on the same name. TLS
 * terminates at the load balancer instead, and the replica serves plain HTTP on
 * every interface — the load balancer's health check dials the replica directly
 * and sends its own address as the Host, which a host-bound site would not
 * match on a NAT'd cloud box.
 *
 * The block also answers the app's domain, because forwarded client traffic
 * carries whatever Host the client asked for. On a single-app replica the
 * hostless address alone would do; listing the domain keeps the host matcher
 * explicit for servers that serve more than one app.
 *
 * `http://` on the domain is load-bearing: without the scheme Caddy would try
 * to provision a certificate for it, which is the ACME race this design exists
 * to avoid.
 */
export function generateFleetCaddyfile(
  app: ShipnodeApp,
  options: {
    /** Port the load balancer connects to. */
    listen: number;
    /** Where traffic goes locally — the blue-green colour's port for a backend. */
    upstream?: number | ColourPorts;
    /** Static root, for a frontend replica. */
    servePath?: string;
    /** Balanced replicas bind only the app's domain, so the balancer owns port 80. */
    balanced?: boolean;
  },
): string {
  const addresses: string[] = [];
  if (!(options.balanced === true && app.domain)) {
    addresses.push(`http://:${options.listen}`);
  }
  if (app.domain) addresses.push(`http://${app.domain}:${options.listen}`);
  const address = addresses.join(', ');
  const append = renderCaddyAppend(app);

  const body = options.servePath
    ? `        root * ${options.servePath}
        file_server

        try_files {path} /index.html`
    : options.upstream === undefined
      ? `        reverse_proxy localhost:${options.upstream}`
      : backendProxy(app, options.upstream, '        ');

  return `${address} {
    handle {
${body}
    }

    encode gzip

    log {
        output file /var/log/caddy/${app.name}.log
    }
${append}}`;
}

/** Upstream addresses the managed balancer proxies to, in replica order. */
export function balancerUpstreams(config: ShipnodeConfig, app: ShipnodeApp): string[] {
  return fleetReplicas(config, app).map((replica) => {
    const balancerServer = app.balancer?.on;
    const address = replica === balancerServer
      ? '127.0.0.1'
      : config.servers[replica]?.privateAddress ?? config.servers[replica]?.host ?? replica;
    return `${hostForUrl(address)}:${BALANCED_FLEET_PORT}`;
  });
}

export function generateBalancerCaddyfile(app: ShipnodeApp, upstreams: string[]): string {
  const append = renderCaddyAppend(app);
  const strictHealth = app.healthCheck.enabled === true && app.healthCheck.strict !== false;
  const health = strictHealth
    ? `        health_uri ${app.healthCheck.path}
        health_interval 2s
        health_timeout 2s
        health_headers {
            Host ${app.domain}
        }
`
    : '';
  return `${siteAddress(app)} {
    reverse_proxy ${upstreams.join(' ')} {
        lb_policy least_conn
        lb_try_duration 5s
        fail_duration 10s
${health}    }

    encode gzip

    log {
        output file /var/log/caddy/${app.name}-balancer.log
    }
${append}}`;
}

export function generateFrontendCaddyfile(app: ShipnodeApp, servePath: string): string {
  const append = renderCaddyAppend(app);
  return `${siteAddress(app)} {
    root * ${servePath}
    file_server

    try_files {path} /index.html

    encode gzip

    log {
        output file /var/log/caddy/${app.name}.log
    }
${append}}`;
}

/** Exists on the server while a written site file is waiting for a reload. */
export const CADDY_DIRTY_MARKER = '/etc/caddy/conf.d/.shipnode-reload-needed';

export class CaddyService {
  constructor(
    private executor: RemoteExecutor,
    private config: ShipnodeConfig,
  ) {}

  async configureAll(): Promise<void> {
    let wrote = false;

    for (const app of this.config.apps) {
      // A fleet replica serves a plain port and never claims the public
      // domain, so it is configured even without one.
      if (!app.domain && !isFleet(this.config, app)) continue;

      if (app.appType === 'backend') {
        // zeroDowntime backends have their upstream flipped by the orchestrator
        // (per-colour port, after the health check) — writing the static port
        // here would point Caddy at the wrong colour.
        if (app.zeroDowntime) continue;
        await this.configureBackend(app);
      } else {
        await this.configureFrontend(app);
      }
      wrote = true;
    }

    // Writing the site file changes nothing until Caddy re-reads it. Only the
    // blue-green path reloaded, and it reloads for its own colour flip — so a
    // frontend and a recreate backend wrote a site that never took effect.
    // Once at the end rather than per app: one reload covers every site written.
    if (wrote) await this.reload();
  }

  /**
   * Writes a site file only when its contents differ, and leaves a marker for
   * `reload()`. A reload closes the idle connections of every client, so a
   * deploy that changes nothing for Caddy must not cause one.
   */
  private async writeSite(fileName: string, contents: string): Promise<void> {
    const escaped = contents.replace(/'/g, "'\"'\"'");
    const file = `/etc/caddy/conf.d/${fileName}.caddy`;
    await this.executor.execOrThrow(
      `SUDO=""; [ "$EUID" -ne 0 ] && SUDO="sudo"; ` +
      `if echo '${escaped}' | $SUDO cmp -s - ${file} 2>/dev/null; then true; else ` +
      `echo '${escaped}' | $SUDO tee ${file} > /dev/null && $SUDO touch ${CADDY_DIRTY_MARKER}; fi`,
    );
  }

  /**
   * Write the Caddy site for a backend. `portOverride` lets blue-green point the
   * upstream at the target colour's port; otherwise the web app's configured
   * port is used. Callers reload Caddy separately (`reload()`) to apply.
   */
  async configureBackend(app: ShipnodeApp, portOverride?: number | ColourPorts): Promise<void> {
    if (!app.pm2) return;

    const webApp = getWebApp({ ...this.config, apps: [app] } as ShipnodeConfig);
    if (!webApp) return;
    const upstream = portOverride ?? webApp.port!;

    if (isFleet(this.config, app)) {
      await this.writeSite(app.name, generateFleetCaddyfile(app, {
        listen: fleetListenPort(app),
        balanced: app.balancer !== undefined,
        upstream,
      }));
      return;
    }

    if (!app.domain) return;
    await this.writeSite(app.name, generateBackendCaddyfile(app, upstream));
  }

  async configureFrontend(app: ShipnodeApp): Promise<void> {
    const servePath = `${this.config.remotePath}/${app.name}/current`;

    if (isFleet(this.config, app)) {
      await this.writeSite(app.name, generateFleetCaddyfile(app, {
        listen: fleetListenPort(app),
        balanced: app.balancer !== undefined,
        servePath,
      }));
      return;
    }

    if (!app.domain) return;
    await this.writeSite(app.name, generateFrontendCaddyfile(app, servePath));
  }

  async configureBalancer(app: ShipnodeApp): Promise<void> {
    await this.writeSite(
      `${app.name}-balancer`,
      balancerProjectHeader(this.config.project) + generateBalancerCaddyfile(app, balancerUpstreams(this.config, app)),
    );
  }

  /**
   * Sends a blue-green backend's traffic to `color`, without a reload: the site
   * written by `configureBackend(app, { blue, green })` reads this marker on
   * every request.
   */
  async setLiveColour(app: ShipnodeApp, color: 'blue' | 'green'): Promise<void> {
    const marker = liveMarker(app);
    const change = color === 'green' ? `$SUDO touch ${marker}` : `$SUDO rm -f ${marker}`;
    await this.executor.execOrThrow(
      `SUDO=""; [ "$EUID" -ne 0 ] && SUDO="sudo"; $SUDO mkdir -p ${CADDY_LIVE_DIR} && ${change}`,
    );
  }

  /**
   * Moves a blue-green backend's traffic from `from` to `to`.
   *
   * The site file is the same on every deploy, so after the first one nothing
   * is reloaded. When the file does change (first deploy, or the first after
   * upgrading from a single-upstream site), the marker is set to the colour
   * serving now before the reload, so the reload itself moves nothing.
   */
  async switchColour(
    app: ShipnodeApp,
    ports: ColourPorts,
    from: 'blue' | 'green' | null,
    to: 'blue' | 'green',
  ): Promise<void> {
    await this.configureBackend(app, ports);
    await this.setLiveColour(app, from ?? to);
    await this.reload();
    if (from !== null && from !== to) {
      await this.setLiveColour(app, to);
    }
  }

  /** Reloads Caddy when a site file changed since the last reload, or when it is not running. */
  async reload(): Promise<void> {
    await this.executor.execOrThrow(
      `SUDO=""; [ "$EUID" -ne 0 ] && SUDO="sudo"; ` +
      `if [ -e ${CADDY_DIRTY_MARKER} ] || ! pgrep -x caddy >/dev/null; then ` +
      `$SUDO systemctl reload caddy && $SUDO rm -f ${CADDY_DIRTY_MARKER}; fi`,
    );
  }

}
