# What the first real Hetzner run changed in `scale`

## Context

`shipnode scale` and `shipnode autoscale` (ADR 0022, 0023, 0024) had only run against a fake provider. On 2026-12-21 they ran against real Hetzner servers for the first time. They work, but four things failed that no unit test could see. The owner decided the fix for each.

1. **The first deploy to a new server always failed.** `setup` talks to the server through the `ssh2` library, which does not check host keys. The upload runs the system `ssh` through rsync, which does. Nobody has ever logged in to a server a provider just created, so its key is in no `known_hosts` and the upload stopped with "Host key verification failed". An unattended `autoscale` could never finish a server it created.
2. **A balanced app with `autoscale({ min: 1 })` compiled, then broke.** With two servers the config was valid. When load fell, `autoscale` took a server out of the state file, the config stopped compiling ("a balancer needs a fleet"), the balancer was not rewritten and the server was not deleted. Every later pass failed the same way, and so did `validate` and `deploy`, until `scale --sync`.
3. **Growing from one server left that server behind.** An app on one server serves its domain itself. On two it is a replica behind the balancer, which needs Caddy and a replica site. `scale` only set up and deployed the new server, so the older one had neither.
4. **Scaling up by more than one server failed.** `scale` created one server, set it up, then created the next. Setup loads the config, and the config does not compile while the fleet is short ("asks for 2 replicas but the fleet has 1 servers"). So `replicas(2)` on an empty fleet failed at the first setup.

## Decision

### Host keys: `scale` keeps its own `known_hosts`

- `.shipnode/known_hosts` holds the host key of every server `scale` created, in OpenSSH format, one entry per address.
- The key is recorded on first contact: when the new server first accepts an SSH login, before setup. This is trust on first use, on an address the provider's API returned seconds earlier.
- Uploads to a server from the state file pass `-o UserKnownHostsFile="<project>/.shipnode/known_hosts" ~/.ssh/known_hosts ~/.ssh/known_hosts2`. The user's own files stay in the list, so every other server behaves as before, and a provider server whose key was never recorded still works if the user has logged in to it.
- An entry is dropped when its address leaves `.shipnode/servers.json`. Providers reuse addresses; a new server on an old address is never checked against the old key.
- The file is committed next to `servers.json`, so a scheduled `autoscale` on another machine trusts the servers that exist. `scale --sync` does not fetch keys: it would be trusting a server long after first contact.

Not chosen: `StrictHostKeyChecking=accept-new` on every upload. It writes to the user's `~/.ssh/known_hosts`, and it fails for good when a provider reuses an address.

### A balanced app needs two servers at its lower limit

`.balancer()` with `.autoscale({ min: 1 })` or `.replicas(1)` is refused when the config loads, whatever number of servers exists at that moment. The check is on the limit, not on the current count.

### An app that grows from one server is reshaped there

When an app runs on two or more servers after a run, and exactly one of them was not created or finished by that run, that server is set up and deployed again, after the new replicas are up and before the balancer is rewritten. The rule looks at which servers are new, not at where the app ran before, so it also holds on a retry: the new servers stay pending until the run succeeds, and the next run reshapes again. Only growth is covered. Shrinking to one server leaves the last replica as it is until the next deploy.

### Every server is created before any is set up

The order is now: create all (recording each the moment it exists), set up the pending and the new ones, deploy, reshape, rebalance, mark ready, delete. A pending server from an earlier run is set up after the missing servers are created, for the same reason.

## Also fixed in the same test

- `caddy validate` for a balancer ran as root and created the new site's log file with mode 600, so the reload failed. It now runs as the `caddy` user.
- `identityFile: '~/.ssh/...'` was read literally. A leading `~/` is now expanded.

## Status

Fixes 1 to 4 are covered by unit tests, and the host-key path was checked against a real SSH server with strict checking. They have not yet run against real Hetzner servers; the first test's token was revoked before they were written.
