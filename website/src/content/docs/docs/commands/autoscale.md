---
title: shipnode autoscale
description: Measure load on a fleet and add or remove servers between the limits the config sets.
---

You set limits. `autoscale` measures the load and moves the number of servers between them.

```ts
import { backend, defineConfig, fleet, hetzner } from '@devalade/shipnode';

const web = fleet('web')
  .provider(hetzner({ type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'] }))
  .balancer();

export default defineConfig([
  backend('api').on(web).autoscale({ min: 2, max: 6, load: 70 }).domain('api.example.com'),
]);
```

```bash
export HCLOUD_TOKEN=...
npx shipnode scale              # once: creates the first `min` servers
npx shipnode autoscale --dry-run
npx shipnode autoscale
```

`.autoscale({ min, max, load })` replaces `.replicas(n)`. The app runs on every server of the fleet. On a fleet with `.balancer()`, `min` must be 2 or more.

## One pass

Each run does this once and exits:

1. Lists the fleet's servers at the provider and updates `.shipnode/servers.json`.
2. Reads the load average of each server over SSH, divided by its CPU cores: the higher of the 1-minute and the 5-minute value. For a [Watt app](#watt-apps) it reads the app's event loop use instead.
3. Computes `wanted = current × measured ÷ load`, kept between `min` and `max`.
4. Creates or deletes servers the same way [`shipnode scale`](/docs/commands/scale/) does.

The rules that keep it calm:

- Nothing changes while the measured load is within 10% of the target.
- Growing is fast and shrinking is slow. A fleet that gets busy shows it in the 1-minute load after about a minute. A fleet that goes quiet is only seen as quiet once the 5-minute load has come down too.
- Scaling up goes straight to the wanted number.
- Scaling down removes one server per run, and never within 10 minutes of the newest server being created.
- If a server does not answer, the fleet is not shrunk in that run.
- If no server answers, nothing changes and the run fails.

## Run it on a schedule

Nothing runs between passes, so a scheduler has to start them. With GitHub Actions:

```yaml
name: autoscale
on:
  schedule:
    - cron: '*/5 * * * *'
concurrency: autoscale
jobs:
  autoscale:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - run: npm ci && npm run build
      - run: |
          mkdir -p ~/.ssh
          echo "${{ secrets.DEPLOY_SSH_KEY }}" > ~/.ssh/id_ed25519
          chmod 600 ~/.ssh/id_ed25519
      - run: npx shipnode autoscale
        env:
          HCLOUD_TOKEN: ${{ secrets.HCLOUD_TOKEN }}
```

The count now changes outside your repository. Any other job that deploys should run `npx shipnode scale --sync` first, so it sees the servers that exist.

Each pass also changes `.shipnode/known_hosts`, the host keys of the servers it created. A job that starts from a fresh checkout every time loses them, and its next upload to a server from an earlier pass fails on the host key. Have the job commit `.shipnode/` back, or keep that folder between runs with a cache.

## What to know before you turn it on

- **It deletes servers without asking**, because nobody is there to answer. It only ever deletes servers that carry ShipNode's labels for this project and fleet.
- **It leaves a dead server in the fleet, unless you set `replaceAfter`.** A server that stops answering is left out of the measurement. See below.
- **A new server whose setup or deploy fails is retried.** It stays marked as pending at the provider, the run fails, and the next run finishes it before measuring. It is not deleted, so watch for runs that keep failing.
- **It reacts in minutes.** About a minute to see the load, the wait for the next scheduled pass, and about three minutes to create a server and deploy to it. In our [benchmark](/docs/benchmarks/), with a pass every minute, the new server took traffic 4 minutes after the load started.
- **`shipnode scale` leaves the count alone** while it is between `min` and `max`.

## Options

| Flag | Purpose |
|---|---|
| `[fleet]` | Only this fleet. Without it, every fleet with an autoscaled app. |
| `--dry-run` | Print the measurement and the decision. Changes nothing. |
| `--json` | Print the decision as JSON. Changes nothing. |
| `--no-deploy` | Create or delete servers without setup or deploy. |
| `--config <path>` | Use a non-default config file. |

## Replace dead servers

```ts
backend('api').on(web).autoscale({ min: 2, max: 6, load: 70, replaceAfter: 3 })
```

With `replaceAfter: 3`, a server that is dead for 3 passes in a row is replaced: a new one is created, set up, deployed and put in the balancer, and then the dead one is deleted.

- A server counts as dead when SSH fails and ports 22 and 80 do not answer either. A server that only refuses SSH is reported, not replaced.
- Nothing is replaced unless another server of the fleet answers in the same pass.
- One server is replaced per pass.
- The server that hosts the balancer is never replaced, because your DNS points at its address. The pass tells you when it is dead. Servers added with `.add()` are never replaced either.
- For a moment the fleet has one server more than usual, so your account needs room for it.

## Watt apps

An app with `.watt()` is judged by how busy its event loop is, not by the load of the server. A Node.js worker can be full while the server still looks half idle, so this reacts sooner.

```ts
backend('api').watt({ main: 'dist/server.js' }).on(web).autoscale({ min: 2, max: 6, load: 70 })
```

Here `load: 70` means 70% event loop use. There is nothing else to set up. Apps on PM2, the default, keep using server load.

- The value is measured over 30 seconds, so a pass takes about that much longer.
- If it cannot be read on a server, the fleet is not shrunk in that run.
- If it cannot be read on any server, the app keeps its current server count and the run says so.
