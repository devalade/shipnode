# `autoscale` can replace a dead server

## Context

`shipnode autoscale` followed load but left a server that stopped answering in the fleet (ADR 0023). Replacing one means deleting a server for a new reason, without anyone watching.

## Decision

```ts
backend('api').on(web).autoscale({ min: 2, max: 6, load: 70, replaceAfter: 3 })
```

- **Opt-in.** Without `replaceAfter`, nothing changes. It is a whole number of passes, 2 or more. With several autoscaled apps on a fleet, all of them must set it and the highest counts.
- **Dead** means: no load reading over SSH, and TCP connections to port 22 and to port 80 both fail. A server that is up but refuses SSH is reported and never counted.
- **The count lives at the provider**, because the state file is rebuilt on every pass. Hetzner keeps it in the label `shipnode.silent`. It is cleared when the server answers. A provider offers this with the optional `setSilentPasses`; a fleet that uses `replaceAfter` on a provider without it is refused before anything changes.
- **A dead server is replaced only when** it was dead for `replaceAfter` passes, and another server of the fleet answered in the same pass. When nothing answers, the problem is more likely the network of the machine running the pass.
- **One per pass**, and that pass does no other scaling.
- **Never the server that hosts the balancer.** DNS points at its address, and a new server has another one. It is reported for a person to fix. Servers added with `.add()` are never replaced either.
- **The dead server is deleted last**, after its replacement is set up, deployed and in the balancer. If anything fails before that, it still exists, and the next pass finishes the replacement instead of creating another.

For a short time the fleet has one server more than usual, so the account needs room for it.

## Verified on real Hetzner servers, 2026-12-21

One of two servers was powered off, with `replaceAfter: 2`. Dry runs changed nothing. The first pass counted 1. The second counted 2 and tried to replace it, but the account was at its server limit: the create was refused and the dead server was kept. With room in the account, the next pass created a replacement, put it in the balancer and deleted the dead server. The pass after that had nothing to do.
