# 0034. `postgres()` is fast by default

Date: 2026-12-24

## Decision by the maintainer

> "I want the db that we are creating to be performant has the planetscale guy'z database. We will auto automise those db for our user automatically when they pick postgres db database."

So: a user who writes `postgres()` gets a database that is set up for speed, with nothing to configure. ADR 0031 started this (memory settings). This ADR adds what measurement showed was missing.

## What ShipNode can and cannot copy

A managed service like PlanetScale is fast for four reasons. Only some are settings.

| Reason | In ShipNode |
|---|---|
| Local NVMe disks instead of network storage | Already true on the servers ShipNode targets (Hetzner and most VPS providers use local NVMe). Nothing to do |
| Settings sized to the machine | ADR 0031, extended here |
| A connection pooler (PgBouncer) in front | Yes, since ADR 0035 |
| Replicas for reads and failover | Not yet. One `postgres()` is one server |
| Query insights | `pg_stat_statements` and `shipnode accessory queries`, added here |

## What changed

A tuned `postgres()` (the default) is now also started with:

- `max_wal_size` from 2 to 16 GB by server memory, `checkpoint_timeout=15min`: checkpoints happen by the clock, not forced by write volume.
- `wal_compression=lz4` (PostgreSQL 15+, `on` otherwise), `wal_buffers` up to 64 MB.
- A background writer and an autovacuum that start earlier and work faster.
- `jit=off`.
- `shared_preload_libraries=pg_stat_statements`, `track_io_timing=on`, and the extension created in the `postgres` database.

New command: `shipnode accessory queries <name>` lists the statements the database spent the most time on.

`synchronous_commit` and `fsync` stay on. Turning them off is the cheapest way to a bigger number and loses committed data in a crash.

## Measured

Hetzner CCX33 (8 dedicated vCPU, 32 GB, local NVMe), PostgreSQL 17, pgbench with 150 million rows (22 GB), 64 clients. Mean of the runs in `bench/results/postgres-32gb.txt`.

| Settings | Read and write, tx/s | Read only, tx/s |
|---|---|---|
| PostgreSQL defaults | 11,477 | 73,576 |
| ShipNode before this ADR | 12,873 | 61,602 |
| New settings, without query tracking | 13,579 | 82,664 |
| New settings as shipped | 13,225 | 79,146 |

- Against the defaults: 15% more writes, 8% more reads.
- The settings of ADR 0031 alone were 16% slower than the defaults on reads right after a write load, because checkpoints forced by a 2 GB `max_wal_size` were still running. This ADR fixes that.
- Query tracking costs about 3% on writes and 4% on reads. It is kept on: knowing which query is slow is worth more to an app than 4%.

On a 4 GB server with 1.5 GB of data, no setting made a measurable difference (ADR 0031).

We did not run PlanetScale's own benchmark and make no claim of being as fast as PlanetScale.

## Consequences

- The first deploy after upgrading restarts each tuned `postgres()` once, because its settings changed.
- Up to 16 GB of disk can be used by the write-ahead log on a large server.
- After a crash PostgreSQL may need longer to start, because there is more log to replay.

## Open

- **PgBouncer.** Done in ADR 0035: a pooler next to every `postgres()`, reached through `DATABASE_POOL_URL`. `DATABASE_URL` stays direct.
- **Replicas and failover.**

## Measured on PostgreSQL 18.7 and 19.0 (2026-12-24)

With PlanetScale's tools (sysbench `oltp_read_only`, sysbench-tpcc) on 4 vCPU and 16 GB with data larger than memory, these settings gave 6% (18.7) and 9% (19.0) more queries per second on the TPCC-like workload, and 2% (18.7) and 7% (19.0) fewer on pure reads, against PostgreSQL's defaults. Query tracking is part of the read cost. Raw output and limits: `bench/results/postgres-18-19.txt`.

Followed up the same day on a second CCX23, read-only test only, one setting group removed at a time. Three pairs of runs: defaults 35,208 / 35,629 / 35,849, ShipNode's settings 33,756 / 35,190 / 35,036, so 2.5% apart on average, with runs of the same settings up to 4% apart. No single setting explains it: removing any one group (query tracking, I/O timing, shared memory, JIT off, planner costs, background writer) brought the result to within about 1% of the defaults. Tracking is the largest single piece, about 1%. The 7% of the first run was mostly differences between runs and servers. Raw output: `bench/results/postgres-19-read-settings.txt`.

## Version for new projects (2026-12-24)

Decided by the maintainer: "pin 18 for new projects".

`shipnode init` writes `postgres().version('18')`. A bare `postgres()` keeps its default of 17: PostgreSQL 18 cannot open a data folder written by 17, so changing the default would break every existing database on its next deploy. 18 was chosen over 19 because 19.0 was one month old.
