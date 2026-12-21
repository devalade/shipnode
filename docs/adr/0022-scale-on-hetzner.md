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

export default defineConfig([backend('api').on(web).domain('api.example.com')]);
```

- `type`, `location` and `sshKeys` are required. There is no built-in default for the server type or location, because Hetzner changes its line-up and a wrong default costs money. `image` defaults to `ubuntu-24.04`. `network` is optional: the name of an existing Hetzner network; servers join it and use their private address between each other.
- `sshKeys` are names of keys already uploaded to the Hetzner project. Without one Hetzner would e-mail a root password, which ShipNode cannot use.
- A fleet may mix `.add(server)` members and Hetzner members. Fixed members come first and are never touched by `scale`.

### The token

The API token is read from the `HCLOUD_TOKEN` environment variable and nowhere else. It is never written to the config or the state file. `HCLOUD_ENDPOINT` overrides the API URL (for tests).

### Where the list of servers lives

- **Hetzner is the source of truth.** Every server ShipNode creates carries the labels `shipnode.project=<project>` and `shipnode.fleet=<fleet>`. ShipNode only ever lists, and only ever deletes, servers that carry both.
- **`.shipnode/servers.json` is the local copy** the config is compiled from, so `validate`, `plan`, `deploy` and every other command work without the token and without the network. `scale` writes it. `shipnode scale <fleet> --sync` rebuilds it from the labels. Commit it, or run `--sync` first in CI.
- A Hetzner fleet with no servers yet is valid for `scale` and `validate`; apps on it are reported as "no servers yet: run shipnode scale".

### `shipnode scale <fleet> <count>`

`count` is the number of Hetzner servers the fleet should have.

- **Up.** For each missing server: create it (named `<project>-<fleet>-<n>`), wait until it runs and answers SSH, record it in the state file, run the same steps as `shipnode setup --on` and `shipnode deploy --on` for the apps placed on it, then rewrite the balancer so it gets traffic. A server that fails partway stays in the state file and is reported, so the next run can finish or remove it.
- **Down.** The highest-numbered servers go first. For each: take it out of the state file, rewrite the balancer so it gets no traffic, then delete it at Hetzner. Deleting asks for confirmation in a terminal and needs `--yes` without one. `--keep-servers` takes servers out of the fleet without deleting them. `minReplicas` is respected: `scale` refuses to go below `minReplicas + 1` replicas for an app.
- `--dry-run` prints what would be created or deleted and calls no API that changes anything.
- Never touched: servers without both labels, and `.add()` members.

### Firewall

New servers have no firewall, so a balanced app's replica port is reachable from the internet until `shipnode harden --on <server>` is run. `scale` says so when it finishes. Using `network` keeps balancer traffic on private addresses.

## Consequences

ShipNode now holds a credential that can create and delete servers, and running `scale` costs money. Both are opt-in: without `.hetzner()` and without the token nothing changes.

## Next

Autoscaling: a scheduled `shipnode autoscale` that measures load and calls the same scale steps between a minimum and a maximum. Its own ADR.
