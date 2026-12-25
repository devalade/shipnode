# 0039. The instance count changes without a reload

Date: 2026-12-25

## Context

After ADR 0036 to 0038 a deploy that changed the number of instances was the most common reason left to reload Caddy: the site listed the ports of each colour, so another count meant another site. ADR 0038 made that reload safe, but it takes 2.5 seconds longer and makes some requests wait about a second. The maintainer asked whether a better architecture exists, and said "Go" to two ideas: no reload for instance changes, and a socket owned by systemd in place of the firewall rule.

## Decision

**Instance slots.** A blue-green site holds one proxy block per instance count, from 2 to 8, for each colour. A marker file per colour says how many copies it runs: `/etc/caddy/shipnode-live/<app>.<colour>.<count>`. No file means one copy on the colour's first port. Caddy reads the marker on every request, like the colour marker of ADR 0036.

- A deploy writes the count marker of the colour it is about to switch to, while that colour gets no traffic, then moves the colour marker.
- A rollback to a release that kept running leaves its count marker alone, so it is served with the count it runs, even if the config says another.
- An app with more than 8 instances gets a site with blocks up to its count. Going above 8, or back from above 8, changes the site and reloads Caddy once, drained as in ADR 0038.
- Only blue-green backends have slots. A `recreate` backend restarts in place and still gets a site with its ports.

**The firewall rule stays.** A socket owned by systemd was tried and is not used. See below.

## Measured

Hetzner CPX22, Caddy 2.11.9, HTTPS, 500 POST requests per second to `/db` over HTTP/1.1 keep-alive, one command per 75 second run.

| Under load | Reloads | Answered | Lost | Slowest |
|---|---|---|---|---|
| `deploy`, instances 2 to 1 | 0 | 37,500 | 0 | 0.08 s |
| `deploy`, instances 1 to 2 | 0 | 37,500 | 0 | 0.21 s |
| `deploy`, instances 2 to 4 | 0 | 37,499 | 0 | 0.26 s |
| `deploy`, instances 4 to 1 | 0 | 37,500 | 0 | 0.08 s |
| `rollback` from 1 instance to a running release with 3 | 0 | 37,500 | 0 | 0.19 s |

Requests still in flight when a run ended are not counted (2 to 8 per run). After the rollback, open connections were spread over the three ports (26, 22, 23).

**Socket owned by systemd.** Caddy was given port 443 as an inherited socket (`caddy.socket`, `bind fd/3`), so the old and the new config accept from one queue. Same load, 3 reloads per 60 second run, no firewall rule:

| Sockets | Reload | Runs | Lost |
|---|---|---|---|
| Caddy's own | plain | 2 | 3, 3 |
| Caddy's own | drain | 2 | 5, 5 |
| systemd's | plain | 2 | 2, 4 |
| systemd's | drain | 3 | 2, 1, 1 |

The shared socket removed the connection resets but not the connections closed before their answer. Drain and hold lost 0 in 18 reloads (ADR 0038), so the firewall rule is kept and socket activation is not adopted. It would also have changed the Caddy unit and every site on every server.

## Consequences

- Reloads that remain: the first deploy after upgrading, a new app, a change of domain or Caddy snippets, and an instance count above 8.
- The first deploy after this change rewrites each blue-green site, so it reloads once. Until the next deploy a colour that kept running with several instances is served on its first port only.
- A site is longer: about 150 more lines per blue-green backend.
- Each request checks up to 7 more marker files per colour. Not measurable in the runs above (p99 3 to 5 ms).
- Count markers of a stopped colour stay on disk until that colour is used again. They are harmless: the marker is rewritten before the colour gets traffic.
