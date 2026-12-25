# 0040. A replica for `postgres()` and failover by command

Date: 2026-12-25

## Decision by the maintainer

> "do the database replica with failover. What's the first principle of doing a database replica ?"

## First principles

1. A replica is a second copy on another machine. The primary writes every change to a log and the replica replays it.
2. A write is safe only when it is on two machines before the client hears "done". Otherwise a failover can lose the last moments.
3. Only one database may accept writes, ever. The old primary is shut out before the new one is opened.
4. Deciding "the primary is dead" needs more than one opinion. Two machines cannot tell a dead partner from a cut cable. It takes a third voter, or a human.
5. The app finds the new primary without a change: one address that moves.
6. A failover that was never run does not work.

## Decision

`postgres().on(db1).replica(db2)` runs two nodes: `<name>` on the first server and `<name>-replica` on the second. Both have the same image, settings, password and a pooler.

- **The primary is not written in the config.** It is read from the nodes on every command. The config only says which node is created when neither holds data. A failover needs no config change.
- **Streaming replication, asynchronous.** The second node is filled with `pg_basebackup` and follows the primary. A write is confirmed before the replica has it (principle 2 is not met yet, see Consequences).
- **Failover is a command: `shipnode db promote`.** The operator is the third voter (principle 4). It stops the old primary and marks it shut out (`/etc/shipnode/<node>.fenced`), promotes the replica, and points the apps at it. If the old primary cannot be reached it refuses, unless `--force`: the operator then states that server is down.
- **Apps connect to a name, `shipnode-<name>-primary`**, in `DATABASE_URL` and `DATABASE_POOL_URL`. Each app server maps it to the primary in `/etc/hosts` (and in the cloud-init template, as in ADR 0037). Nothing in the app changes or restarts at a failover; its pool reconnects.
- **`shipnode db rejoin`** deletes the data of the node that is not the primary and copies the primary onto it. After a failover the old primary may hold writes the new one never saw; they cannot be merged.
- **`shipnode db status`** shows each node's role and how far the replica is behind.

**Deploy never guesses.** Before any server's own turn, deploy reads both nodes and follows fixed rules:

| What it finds | What it does |
|---|---|
| No data anywhere | Creates the first node, copies it to the second |
| One primary, the other empty | Copies the primary onto the empty one |
| One primary, the other a replica | Nothing |
| One primary, the other shut out or stopped | Leaves it stopped, says to run `db rejoin` |
| Two primaries | Follows the one promoted later (higher timeline), leaves the other alone, warns. Same timeline: stops |
| No primary, but data somewhere | Stops. It does not promote and does not create an empty database next to existing data |

The password of a generated-secret database is stored on both servers, so losing one does not lose it. It is created only when both answer and neither has it.

## Fixed on the way

- The firewall rule that limits a published database port also dropped a container's own outgoing connections to the same port elsewhere. A replica could connect to its primary and was cut a minute later. The rule now applies only to connections that came in through the published port (`--ctstate DNAT`).
- The firewall step installed `iptables-persistent` through `sudo` without passing `DEBIAN_FRONTEND`, so as the `deploy` user the install waited for an answer forever.
- `setup` did not create the project folder on a server that runs only a database, and deploy's lock needs it.
- A command that expects a server to be down now waits 5 seconds for it once, not 45 seconds twice.

## Measured

Hetzner CPX22, PostgreSQL 18, three servers (app, db1, db2) and a fourth sending 200 `INSERT` requests per second through the app for 60 seconds. Each acknowledged id was recorded and looked up on the new primary afterwards.

| Under load | App failed for | Requests failed | Acknowledged writes lost |
|---|---|---|---|
| `db promote`, primary healthy | 4.4 s | 880 of 11,900 | 0 |
| Primary's power cut, `db promote --force` 5 s later | 10.5 s | 2,104 of 11,880 | 0 |
| Same, after the wait for the dead server was cut to 5 s | 4.4 s | 898 of 11,870 | 0 |

- The first power-cut run, before any wait was shortened, took 208 seconds to promote. The app was still failing when the 60 second load ended. No acknowledged write was lost there either.
- `db rejoin`: 24 seconds on a small database.
- The old primary was powered on again without `rejoin`: it came up as a second primary. Apps stayed on the new one, `db status` showed both, deploy warned and left it alone, `db rejoin` made it a replica.
- After a failover a write through `DATABASE_POOL_URL` reached the new primary.
- A full deploy of the three servers took 97 seconds.

## Write limit with a replica

Same four servers (Hetzner CPX22, 2 shared vCPU, 4 GB), replica following, `INSERT` requests through HTTPS, Caddy and the app as fast as it answered, 30 seconds:

| Connections | Writes per second | p99 | App CPU | Primary CPU | Replica at most behind |
|---|---|---|---|---|---|
| 25 | 5,449 | 10 ms | | | |
| 50 | 5,907 to 6,146 | 19 ms | 98% | 61% | 3.6 KB |
| 100 | 5,874 to 6,214 | 41 ms | 98% | 59% | 3.8 KB |
| 200 | 5,044 | 80 ms | | | |

The app server is the limit. Straight into the primary with `pgbench` (32 clients, one `INSERT` per transaction, 30 s, run on the database server): 20,526 and 19,541 per second with the replica following (at most 10 KB and 97 KB behind), 23,039 with it stopped. One run each. Row counts matched on both nodes after every run.

## Consequences

- **A failover can lose the last moment of writes.** Replication is asynchronous. None was lost in three runs at 200 writes per second, but that is a small sample, not a guarantee. Synchronous replication is the next step; with one replica it stops writes whenever the replica is down, which needs its own decision.
- **Failover is not automatic.** Someone has to notice and run the command. Downtime is the time to notice plus about 10 to 15 seconds. Automatic failover needs a third voter.
- **The app must give up on a dead connection.** Without a connect and query timeout, a request to a server that lost power waits for minutes. The bench app sets 2 and 3 seconds.
- Without a private network, replication crosses the public network unencrypted (passwords are SCRAM). Give the servers a `.privateAddress()`.
- `.backup()` cannot be combined with `.replica()` yet.
- One replica only. Reads are not sent to it.
- The primary keeps the log a replica needs only as long as PostgreSQL's defaults do. A replica that was away for long must be rebuilt with `db rejoin`.
- After `--force`, the old server must not be started without `db rejoin`. If it is, ShipNode keeps apps away from it, but anything that connects to it directly would write to a dead end.
