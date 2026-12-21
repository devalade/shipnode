# `shipnode scale`: fleets that ShipNode grows and shrinks on Hetzner

## Context

A fleet is a fixed list of servers written in the config. The owner wants to get closer to an orchestrator: add machines when more are needed. Their servers are on Hetzner Cloud. ADR 0007 said ShipNode uses no provider APIs and no credentials; this decision reverses that for one provider, as an opt-in.

## Decision

### A fleet can be provided by Hetzner

```ts
const web = fleet('web')
  .hetzner({ type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'], network: 'internal' })
  .balancer()
  .minReplicas(1);

export default defineConfig([backend('api').on(web).replicas(4).domain('api.example.com')]);
```

- `type`, `location` and `sshKeys` are required. There is no built-in default for the server type or location, because Hetzner changes its line-up and a wrong default costs money. `image` defaults to `ubuntu-24.04`. `network` is optional: the name of an existing Hetzner network; servers join it and use their private address between each other.
- `sshKeys` are names of keys already uploaded to the Hetzner project. Without one Hetzner would e-mail a root password, which ShipNode cannot use.
- A fleet may mix `.add(server)` members and Hetzner members. Fixed members come first and are never touched by `scale`.

### The token

The API token is read from the `HCLOUD_TOKEN` environment variable and nowhere else. It is never written to the config or the state file. `HCLOUD_ENDPOINT` overrides the API URL (for tests).

### Where the list of servers lives

- **Hetzner is the source of truth.** Every server ShipNode creates carries the labels `shipnode.project=<project>` and `shipnode.fleet=<fleet>`. ShipNode only ever lists, and only ever deletes, servers that carry both.
- **`.shipnode/servers.json` is the local copy** the config is compiled from, so `validate`, `plan`, `deploy` and every other command work without the token and without the network. `scale` writes it. `shipnode scale --sync` rebuilds it from the labels. Commit it, or run `--sync` first in CI.
- A Hetzner fleet with no servers yet cannot be deployed: every command except `scale` reports "has no servers yet" and says to run `shipnode scale`. `scale` reads the fleet's settings without compiling the whole config, so it can create the first server.

### The replica count is declared on the app

Decided by the owner: the number of replicas lives in the config, on the app, like `replicas` on a Kubernetes Deployment. ShipNode makes the fleet match it.

- An app on a Hetzner fleet must say `.replicas(n)`.
- The fleet needs as many servers as its most demanding app: the highest `.replicas(n)` among the apps on it. Fixed `.add()` members count towards that; Hetzner servers make up the rest.
- An app with fewer replicas than the fleet has servers is placed by the existing rendezvous pick (ADR 0019).

### `shipnode scale [fleet]`

It takes no number. It compares what the config asks for with what exists and closes the gap, for one fleet or for every Hetzner fleet.

- `shipnode deploy` never creates or deletes a server. When a fleet has fewer servers than the config asks for, deploy stops and says to run `shipnode scale`. When it has more, deploy goes ahead on the servers the app is placed on; `scale` removes the extras.
- `--no-deploy` creates or deletes servers and records them, without setting them up or deploying. `--sync` only rebuilds the state file.
- When the pick of servers for an app changes because the fleet changed, `scale` deploys the app on the servers it gained and reports the ones it left, to be cleaned with `shipnode prune`.

- **Up.** For each missing server: create it (named `<project>-<fleet>-<n>`), wait until it runs and answers SSH, record it in the state file, run the same steps as `shipnode setup --on` and `shipnode deploy --on` for the apps placed on it, then rewrite the balancer so it gets traffic. A server that fails partway stays in the state file and is reported, so the next run can finish or remove it.
- **Down.** The highest-numbered servers go first. For each: take it out of the state file, rewrite the balancer so it gets no traffic, then delete it at Hetzner. Deleting asks for confirmation in a terminal and needs `--yes` without one. `--keep-servers` takes servers out of the fleet without deleting them. `minReplicas` is respected: a config whose `.replicas(n)` is not above `minReplicas` is already a config error (ADR 0019).
- `--dry-run` prints what would be created or deleted and calls no API that changes anything.
- Never touched: servers without both labels, and `.add()` members.

### Firewall

Replaced by ADR 0026: `scale` now turns on the firewall itself.

New servers have no firewall, so a balanced app's replica port is reachable from the internet until `shipnode harden --on <server>` is run. `scale` says so when it finishes. Using `network` keeps balancer traffic on private addresses.

## Consequences

ShipNode now holds a credential that can create and delete servers, and running `scale` costs money. Both are opt-in: without `.hetzner()` and without the token nothing changes.

## Next

Autoscaling: a scheduled `shipnode autoscale` that measures load and moves the replica count between a minimum and a maximum, using the same steps. Because the count would then change outside the config, where that number is kept is a question for its own ADR.

## Verified

The built CLI was run against a stand-in for the Hetzner API on the developer's machine (no real server, no real token), with `--no-deploy` because the stand-in's servers cannot be reached over SSH:

- A missing token and a wrong token each stop with a clear message; the token appears in no output or file.
- `--dry-run` sends no request that changes anything and writes no state file.
- 0 to 2 and 2 to 3 servers: created with both labels, the network, the type, location, image and key from the config, and recorded with public and private addresses. A second run does nothing.
- 3 to 1 without a terminal and without `--yes` changes nothing. `--keep-servers` takes servers out of the state file and deletes none. `--yes` deletes the highest-numbered servers.
- A server labelled for another project and an unlabelled server were never listed or deleted.
- `--sync` rebuilds a lost state file.
- With a balancer that could not be reached during a scale down, the command stopped and deleted nothing.

Not verified: a run against the real Hetzner API, and the setup and deploy steps on a newly created server. Those need the owner's token and create billable servers.

## A server is pending until it serves

Found after the first version: a server whose setup or deploy failed stayed recorded, and the next run saw the count match and did nothing.

- A server is created with the label `shipnode.pending=true`. The label is removed only after the server is set up, the apps placed on it are deployed, and the balancer is rewritten.
- Every run of `scale` (and `autoscale`) first finishes the pending servers it finds: set up, deploy, rebalance, remove the label. A failure leaves the label, and the next run tries again.
- The mark lives at Hetzner, not in the state file, because a scheduled run rebuilds the state file from Hetzner each time.
- A server created with `--no-deploy` stays pending until a run without that flag finishes it.
- A pending server is never deleted because it is pending. A server that can never be finished is removed by lowering the count, or by hand.

Verified against the stand-in API: servers are created with the pending label; `scale --dry-run` lists them under "finish"; `autoscale --dry-run` refuses to measure a fleet with no ready server; once the label is gone both commands have nothing to do; nothing was deleted. Removing the label after a real setup and deploy is covered by unit tests only.

The config form `.hetzner({...})` described above was replaced by `.provider(hetzner({...}))` in ADR 0024.
