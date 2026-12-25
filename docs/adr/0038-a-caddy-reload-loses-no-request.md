# 0038. A Caddy reload loses no request

Date: 2026-12-25

## Context

ADR 0036 and 0037 removed the reload from deploys, rollbacks and autoscale. Caddy is still reloaded when a site file changes: a new domain, a different instance count, Caddy snippets, a higher autoscale maximum, a new app on the server. Measured on Hetzner (500 POST requests per second over HTTPS, HTTP/1.1 keep-alive), one plain reload lost about 3 requests. The maintainer asked for these reloads, the first deploy after upgrading, and the rollback health check to be fixed.

Two things lose requests in a reload:

1. Caddy closes idle keep-alive connections of the old config. A request sent on one at that instant gets no answer.
2. A connection opened in the few milliseconds where the old and the new config both run can be accepted by the old one and cut when it stops.

## Decision

**Every reload ShipNode does is: drain, hold, reload.**

- **Drain.** Every site starts with a matcher on the file `/etc/caddy/shipnode-live/reloading`. While it exists, each HTTP/1.1 response carries `Connection: close`. ShipNode creates the file and waits 2 seconds, so clients reconnect between requests and no busy connection is idle on the old config. HTTP/2 is left alone: Caddy already tells those clients to move.
- **Hold.** A firewall rule (`iptables`, top of `INPUT`) drops new connection attempts (SYN) to the ports Caddy listens on publicly. The client's system sends the SYN again about 1 second later, after the swap, and it reaches the new config. Caddy's admin port on localhost is not held.
- **Reload**, then the rule and the file are removed. The hold lasts about 0.3 seconds plus the reload.

A timer started before the rule removes it after 8 seconds whatever happens, so a dropped SSH session cannot leave the ports closed.

Without `iptables` on the server the reload is done plainly: draining alone was measured and loses as many requests as a plain reload over HTTPS, because every request then opens a connection and more of them fall in the swap.

**Rollback checks a running release before switching to it.** With `blueGreenRetention('rollback')` the previous colour is still running, and `rollback` used to trust PM2's "online". It now asks its health path over HTTP on every instance port (5 second timeout, no startup wait). If it does not answer, traffic stays where it is and the command fails. A colour that had to be started again was already checked.

## Measured

Hetzner CPX22, Caddy 2.11.9, HTTPS, 500 POST requests per second to `/db` over HTTP/1.1 keep-alive.

| Under load | Reloads | Answered | Lost | Slowest |
|---|---|---|---|---|
| Plain reload, 3 per run (2 runs) | 6 | 59,980 | 19 | |
| Drain only, 3 per run (2 runs) | 6 | 59,990 | 10 | |
| Drain and hold, 3 per run (6 runs) | 18 | 179,998 | 0 | 1.19 s |
| `deploy` changing instances 1 to 2 | 1 | 37,500 | 0 | 1.29 s |
| `deploy` changing instances 2 to 1 | 1 | 37,500 | 0 | 1.24 s |
| `rollback` to a healthy running release | 0 | 37,500 | 0 | 0.21 s |
| First `deploy` from an old-format site (2 runs) | 1 each | 74,993 | 7 | |

Requests still in flight when a run ended are not counted. A second client (Node.js, 50 keep-alive connections) saw 0 failures in 32,061 requests across 8 drain-and-hold reloads. curl over HTTP/2 got 3,600 of 3,600 across 3 reloads.

Rollback with the previous release frozen (`kill -STOP`): refused after 25 seconds, traffic stayed, the site kept answering.

## Consequences

- **The first deploy after upgrading still loses a few requests under load (5 and 2 in two runs).** The site file Caddy is running then has no drain lines, and nothing outside Caddy can make it close connections cleanly. It happens once per server. Upgrade at a quiet time.
- A reload takes about 2.5 seconds longer.
- Connections opened during the hold wait about 1 second. Nothing else is slower.
- ShipNode adds and removes one `iptables` rule (comment `shipnode-reload`) during a reload. It sits above `ufw`'s rules and is gone within 8 seconds at most.
- A client whose keep-alive connection sat idle for the whole 2 seconds and sends at the exact instant of the swap can still lose that request. Not seen in the tests.
- `oha` over HTTP/2 reports failed requests on every reload, with or without this change. curl does not; `oha` does not follow Caddy's notice to reconnect.
- Later: a change of instance count no longer reloads Caddy at all (ADR 0039).
