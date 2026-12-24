# 0037. Servers join and leave the balancer without a reload

Date: 2026-12-24

## Context

ADR 0036 stopped deploys from reloading Caddy. One reload was left: the balancer's site listed its replicas by address, so `scale` and `autoscale` rewrote it and reloaded Caddy whenever a server was added or removed. A reload closes idle client connections, and a request sent on one at that instant is lost. The autoscale benchmark lost 3 requests this way. The maintainer asked for that to be fixed.

## Decision

**Slots.** The balancer's site names fixed slots instead of addresses: `shipnode-<app>-1` to `shipnode-<app>-N`. N is the number of replicas, or the autoscale maximum when that is higher. A block in the balancer server's `/etc/hosts` maps each slot to a replica, or to `255.255.255.255` when it is empty. The kernel refuses a connection to that address at once, so an empty slot fails its health check and gets no traffic.

- A server joins: its address is written into a free slot. Caddy resolves the name again, the health check passes, traffic arrives. No reload.
- A replica keeps its slot when others come and go.
- Hetzner's image rebuilds `/etc/hosts` from a template at boot, so the same block is written to `/etc/cloud/templates/hosts.debian.tmpl`.

**Drain.** A replica behind the balancer answers 503 on the health path while `/etc/caddy/shipnode-live/draining` exists, and serves everything else as usual. Before a server is deleted, `scale` creates that file on it and waits 16 seconds: 6 for the balancer's health check (every 2 s) to stop choosing it, 10 for requests in flight. Then its slot is emptied and the server is deleted. A server that cannot be reached is not waited for.

Slots are used only when the balancer checks health itself (the health check is on and `strict` is not false). Without it an empty slot would receive traffic, so such an app keeps the list of addresses and the reload.

## Measured

Hetzner, 2 servers growing to 3 and back, 100 POST requests per second to `/work` over HTTP/1.1 keep-alive.

| Step under load | Balancer reloads | Answered | Lost |
|---|---|---|---|
| `scale` adds a third server (9 minute run) | 0 | 53,999 | 0 |
| `autoscale` removes it (200 second run) | 0 | 19,999 | 0 |

The balancer server was rebooted afterwards: the slots were still in `/etc/hosts` and the site answered.

## Consequences

- An empty slot fails a health check every 2 seconds, and Caddy logs each one.
- Raising the autoscale maximum or the replica count past the number of slots changes the site, and that one change reloads Caddy.
- Reloads that remain: the first deploy after upgrading, and a change of domain, instance count or Caddy snippets.
- Only the Debian cloud template is handled. A provider image that rebuilds `/etc/hosts` another way would lose the block on reboot; the next `scale`, `autoscale` or `deploy` writes it again.
