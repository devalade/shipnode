# Replicas from a pool, and a minimum that guards a roll

## Context

The owner is aiming for something closer to an orchestrator: say how many copies of an app should run, and have deploys refuse to drop below a safe number. ShipNode is a command that runs and exits. It has no controller on the servers, so it cannot replace a dead server or scale on load. What it can do is decide placement when the config is compiled and check health while it rolls.

## Decision

### `.replicas(n)`: placement from a pool

```ts
const pool = fleet('pool').add(a, b, c, d).balancer();

backend('api').on(pool).replicas(2).domain('api.example.com');
backend('admin').on(pool).replicas(1).domain('admin.example.com');
```

- An app on a fleet runs on every server of the fleet unless `.replicas(n)` is set. With it, ShipNode picks `n` of the fleet's servers.
- **The pick is rendezvous hashing**: each server is scored with SHA-256 of `<app name>:<server name>` and the `n` highest scores win. The result depends only on the app name and the server names, so it is the same on every machine and every run, different apps spread over the pool, raising `n` only adds servers, and adding or removing a pool server moves as few replicas as possible.
- The chosen servers keep the fleet's order, so the primary (where `placement: 'primary'` processes run) is the first chosen server in fleet order.
- `n` must be between 1 and the size of the fleet, and `.replicas()` needs `.on(fleet)`. Both are config errors.
- `shipnode plan`, `graph` and `status` show the chosen servers.
- **Not handled:** when the pick changes (the pool changed, or `n` went down), the copy on a server that is no longer chosen keeps running until it is removed by hand. The balancer stops sending it traffic on the next deploy.

### `.minReplicas(n)`: a guard on the roll

```ts
const web = fleet('web').add(a, b, c).minReplicas(2);
```

- It applies to every app on the fleet.
- Before deploy touches a replica, it probes the app on every other replica. **It refuses to touch a healthy replica when fewer than `n` other replicas are healthy.** A replica that is already unhealthy can always be deployed, because that cannot make things worse. This also lets a first deploy through.
- A roll takes one replica at a time, so `n` must be lower than the number of replicas the app runs on. `minReplicas(2)` on two replicas is a config error, not a roll that can never start.
- **The probe** runs on the replica over SSH: an HTTP request to the app's fleet port with the app's domain as Host, on the health path (or `/`). An answer below 500 is healthy. A replica that cannot be reached over SSH is unhealthy.
- An app with nothing to probe over HTTP (a worker) always reads as unhealthy, so the guard never blocks it.
- A refused replica stops the roll like any failure: earlier replicas keep the new release, later ones keep the old.
- `shipnode deploy --ignore-min-replicas` skips the guard, for the case where the fix is the deploy.

## Consequences

`minReplicas` is checked only while ShipNode is running a deploy. Nothing watches the fleet between deploys.

## Not in this decision

Removing replicas that are no longer chosen, autoscaling, and replacing a dead server.
