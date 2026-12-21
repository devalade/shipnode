# `shipnode autoscale`: the replica count follows the load

> Since ADR 0028, apps with `.watt()` are judged by event loop use instead of server load.

## Context

With ADR 0022 the number of replicas is written in the config and `shipnode scale` makes a Hetzner fleet match it. The owner wants the next step towards an orchestrator: the count moves by itself with load, between limits they set. Kubernetes does this with a controller that never stops. ShipNode runs a command and exits, and that stays true: autoscaling is one pass of a command, run on a schedule.

## Decision

### Declared on the app

```ts
const web = fleet('web').hetzner({ type: 'cpx22', location: 'nbg1', sshKeys: ['laptop'] }).balancer();

backend('api').on(web).autoscale({ min: 2, max: 6, load: 70 }).domain('api.example.com');
```

- `.autoscale({ min, max, load })` replaces `.replicas(n)` on an app. It needs a Hetzner fleet. `min` is at least 1, `max` is at least `min`, `load` is between 1 and 100. With `fleet.minReplicas(n)`, `min` must be above `n`.
- An autoscaled app runs on every server of its fleet.

### Where the count lives

Not in the config and not in a file: **the count is the number of labelled servers at Hetzner.** The config holds only the limits. `shipnode scale` keeps an autoscaled fleet inside `min` and `max` and otherwise leaves the count alone. `shipnode autoscale` moves it.

### What is measured

The 5-minute load average of each replica divided by its CPU cores, as a percentage, read over SSH, averaged over the replicas that answer. A Node.js process uses one core, so with `.instances()` set to the core count this tracks how busy the app's processes are. The kernel already smooths it over five minutes, which gives the stabilisation a stateless command cannot keep for itself.

### The rule

The Kubernetes one: `wanted = ceil(current × measured / target)`, clamped to `min` and `max`.

- Nothing changes while the measured value is within 10% of the target.
- **Up** goes straight to `wanted`.
- **Down** removes one server per pass, and never within 10 minutes of the newest server's creation time (read from Hetzner), so a fleet that just grew is not shrunk before the load average has caught up.
- When a replica does not answer, the fleet is not shrunk in that pass: the server may be down, and the fleet is then already smaller than it looks.
- When no replica answers, nothing changes and the pass fails.

### One pass

`shipnode autoscale [fleet]`: rebuild the state from Hetzner, measure, decide, then run the same steps as `scale` (create, set up, deploy, rebalance; or drain from the balancer, then delete). It deletes servers without asking, because it runs unattended; it only ever deletes servers carrying ShipNode's labels for this project and fleet. `--dry-run` prints the measurement and the decision and changes nothing.

### Scheduling

A scheduler runs the pass: a GitHub Actions workflow on a cron (five minutes is the shortest GitHub allows), or any cron that has the repository, `HCLOUD_TOKEN` and the deploy SSH key. Because the count changes outside the repository, CI jobs that deploy run `shipnode scale --sync` first.

## Consequences

Reaction time is the schedule plus the time to create and deploy a server: minutes, not seconds. It follows load; it does not replace a dead server (a server that stops answering is left out of the measurement and stays in the fleet).

## Not in this decision

Replacing failed servers, scaling on request rate or latency, scaling `.instances()`, and running the loop on the servers themselves.

## Verified

Unit tests cover the rule, the measurement parsing and the command, including that only servers carrying both labels are ever counted, measured or deleted. The built CLI was run against a stand-in for the Hetzner API on the developer's machine: an empty fleet grew to `min`; `--dry-run` wrote nothing; with servers that could not be reached the pass failed and changed nothing; `shipnode scale` left the fleet alone inside its limits and asked before shrinking it when `max` was lowered. The load command was run on Ubuntu 24.04 and its output parsed.

Not verified: a pass that measures real servers over SSH and then deletes one, and anything against the real Hetzner API. Those need the owner's token and billable servers.

A new server whose setup or deploy fails stays pending (ADR 0022) and the next pass finishes it before measuring. Pending servers count towards the fleet size, so growth stays bounded by `max`, but they are not measured: they carry no traffic and would pull the average down.
