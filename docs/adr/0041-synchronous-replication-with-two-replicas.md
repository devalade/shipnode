# 0041. Two replicas make replication synchronous, on a private network only

Date: 2026-12-26

## Decision by the maintainer

> "do the synchronous replication with two replicas. Can we put the bench tools outside of the server ?"

> "Can we use my machine to send the load just to have more server ?"

> "We design from security point. Public addresses, no private network"

The last one quotes the setup table of ADR 0040's tests ("Public addresses, no private network") and rejects it.

## First principles

1. A write is safe only when it is on two machines before the client hears "done" (ADR 0040, rule 2). Asynchronous replication does not give that.
2. With one synchronous replica, the database stops taking writes when that replica is down. Two servers would be less available than one.
3. With two replicas and "wait for any one of them", one replica can be down and writes continue. This is the smallest setup that is both safe and available.
4. After a failover the new primary must hold every confirmed write. Every confirmed write is on at least one replica, so the replica that received the most log has them all. That one is promoted.
5. Database traffic must not cross the internet. A firewall rule on a public address still leaves the data readable on the way.

## Decision

- `postgres().replica(db2)` stays asynchronous. `postgres().replica(db2, db3)` is synchronous: the primary runs with `synchronous_standby_names = 'ANY 1 (*)'`. At most two replicas.
- **A database with replicas needs a private network.** Every database server and every server of an app that connects to it must have a `.privateAddress()`. The config is refused otherwise. Databases, replication and poolers listen on the private address only.
- `db promote` promotes the replica that received the most log, tells the other replica to follow it (`primary_conninfo` + reload), and then sets synchronous mode on the new primary.
- Synchronous mode is set by ShipNode, not at start: on only when at least one replica is connected. ShipNode checks at `deploy`, `db promote` and `db rejoin`. With no replica connected it turns it off and warns, because every write would wait forever.
- `db rejoin` rebuilds every node that is neither the primary nor a replica receiving changes.
- Replica names: `<name>-replica`, `<name>-replica-2`.

## Fixed on the way

- **A new primary looked as old as the old one.** The timeline was read from the control file, which changes only at the first checkpoint after a promotion. An old primary that came back looked equal to the new one and `db rejoin` refused. The timeline is now read from the current log file name.
- **A deploy gave up on a healthy server after 5 seconds.** The short SSH wait of ADR 0040 was used for reading the shared secret in every deploy. It now applies only to the `db` commands.

## Measured

Setup: 4 Hetzner CPX22 in Nuremberg (2 shared vCPU, 4 GB, Ubuntu 24.04) on one Hetzner private network: one app server, three database servers. PostgreSQL 18 in Docker, ShipNode's default settings. The bench tools ran outside the database servers.

Inserts straight into the primary: `pgbench` on the app server, over the private network, 32 clients, one `INSERT` per transaction, 30 seconds.

| State | Inserts per second | Average time |
|---|---|---|
| Synchronous, both replicas connected | 11,797, 11,639, 11,663 and 11,865 | 2.7 ms |
| Synchronous, one replica stopped | 10,983 | 2.9 ms |
| Synchronous, both replicas stopped | 0: every write waits | |
| Same, after `shipnode deploy` turned it off | 15,864 | 2.0 ms |
| Asynchronous, both replicas connected | 13,918 and 14,446 | 2.3 ms |

Synchronous costs about 18% of the write rate here.

Failover with the primary's power cut, `db promote --force` started 5 seconds later:

| Load | Sent from | Confirmed writes | Lost |
|---|---|---|---|
| 300 per second through HTTPS and the app | the maintainer's machine | 16,515 | 0 |
| 3,000 per second through HTTPS and the app | the app server | 117,150 | 0 |
| 32 `pgbench` clients, as fast as they can | the app server | 114,363 | 0 |
| 3,000 per second, **asynchronous** | the app server | 116,600 | 0 |

In the first run the app failed for 4.0 seconds (1,200 of 17,715 requests) and the command took 6.6 seconds. The other replica followed the new primary and synchronous mode was on again without a manual step. `db rejoin` brought the old primary back four times.

Asynchronous lost nothing either in its one run. On this network the replicas are a few kilobytes behind, so the window is small. The difference is that synchronous cannot lose a confirmed write and asynchronous can.

Not run on a server: promoting when the two replicas hold different amounts of log (unit test only); both replicas lost under load through the app.

## Consequences

- A project on servers without a private network cannot use `.replica()`. ADR 0040's tests ran on public addresses; that is no longer accepted.
- If both replicas are lost, writes stop until someone runs `shipnode deploy` (which turns synchronous mode off) or brings a replica back. Until a replica is back, writes are confirmed without a second copy.
- Traffic on the private network is not encrypted.
- Failover is still a command, not automatic.
