---
title: shipnode db
description: Status and failover for a database with a replica.
---

For a database declared with a replica:

```ts
const db = postgres().on(db1).replica(db2);
```

## status

```bash
npx shipnode db status
```

Shows which node is the primary and how far the replica is behind.

## promote

```bash
npx shipnode db promote
npx shipnode db promote --force
```

Failover. Run it when the primary is lost:

1. The old primary is stopped and marked as shut out.
2. The replica becomes the primary.
3. Every app server is pointed at it. Apps reconnect by themselves.

If the old primary's server cannot be reached, ShipNode cannot shut it out and refuses. Use `--force` only when you know that server is down. Two databases accepting writes at once is worse than a longer outage.

## rejoin

```bash
npx shipnode db rejoin
```

Deletes the data of the node that is not the primary and copies the primary onto it, so you have a replica again. Run it after a failover, once the old server is back or replaced.

## What to expect

We ran three failovers on this setup:

| Part | What we used |
|---|---|
| Servers | 4 Hetzner CPX22 in Nuremberg: 2 shared vCPU, 4 GB, Ubuntu 24.04. One for the app, two for the database, one sending the load |
| Network | Public addresses, no private network |
| Database | PostgreSQL 18 in Docker, ShipNode's default settings, asynchronous streaming replication |
| App | Node.js with `pg`, 2 instances, connect timeout 2 s, query timeout 3 s |
| Load | 200 requests per second for 60 seconds, each one a single `INSERT` through HTTPS, Caddy and the app |
| Check | Every id the app confirmed was looked up on the new primary afterwards |

| Failover under that load | App failed for | Requests failed | Confirmed writes lost |
|---|---|---|---|
| `db promote`, primary healthy | 4.4 s | 880 of 11,900 | 0 |
| Primary's power cut, `db promote --force` started 5 s later | 10.5 s | 2,104 of 11,880 | 0 |
| The same again | 4.4 s | 898 of 11,870 | 0 |

How to read it:

- **200 writes per second is the load we chose, not a limit.** The limit of the same four servers is below.
- **Three runs is a small sample.** Replication is asynchronous, so the last moment of writes can be lost when the primary dies. A higher write rate or a slower network makes that more likely.
- **The outage is counted from the failure to the end of the command.** In the power-cut runs the command was started 5 seconds after the power-off request. Failover is not automatic, so in real life add the time someone takes to notice.

Give your app a connection timeout and a query timeout. Without them, a request sent to a server that lost power waits for minutes.

## How many writes these servers take

Same four servers, same app, the replica following. The load server sent `INSERT` requests as fast as the app answered, for 30 seconds.

| Open connections | Writes per second | 99% answered within | App server CPU | Primary CPU | Replica at most behind |
|---|---|---|---|---|---|
| 25 | 5,449 | 10 ms | | | |
| 50 | 5,907 to 6,146 | 19 ms | 98% | 61% | 3.6 KB |
| 100 | 5,874 to 6,214 | 41 ms | 98% | 59% | 3.8 KB |
| 200 | 5,044 | 80 ms | | | |

About 6,000 writes per second, with no failed request. **The app server is the limit, not the database:** its 2 vCPU are full while the primary is at 60%. A bigger app server, or more of them, would go higher.

Straight into the primary, without the app (`pgbench`, 32 clients, one `INSERT` per transaction, 30 seconds, one run each):

| Replica | Inserts per second | Replica at most behind |
|---|---|---|
| Following | 20,526 and 19,541 | 10 KB and 97 KB |
| Stopped | 23,039 | |

So the replica costs the primary about 11 to 15% of its writes, and at 20,000 inserts per second it is at most about 100 KB behind. That gap is what a power cut on the primary could lose. `pgbench` ran on the database server itself, so it shared the CPU with the database. After every run both databases held the same number of rows.
