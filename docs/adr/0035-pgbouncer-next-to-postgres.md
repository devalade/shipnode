# 0035. PgBouncer next to every `postgres()`, with `DATABASE_POOL_URL`

Date: 2026-12-24

## Decision by the maintainer

> "add pgbouncer with DATABASE_POOL_URL. Before adding pgbouncer find what planetscale do to make their db faster."

## What PlanetScale does (read on 2026-12-24)

- **Storage.** Local NVMe disks instead of network disks: about 50 µs per read against 250 µs. This is their main speed claim. The servers ShipNode targets already have local NVMe.
- **Memory.** Their post "High memory usage in Postgres is good, actually" shows a node at 80% memory and calls it healthy. It is not a setting: it is `shared_buffers` plus the Linux page cache holding data. Linux does the same on any server, and ShipNode already sets `effective_cache_size` to count on it (ADR 0031).
- **Settings.** Sized to the instance. The settings in their Postgres 17 vs 18 post match ADR 0034 almost line by line.
- **Pooling.** A PgBouncer runs on the same node as every primary, on port 6432, in transaction mode only. Defaults: `default_pool_size 20`, `max_prepared_statements 200`, `query_wait_timeout 120`, `server_idle_timeout 600`, `server_lifetime 3600`. The direct port 5432 stays for schema changes, `LISTEN`, session settings, temporary tables, long transactions and `pg_dump`. They call pooling the best way to reduce memory used by connections.
- **Replicas.** Two, in other zones, for durability and failover. Not built in ShipNode.

## Decision

- Every `postgres()` gets a PgBouncer container, `<name>-pooler`, on the same server. `.pool(false)` leaves it out.
- It listens 1000 above the database's port (6432), bound to the same address as the database, and is opened by the firewall to the same servers.
- Transaction mode, with PlanetScale's defaults listed above and `max_client_conn 2000`.
- Connected apps get `DATABASE_POOL_URL` (and `<NAME>_POOL_URL`): the same login as `DATABASE_URL`, on the pooler's port.
- **`DATABASE_URL` stays direct.** Nothing changes for an existing app. An app opts in by reading `DATABASE_POOL_URL` for its queries and keeps `DATABASE_URL` for migrations and anything that needs a session.
- The pooler knows the superuser and each database role, with the passwords ShipNode already derives. Clients and the database both use SCRAM.

## How it is built

- Image `edoburu/pgbouncer`, pinned. PgBouncer publishes no official image.
- The database and the pooler share a Docker network named `shipnode-<name>`; the pooler reaches the database by container name.
- The config and user list travel base64-encoded in the container's environment and are written to files (mode 600) when it starts. A change replaces the container, like any accessory setting (ADR 0031).

## Verified

With the commands ShipNode generates, against Docker (PostgreSQL 19.0, PgBouncer 1.26.2):

- A query with the app's `DATABASE_POOL_URL` ran as the database role through the pooler. A wrong password was refused.
- 300 clients with prepared statements ran for 5 seconds through the pooler with 0 failed transactions; the database held 20 connections.
- A second run left both containers running.

Verified on 2026-12-24 through `shipnode setup` and `shipnode deploy` on a Hetzner server: the app received `DATABASE_POOL_URL`, a query through it worked, a wrong password was refused, and 300 clients ran 101,022 transactions with 0 failed over 20 database connections. The same 300 clients on `DATABASE_URL` were refused at PostgreSQL's limit of 100. Raw output: `bench/results/postgres-18-19.txt`.

## Consequences

- One more container per database (a few MB of memory).
- The first deploy after upgrading restarts each database once, because it joins the shared network.
- Through the pooler, `LISTEN`/`NOTIFY`, session-level `SET`, temporary tables and session advisory locks do not work. That is why the pooled URL is separate.
- A pooler does not make a query faster. It lets many app processes share few database connections, which matters for fleets and autoscaling.
