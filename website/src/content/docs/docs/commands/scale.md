---
title: shipnode scale
description: Create or delete servers at a provider so a fleet matches the replicas the config asks for.
---

You write how many replicas an app wants. `scale` makes the servers match.

```ts
import { backend, defineConfig, fleet, hetzner } from '@devalade/shipnode';

const web = fleet('web')
  .provider(hetzner({ type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'] }))
  .balancer();

export default defineConfig([
  backend('api').on(web).replicas(4).domain('api.example.com'),
]);
```

```bash
export HCLOUD_TOKEN=...      # a Hetzner Cloud API token with read and write access
npx shipnode scale --dry-run # see what it would do
npx shipnode scale
```

Change `.replicas(4)` to another number and run `scale` again. It creates the missing servers or removes the extra ones.

## What it does

**Scaling up**, for each missing server:

1. Creates it at the provider and waits until it is running.
2. Records it in `.shipnode/servers.json` straight away.

Once every missing server exists:

3. Records each new server's SSH host key in `.shipnode/known_hosts`, on first contact.
4. Sets each one up and deploys the apps placed on it, the same way `shipnode setup` and `shipnode deploy` do.
5. Rewrites the balancer so they receive traffic.

An app that ran on one server and now runs on several is set up and deployed again on that first server too, so it becomes a replica like the others.

**Scaling down**, for each extra server, highest number first:

1. Takes it out of `.shipnode/servers.json`.
2. Rewrites the balancer so it receives no traffic.
3. Deletes it at the provider, after asking.

## The Hetzner provider

| Setting | Required | Purpose |
|---|---|---|
| `type` | yes | Hetzner server type, for example `cpx22`. There is no default. |
| `location` | yes | Hetzner location, for example `nbg1`. There is no default. |
| `sshKeys` | yes | Names of SSH keys already uploaded to your Hetzner project. |
| `image` | no | Defaults to `ubuntu-24.04`. |
| `network` | no | Name of an existing Hetzner network. Servers join it and talk to each other on private addresses. |
| `user` | no | SSH user ShipNode deploys as. Defaults to `deploy`. |
| `identityFile` | no | Path to the private key to connect with. |

## The DigitalOcean provider

```ts
import { digitalocean, fleet } from '@devalade/shipnode';

const web = fleet('web')
  .provider(digitalocean({ size: 's-2vcpu-4gb', region: 'fra1', sshKeys: ['laptop'] }))
  .balancer();
```

```bash
export DIGITALOCEAN_ACCESS_TOKEN=...   # an API token with read and write access
```

| Setting | Required | Purpose |
|---|---|---|
| `size` | yes | Droplet size, for example `s-2vcpu-4gb`. There is no default. |
| `region` | yes | Region, for example `fra1`. There is no default. |
| `sshKeys` | yes | Names of SSH keys already added to your DigitalOcean account. |
| `image` | no | Defaults to `ubuntu-24-04-x64`. |
| `vpc` | no | UUID of an existing VPC. Servers join it and talk to each other on private addresses. |
| `user` | no | SSH user ShipNode deploys as. Defaults to `deploy`. |
| `identityFile` | no | Path to the private key to connect with. |

The project name (from `package.json`) and the fleet name must use lowercase letters, digits, `-` or `_`, because ShipNode puts them in a DigitalOcean tag.

This provider is tested against DigitalOcean's documented API, but it has not created real droplets yet. Try it on a small fleet first.

## Replicas and your own servers

An app on a fleet with a provider must say `.replicas(n)` or `.autoscale(...)`. With `.balancer()` it needs at least two: `.replicas(2)` or `autoscale({ min: 2, ... })`. The fleet gets as many servers as its most demanding app. A fleet can also hold servers you added yourself with `.add()`; they count towards the total and `scale` never touches them.

## What it will and will not touch

- **Your token** is read from `HCLOUD_TOKEN` or `DIGITALOCEAN_ACCESS_TOKEN` and is never written to a file.
- **Labels decide ownership.** Every server `scale` creates is labelled (tagged, at DigitalOcean) with the project and the fleet. It only lists and only deletes servers that carry that mark.
- **`shipnode deploy` never creates or deletes a server.** If a fleet is short, deploy stops and tells you to run `scale`.
- **Deleting asks first.** Without a terminal, nothing is deleted unless you pass `--yes`.

## When a step fails

A new server carries the label `shipnode.pending` at Hetzner or the tag `shipnode:pending` at DigitalOcean until it is set up, deployed and in the balancer. If a step fails, run `shipnode scale` again: it finishes pending servers first. A server created with `--no-deploy` stays pending until a run without that flag. A pending server is never deleted for being pending.

## The state files

`.shipnode/servers.json` lists the servers of each fleet that has a provider. The other commands read it, so `validate`, `plan` and `deploy` work without the token. Commit it. In CI, or after someone else scaled, run `shipnode scale --sync` to rebuild it from Hetzner.

`.shipnode/known_hosts` holds the SSH host key of each server `scale` created. Nobody has logged in to a brand-new server before, so without it the first upload would stop with "Host key verification failed". Uploads check this file and your own `~/.ssh/known_hosts`. A server's key is removed when the server leaves the fleet. Commit it too, so a scheduled job trusts the servers that exist. `--sync` does not fetch keys.

## After scaling

- Each new server gets a firewall before its first deploy: SSH, 80 and 443 are open, a balanced app's replica port only answers the balancer, and everything else is closed. If that step fails, the server stays pending and the next run tries again. For SSH hardening and fail2ban, run `shipnode harden --on <server>`.
- If an app has fewer replicas than the fleet has servers, growing or shrinking the fleet can move it to a different server. `scale` deploys it where it is newly placed and tells you which old copy to remove with [`shipnode prune`](/docs/commands/prune/).

## Options

| Flag | Purpose |
|---|---|
| `[fleet]` | Only this fleet. Without it, every fleet with a provider. |
| `--dry-run` | Print what would be created or deleted. Changes nothing. |
| `--yes` | Delete servers without asking. |
| `--keep-servers` | Take extra servers out of the fleet but do not delete them at the provider. |
| `--no-deploy` | Create or delete servers and record them, without setup or deploy. |
| `--sync` | Only rebuild `.shipnode/servers.json` from the provider. |
| `--json` | Print the plan as JSON. Changes nothing. |
| `--config <path>` | Use a non-default config file. |

## Other providers

`scale` talks to a small contract, not to one cloud. A provider is a plain object with four operations: list the servers this project and fleet own, create one, mark it ready, destroy one.

```ts
import type { ServerProvider } from '@devalade/shipnode';

export const myCloud: ServerProvider = {
  name: 'my-cloud',
  ssh: { user: 'deploy' },
  problems: () => [],
  async connect({ project, fleet, env }) {
    const token = env.MY_CLOUD_TOKEN; // read credentials here, never store them
    return {
      list: async () => [],            // ONLY servers this project and fleet own
      create: async (name) => { throw new Error('not written yet'); },
      markReady: async (server) => {},
      destroy: async (server) => {},
    };
  },
};
```

Pass it with `fleet('web').provider(myCloud)`. The provider decides how ownership is marked at its cloud (labels, tags, a name prefix) and must only ever list and delete servers it marked. Servers from any other host still join a fleet with `.add()`.

## Limits

`scale` runs when you run it. Nothing watches the servers in between, so a server that dies is not replaced until the next run. It creates billable servers on your Hetzner account.
