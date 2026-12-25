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
  return upstreamsFor(basePort, webInstances(app), indent);
}

function upstreamsFor(basePort: number, instances: number, indent: string): string {
  const ports = instancePorts(basePort, instances);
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
 * A blue-green site is written for every instance count up to this one, so a
 * change of count below it leaves the site as it is (ADR-0039).
 */
export const INSTANCE_SLOTS = 8;

/** How many instance counts an app's blue-green site covers. */
export function instanceSlots(app: ShipnodeApp): number {
  return Math.max(INSTANCE_SLOTS, webInstances(app));
}

/**
 * The file that says a colour runs `instances` copies. No such file means one
 * copy, on the colour's first port.
 */
export function instancesMarker(app: ShipnodeApp, colour: 'blue' | 'green', instances: number): string {
  return `${CADDY_LIVE_DIR}/${app.name}.${colour}.${instances}`;
}

/**
 * The proxy of one colour, for whatever number of copies it runs.
 *
 * The site holds one block per count and picks by marker file on each request,
 * like the colour itself. A deploy that changes the count then writes a marker
 * for the colour it is about to switch to, and Caddy is not reloaded.
 */
function colourUpstreams(app: ShipnodeApp, colour: 'blue' | 'green', basePort: number, indent: string): string {
  const inner = `${indent}    `;
  const lines: string[] = [];
  for (let count = 2; count <= instanceSlots(app); count += 1) {
    lines.push(
      `${indent}@${colour}-${count} file {`,
      `${inner}root ${CADDY_LIVE_DIR}`,
      `${inner}try_files /${app.name}.${colour}.${count}`,
      `${indent}}`,
      `${indent}handle @${colour}-${count} {`,
      upstreamsFor(basePort, count, inner),
      `${indent}}`,
    );
  }
  lines.push(`${indent}handle {`, upstreamsFor(basePort, 1, inner), `${indent}}`);
  return lines.join('\n');
}

/** Exists while Caddy is about to reload: every site then closes each HTTP/1.1 connection after its response. */
export const RELOADING_MARKER = `${CADDY_LIVE_DIR}/reloading`;

/** How long connections get to move off before the reload. */
export const RELOAD_DRAIN_SECONDS = 2;

/**
 * Lines every site starts with, so a reload loses no request (ADR-0038).
 *
 * A reload closes idle keep-alive connections, and a request sent at that
 * instant is lost. While the marker exists each HTTP/1.1 response says
 * `Connection: close`, so clients reconnect between requests and none is idle
 * on the old config when it stops. HTTP/2 is left alone: it is told to move by
 * the server itself (GOAWAY).
 */
export function reloadDrain(indent = '    '): string {
  const inner = `${indent}    `;
  return [
    `${indent}@reloading {`,
    `${inner}file {`,
    `${inner}    root ${CADDY_LIVE_DIR}`,
    `${inner}    try_files /reloading`,
    `${inner}}`,
    `${inner}protocol http/1.1`,
    `${indent}}`,
    `${indent}header @reloading Connection close`,
    '',
  ].join('\n');
}

/** The firewall rule that holds new connections back is lifted after this long, whatever happens to the session. */
const RELOAD_HOLD_LIMIT_SECONDS = 8;

/**
 * Reloads Caddy without losing a request (ADR-0038). Expects `$SUDO` to be set.
 *
 * 1. Drain: the marker makes every site close HTTP/1.1 connections after each
 *    response, for `RELOAD_DRAIN_SECONDS`.
 * 2. Hold: a firewall rule drops new connection attempts (SYN) to Caddy's
 *    public ports. A connection opened while Caddy swaps configs is cut by the
 *    old one; a dropped SYN is sent again by the client about a second later
 *    and reaches the new config instead.
 * 3. Reload, then lift the hold and remove the marker.
 *
 * Draining without the hold loses as many requests as a plain reload, so
 * without `iptables` the reload is done plainly. A detached timer lifts the
 * hold too, in case this session dies between steps 2 and 3.
 */
export function reloadCaddyCommand(): string {
  const rule = '-p tcp --syn -m multiport --dports $ports -m comment --comment shipnode-reload -j DROP';
  const lift =
    `while $SUDO iptables -D INPUT ${rule} 2>/dev/null; do :; done; ` +
    `while $SUDO ip6tables -D INPUT ${rule} 2>/dev/null; do :; done`;
  const ports =
    `$SUDO ss -Hltnp 2>/dev/null | grep '"caddy"' | awk '{print $4}' | ` +
    `grep -v -e '^127[.]' -e '^\\[::1\\]' | sed 's/.*://' | sort -u | paste -sd, -`;
  return (
    `held=""; ports=$(${ports}); ` +
    `if pgrep -x caddy >/dev/null && command -v iptables >/dev/null && [ -n "$ports" ]; then ` +
    `$SUDO mkdir -p ${CADDY_LIVE_DIR} && $SUDO touch ${RELOADING_MARKER} && sleep ${RELOAD_DRAIN_SECONDS}; ` +
    `$SUDO setsid sh -c "sleep ${RELOAD_HOLD_LIMIT_SECONDS}; ` +
    `while iptables -D INPUT ${rule} 2>/dev/null; do :; done; ` +
    `while ip6tables -D INPUT ${rule} 2>/dev/null; do :; done" >/dev/null 2>&1 & ` +
    `held=1; $SUDO iptables -I INPUT 1 ${rule}; $SUDO ip6tables -I INPUT 1 ${rule} 2>/dev/null; ` +
    `sleep 0.3; fi; ` +
    `$SUDO systemctl reload caddy; reloaded=$?; ` +
    `if [ -n "$held" ]; then ${lift}; fi; ` +
    `$SUDO rm -f ${RELOADING_MARKER}; ` +
    `[ "$reloaded" -eq 0 ]`
  );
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
    colourUpstreams(app, 'green', upstream.green, inner),
    `${indent}}`,
    `${indent}handle {`,
    colourUpstreams(app, 'blue', upstream.blue, inner),
    `${indent}}`,
  ].join('\n');
}

export function generateBackendCaddyfile(app: ShipnodeApp, port: number | ColourPorts): string {
  const append = renderCaddyAppend(app);
  return `${siteAddress(app)} {
${reloadDrain()}${backendProxy(app, port)}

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

  const drain = options.balanced === true && balancerChecksHealth(app)
    ? `    @draining {
        file {
            root ${CADDY_LIVE_DIR}
            try_files /draining
        }
        path ${app.healthCheck.path}
    }
    handle @draining {
        respond 503
    }
`
    : '';

  return `${address} {
${reloadDrain()}${drain}    handle {
${body}
    }

    encode gzip

    log {
        output file /var/log/caddy/${app.name}.log
    }
${append}}`;
}

/** The file whose presence makes a replica fail the balancer's health check, so it gets no new requests. */
export const DRAINING_MARKER = `${CADDY_LIVE_DIR}/draining`;

/** An address no connection can be opened to: the kernel refuses it at once. An empty slot points here. */
export const EMPTY_SLOT_ADDRESS = '255.255.255.255';

/** True when the balancer checks each replica's health itself, which slots need. */
function balancerChecksHealth(app: ShipnodeApp): boolean {
  return app.healthCheck.enabled === true && app.healthCheck.strict !== false;
}

/**
 * How many upstream slots an app's balancer has, or undefined when it lists
 * its replicas directly.
 *
 * A slot is a fixed host name in the balancer's site, mapped to a replica (or
 * to nothing) in /etc/hosts. Adding or removing a server then changes the
 * hosts file, not the site, so Caddy is not reloaded and no connection is
 * closed (ADR-0037). An empty slot fails its health check and gets no traffic,
 * which is why slots need the health check.
 */
export function balancerSlots(config: ShipnodeConfig, app: ShipnodeApp): number | undefined {
  if (!balancerChecksHealth(app)) {
    return undefined;
  }
  return Math.max(fleetReplicas(config, app).length, app.autoscale?.max ?? 0);
}

/** The host name of slot `index` (from 1) of an app's balancer. */
export function slotHost(app: ShipnodeApp, index: number): string {
  return `shipnode-${app.name}-${index}`;
}

/**
 * Put `addresses` into `slots` slots. A replica already in a slot stays there,
 * so its connections are left alone; a new one takes the lowest free slot.
 * `current` is what the hosts file holds now: one address or null per slot.
 */
export function assignSlots(current: (string | null)[], addresses: string[], slots: number): (string | null)[] {
  const wanted = new Set(addresses);
  const next: (string | null)[] = [];
  for (let index = 0; index < slots; index += 1) {
    const held = current[index] ?? null;
    next.push(held !== null && wanted.has(held) && !next.includes(held) ? held : null);
  }
  for (const address of addresses) {
    if (!next.includes(address)) {
      const free = next.indexOf(null);
      if (free === -1) {
        throw new Error(`The balancer has ${slots} slots but ${addresses.length} replicas`);
      }
      next[free] = address;
    }
  }
  return next;
}

/** Seconds for the balancer's health check (every 2 s) to see a draining replica and stop choosing it. */
const DRAIN_NOTICE_SECONDS = 6;

/**
 * Shell, run on a replica about to be deleted: fail the balancer's health
 * check so it gets no new requests, then wait for the ones in flight.
 */
export function drainReplicaCommand(inFlightSeconds: number): string {
  return (
    `SUDO=""; [ "$EUID" -ne 0 ] && SUDO="sudo"; ` +
    `$SUDO mkdir -p ${CADDY_LIVE_DIR} && $SUDO touch ${DRAINING_MARKER} && sleep ${DRAIN_NOTICE_SECONDS + inFlightSeconds}`
  );
}

const hostsBegin = (app: ShipnodeApp): string => `# shipnode-balancer ${app.name} begin`;
const hostsEnd = (app: ShipnodeApp): string => `# shipnode-balancer ${app.name} end`;

/** The slot addresses in the hosts block printed by `readSlotsCommand`. */
export function parseSlots(app: ShipnodeApp, block: string, slots: number): (string | null)[] {
  const found: (string | null)[] = Array.from({ length: slots }, () => null);
  for (const line of block.split('\n')) {
    const [address, name] = line.trim().split(/\s+/);
    const index = name?.startsWith(`shipnode-${app.name}-`) === true ? Number(name.slice(`shipnode-${app.name}-`.length)) : Number.NaN;
    if (address !== undefined && Number.isInteger(index) && index >= 1 && index <= slots && address !== EMPTY_SLOT_ADDRESS) {
      found[index - 1] = address;
    }
  }
  return found;
}

export function readSlotsCommand(app: ShipnodeApp): string {
  return `sed -n '/^${hostsBegin(app)}$/,/^${hostsEnd(app)}$/p' /etc/hosts`;
}

/**
 * Shell that rewrites the app's block in /etc/hosts. The file is written in
 * place, so Caddy sees the change on its next lookup. Cloud images rebuild
 * /etc/hosts from a template at boot, so the template gets the same block.
 */
export function writeSlotsCommand(app: ShipnodeApp, assigned: (string | null)[]): string {
  const lines = [
    hostsBegin(app),
    ...assigned.map((address, index) => `${address ?? EMPTY_SLOT_ADDRESS} ${slotHost(app, index + 1)}`),
    hostsEnd(app),
  ];
  const block = lines.map((line) => `'${line}'`).join(' ');
  return (
    `SUDO=""; [ "$EUID" -ne 0 ] && SUDO="sudo"; ` +
    `for f in /etc/hosts /etc/cloud/templates/hosts.debian.tmpl; do [ -f "$f" ] || continue; ` +
    `tmp=$(mktemp) && sed '/^${hostsBegin(app)}$/,/^${hostsEnd(app)}$/d' "$f" > "$tmp" && ` +
    `printf '%s\\n' ${block} >> "$tmp" && $SUDO sh -c "cat '$tmp' > '$f'"; rm -f "$tmp"; done`
  );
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
${reloadDrain()}    reverse_proxy ${upstreams.join(' ')} {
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
${reloadDrain()}    root * ${servePath}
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

  /**
   * Writes the balancer's site. With slots it names the slots, so it stays the
   * same when servers come and go; `assignBalancerSlots` maps them to replicas.
   */
  async configureBalancer(app: ShipnodeApp): Promise<void> {
    const slots = balancerSlots(this.config, app);
    const upstreams = slots === undefined
      ? balancerUpstreams(this.config, app)
      : Array.from({ length: slots }, (_, index) => `${slotHost(app, index + 1)}:${BALANCED_FLEET_PORT}`);
    await this.writeSite(
      `${app.name}-balancer`,
      balancerProjectHeader(this.config.project) + generateBalancerCaddyfile(app, upstreams),
    );
  }

  /** Maps the balancer's slots to the replicas the config has now. Nothing without slots. */
  async assignBalancerSlots(app: ShipnodeApp): Promise<void> {
    const slots = balancerSlots(this.config, app);
    if (slots === undefined) {
      return;
    }
    const addresses = balancerUpstreams(this.config, app).map((upstream) => upstream.slice(0, upstream.lastIndexOf(':')).replace(/^\[|\]$/g, ''));
    const current = await this.executor.exec(readSlotsCommand(app), { quiet: true });
    const assigned = assignSlots(parseSlots(app, current.stdout, slots), addresses, slots);
    await this.executor.execOrThrow(writeSlotsCommand(app, assigned));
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

  /** Records how many copies a colour runs, for the site to read. Done while the colour gets no traffic. */
  async setColourInstances(app: ShipnodeApp, color: 'blue' | 'green', instances: number): Promise<void> {
    const set = instances > 1 ? ` && $SUDO touch ${instancesMarker(app, color, instances)}` : '';
    await this.executor.execOrThrow(
      `SUDO=""; [ "$EUID" -ne 0 ] && SUDO="sudo"; $SUDO mkdir -p ${CADDY_LIVE_DIR} && ` +
      `$SUDO rm -f ${CADDY_LIVE_DIR}/${app.name}.${color}.[0-9]*${set}`,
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
    /** How many copies `to` runs now. Leave out when it kept running as it was. */
    instances?: number,
  ): Promise<void> {
    await this.configureBackend(app, ports);
    if (instances !== undefined) {
      await this.setColourInstances(app, to, instances);
    }
    await this.setLiveColour(app, from ?? to);
    await this.reload();
    if (from !== null && from !== to) {
      await this.setLiveColour(app, to);
    }
  }

  /**
   * Reloads Caddy when a site file changed since the last reload, or when it is
   * not running. Connections are drained first, so the reload loses no request.
   */
  async reload(): Promise<void> {
    await this.executor.execOrThrow(
      `SUDO=""; [ "$EUID" -ne 0 ] && SUDO="sudo"; ` +
      `if [ -e ${CADDY_DIRTY_MARKER} ] || ! pgrep -x caddy >/dev/null; then ` +
      `{ ${reloadCaddyCommand()}; } && $SUDO rm -f ${CADDY_DIRTY_MARKER}; fi`,
    );
  }

}
