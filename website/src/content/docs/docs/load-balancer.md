---
title: Load balancer
description: A fleet sits behind a load balancer. ShipNode can run one for you with Caddy, or you can bring your own.
---

When an app's `on` target names more than one host, it becomes a **fleet** — the same app on N servers, deployed by rolling through the replicas one at a time. The replicas sit behind a load balancer. ShipNode can run one for you with Caddy, or you can provision your own: Hetzner, DigitalOcean, an ALB, an nginx box someone else runs.

## Let ShipNode run it

Add `.balancer()` to the fleet and ShipNode sets up a Caddy load balancer on deploy. There is nothing to provision.

```ts
import { backend, defineConfig, fleet, server } from '@devalade/shipnode';

const web = fleet('web')
  .add(server('203.0.113.10').privateAddress('10.0.0.1'))
  .add(server('203.0.113.11').privateAddress('10.0.0.2'))
  .balancer();

export default defineConfig([
  backend('api').on(web).domain('api.example.com').healthCheck('/health'),
]);
```

Point the DNS for `api.example.com` at the balancer server, then run `shipnode deploy`.

- **Where it runs.** `.balancer()` uses the fleet's first server. `.balancer(server('203.0.113.20'))` uses a dedicated one, which does not have to be listed anywhere else.
- **TLS.** The balancer gets the certificate. Replicas serve plain HTTP on port 8480.
- **Health.** With a health check path, Caddy probes each replica every 2 seconds and stops sending it traffic when it fails. A request that hits a dead replica is retried on another one.
- **Firewall.** `shipnode harden` opens port 8480 on each replica to the balancer only, and deploy adds that rule itself on a replica that is already hardened. Run `shipnode harden` on a fleet that has no firewall yet, or the replicas can be reached directly over plain HTTP.
- **Setup.** Run `shipnode setup` after adding a dedicated balancer server, so Caddy is installed there.
- **Private addresses.** Traffic between the balancer and the replicas is plain HTTP. Give the servers a `.privateAddress()` so it stays on your private network.
- **What you see.** `shipnode plan` prints the balancer site before anything changes, and `shipnode status` shows the balancer next to the replicas.

The app needs a `.domain()` and the fleet needs two or more servers. Both are reported when the config loads.

One balancer is a single point of failure: if its server is down, the app is unreachable even when the replicas are healthy. For higher availability, leave `.balancer()` out and use a provider load balancer as described below.

## Several copies on one server

A Node.js process uses one CPU core. `.instances(n)` runs `n` copies of a backend on each server, so a 4-core server can do four times the work.

```ts
import { backend, defineConfig, server } from '@devalade/shipnode';

export default defineConfig([
  server('203.0.113.10'),
  backend('api').port(3000).instances(4).domain('api.example.com').healthCheck('/health'),
]);
```

- The copies listen on consecutive ports: 3000, 3001, 3002, 3003. Your app must listen on `process.env.PORT`.
- Caddy on the server balances across them, retries another copy when one refuses a connection, and leaves a failed copy alone for 10 seconds.
- Deploy checks every copy before it calls the release healthy.
- It combines with a fleet: `.instances(4)` on three servers is twelve copies.
- With the `watt` runtime, `.instances(n)` is the number of worker threads on one port instead.

To use every core without typing the number, write `.instances('max')`. ShipNode counts the cores of each server when it deploys, so servers of different sizes each get the right number, up to 64.

## Replicas from a pool

By default an app runs on every server of its fleet. `.replicas(n)` makes the fleet a pool and lets ShipNode pick `n` servers for the app.

```ts
import { backend, defineConfig, fleet, server } from '@devalade/shipnode';

const pool = fleet('pool')
  .add(server('203.0.113.10'), server('203.0.113.11'), server('203.0.113.12'), server('203.0.113.13'))
  .balancer();

export default defineConfig([
  backend('api').on(pool).replicas(2).domain('api.example.com'),
  backend('admin').on(pool).replicas(2).domain('admin.example.com'),
]);
```

- The pick depends only on the app name and the server names, so it is the same on every machine and every run.
- Different apps spread across the pool. Raising `n` only adds servers, and changing the pool moves as few replicas as possible.
- `shipnode graph` and `shipnode plan` show which servers were chosen.
- When the pick changes, the copy on a server that is no longer chosen keeps running. Remove it with [`shipnode prune`](/docs/commands/prune/).

## Servers created for you

With `.provider(hetzner({...}))` on the fleet, the replica count on the app decides how many servers exist. [`shipnode scale`](/docs/commands/scale/) creates or deletes them.

```ts
import { backend, defineConfig, fleet, hetzner } from '@devalade/shipnode';

const web = fleet('web')
  .provider(hetzner({ type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'] }))
  .balancer();

export default defineConfig([
  backend('api').on(web).replicas(4).instances(2).domain('api.example.com'),
]);
```

That is four servers with two copies of the app on each, behind one address. Before the first `shipnode scale`, the fleet has no servers and every other command says so.

## A count that follows the load

Replace `.replicas(4)` with limits, and [`shipnode autoscale`](/docs/commands/autoscale/) moves the number of servers between them. Run it on a schedule.

```ts
import { backend, defineConfig, fleet, hetzner } from '@devalade/shipnode';

const web = fleet('web')
  .provider(hetzner({ type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'] }))
  .balancer();

export default defineConfig([
  backend('api').on(web).autoscale({ min: 2, max: 6, load: 70 }).domain('api.example.com'),
]);
```

## A minimum that guards the roll

`.minReplicas(n)` on a fleet makes deploy check the other replicas before it touches one.

```ts
import { backend, defineConfig, fleet, server } from '@devalade/shipnode';

const web = fleet('web')
  .add(server('203.0.113.10'), server('203.0.113.11'), server('203.0.113.12'))
  .minReplicas(2)
  .balancer();

export default defineConfig([
  backend('api').on(web).domain('api.example.com').healthCheck('/health'),
]);
```

- Deploy refuses to touch a healthy replica when fewer than `n` other replicas are healthy. The roll stops there and says which replicas are down.
- A replica that is already unhealthy can always be deployed, so a first deploy and a repair both go through.
- `n` must be lower than the number of replicas, because a roll takes one replica at a time. `minReplicas(2)` on two servers is reported when the config loads.
- `shipnode deploy --ignore-min-replicas` skips the check, for when the deploy is the fix.
- The check runs only during a deploy. Nothing watches the fleet between deploys. A scheduled [`shipnode autoscale`](/docs/commands/autoscale/) can replace a dead server with `replaceAfter`.

## Bring your own

Without `.balancer()`, the replicas sit behind a load balancer you provision. Everything from here on describes that setup.

## The whole integration

There is exactly one contract between your load balancer and shipnode, and you configure both halves in ordinary places:

1. **LB targets:** each replica's host, on the fleet port (80).
2. **LB health check:** your app's **own** health path (e.g. `/health`), over HTTP.
3. **TLS:** terminates at the load balancer. Replicas serve plain HTTP and never request a certificate — five replicas asking for one name would race Let's Encrypt.

Point your fleet app's DNS at the load balancer and give the app a `.domain()` — your LB forwards the client's `Host` header, so each replica has to recognise it. Shipnode configures the replica to answer on every interface on port 80 (which is what the LB's health check dials) and on the domain (for forwarded traffic), over plain HTTP.

## Why there is nothing else to configure

Blue-green is enabled automatically for fleet backends: a replica boots the new release on its idle colour, health-checks it, and only then does Caddy's upstream flip. The flip is graceful — port 80 never closes, in-flight requests drain — and a failed health check leaves the old colour serving untouched.

That means the load balancer's health check of your app stays `200` for the entire roll, including a failed roll: the replica that failed keeps serving its previous release, healthy, while the roll stops and reports the skew. Nothing is ever restarted in place while it serves traffic, so there is no drain step, no readiness endpoint, and no timing number to match to your load balancer. ADR-0008 records why the old drain machinery went away.

## Verify it once

The one thing worth doing before your first production roll is confirming the LB actually routes the way you think. While a deploy runs, curl the domain in a loop and expect zero non-200s:

```bash
while true; do
  code=$(curl -s -o /dev/null -w '%{http_code}' https://api.example.com)
  [ "$code" != 200 ] && echo "$(date +%T) $code"
  sleep 0.2
done
```

- Non-200s during the roll mean the load balancer is sending traffic to a replica that cannot serve it — check that its health check dials port 80 on each replica's host and that the app's health path answers there.
- A replica never entering rotation means the LB is dialing an address or port the replica is not serving.

## When a roll fails

A roll that fails partway reports it: replicas already updated keep serving the new release, untouched ones keep serving the old, and the failed replica stays on its previous release — healthy, serving, and inspectable. `shipnode status` compares replicas and names exactly which host is on which release:

```bash
shipnode status
```

Redeploy to converge the fleet. See [ADR-0007](https://github.com/devalade/shipnode/blob/main/docs/adr/0007-fleet-replication.md) and [ADR-0008](https://github.com/devalade/shipnode/blob/main/docs/adr/0008-reactive-health.md) for the design and its limits.
