# `scale` turns on the firewall of every server it creates

## Context

Servers created by `shipnode scale` and `shipnode autoscale` had no firewall (ADR 0022). On real servers the replica port 8480 answered from the internet over plain HTTP. `scale` printed a reminder to run `shipnode harden`, but nobody reads that on an unattended `autoscale`.

## Decision

- After `setup` and before the first deploy, `scale` turns on ufw on each server it creates or finishes. The rules are the ones `shipnode harden` applies: SSH, 80 and 443 open, 8480 only from the balancer, accessory ports only from the servers that use them, everything else closed.
- It is ShipNode's own ufw step, not a provider firewall, so it works with any provider.
- ufw is never enabled when one of the default rules, SSH included, was refused. After enabling it, `scale` opens a new SSH connection to prove that login still works.
- A failure leaves the server pending, like any other step. The next run tries again.
- Only the firewall is automatic. Disabling root or password login and fail2ban stay in `shipnode harden`.
- Servers that already serve are not changed, including the first server of an app that grows. Run `shipnode harden --on <server>` for those.

## Also fixed in the same test

- The host key fix of ADR 0025 did not reach `deploy`: it compiles the config through a second path that never set `knownHostsFile`. Both paths now share one function.
- That second path also cached the config for the whole process, so an `autoscale` pass that finished one server and then created another deployed with an old server list. The cache now follows `.shipnode/servers.json`.
- One lost SSH handshake stopped a whole pass. Connecting, and reading a new server's host key, are now retried. Nothing has run on the server at that point, so trying again is safe.

## Verified on real Hetzner servers, 2026-12-21

- Empty fleet to two balanced servers. It took three runs, because the first two found the bugs above; an empty fleet to one server later worked in a single run.
- `autoscale` from 2 to 3 servers and back to 2. The server and its host key are both gone after the shrink.
- One server to two: the first server became a replica with no manual step.
- 8480 on a new server is closed from the internet, and the balancer still reaches it.
- With one of two servers powered off, one request in flight timed out and every later one was answered. The server rejoined by itself after booting.
- `minReplicas(2)` refused a deploy with one of three replicas stopped, before touching anything. `--ignore-min-replicas` went through.
- `.instances(3)` spread requests over all copies, skipped a stopped one, and all three came back after a reboot.
- `prune` removed the dropped app and accessory, and left the data volume and another project on the same server alone.

Hetzner releases the address of a deleted server a little later. An account at its IP limit can be refused a new server for a moment after a shrink; the next run works.
