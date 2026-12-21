# A Caddy load balancer ShipNode manages

## Context

A fleet rolls an app across several servers, but ADR 0007 left the load balancer to the user: provision one at a provider, point it at each replica on port 80, terminate TLS there. That is the last piece of a multi-server deploy a user has to build by hand. ADR 0007 listed "an edge Caddy node" as a possible later addition. The owner wants ShipNode to feel closer to an orchestrator, with replicas it manages behind an entry point it manages.

## Decision

A fleet can carry a balancer that ShipNode configures. It is opt-in for now.

```ts
const web = fleet('web').add(server('1.2.3.4'), server('1.2.3.5')).balancer();

export default defineConfig([backend('api').on(web).domain('api.example.com')]);
```

- **`fleet.balancer()`** puts the balancer on the fleet's first server. **`fleet.balancer(server)`** puts it on a dedicated server. Without the call, nothing changes: you bring your own load balancer, as in ADR 0007.
- **What it is.** One Caddy site per app, named after the app's domain, on the balancer server. It terminates TLS (Caddy gets the certificate), proxies to every replica, retries another replica when one refuses a connection, and stops sending traffic to a replica that fails.
- **Health.** When the app has a health check path, Caddy probes it on each replica every 2 seconds. Without one, only passive checks apply: a replica that fails a connection is skipped for 10 seconds.
- **Replica port.** Replicas of a balanced app serve on port **8480**, bound to the app's domain, instead of port 80. The balancer may share a server with a replica, and on port 80 the replica's plain-HTTP site for the domain would shadow the balancer's HTTP-to-HTTPS redirect.
- **Addresses.** The balancer reaches a replica on `127.0.0.1` when they share a server, otherwise on the replica's `privateAddress`, else its SSH host. Traffic between balancer and replicas is plain HTTP, so private addresses are recommended.
- **Firewall.** `fleetFirewallRules` opens 8480 on each replica to the balancer's address only. `shipnode harden` applies it, and deploy adds the same rule on a replica whose firewall is already active, so a hardened fleet does not need a second `harden`. Deploy never turns a firewall on: without one, port 8480 is reachable by anyone who can reach the replica.
- **Setup.** `shipnode setup` installs Caddy on a server that only hosts a balancer.
- **Deploy.** After a fleet app is rolled, deploy writes the balancer site and reloads Caddy on the balancer server. It also does so when a roll stops partway, because every replica is still serving one release or the other.
- **Requirements.** A balanced app needs a `.domain()`. The app must run on a fleet. Both are reported as config errors.
- **DNS.** The domain points at the balancer server only.

## Consequences

One balancer is a single point of failure: if its server is down, the app is unreachable even with healthy replicas. That is the trade for zero setup. A managed provider load balancer in front of replicas on port 80 remains supported by not calling `.balancer()`.

## Not in this decision

A minimum healthy replica count that guards a roll, several balancers, and making the balancer the default for fleets. Each builds on this.

## Verified

The generated replica and balancer sites were run on Caddy 2 in containers: HTTPS through a balancer that shares a server with one replica, the HTTP redirect, no failed request when a replica is stopped, and the replica rejoining after a restart. A full `shipnode deploy` of a balanced fleet on real servers has not been run yet.
