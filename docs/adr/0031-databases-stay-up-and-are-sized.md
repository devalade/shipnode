# A deploy leaves the database running, and `postgres()` is sized to its server

## Context

Found while benchmarking on real Hetzner servers, 2026-12-23.

- Every `shipnode deploy` ran `docker rm -f` and `docker run` for every accessory. So every deploy restarted PostgreSQL and Redis and dropped every open connection, even when only the app changed.
- `postgres()` started PostgreSQL with its own defaults: 128 MB of shared buffers and plans made for a spinning disk, on any server.
- The deploy output printed the full PM2 process list, which contains `DATABASE_URL` with the password. That output ends up in CI logs.
- Each deploy reloaded Caddy even when no site file had changed. A reload closes idle client connections, and a client that sends a request at that moment gets a closed connection.

## Decision

**Accessory containers**

- The container of an accessory is replaced only when its image or one of its settings changed. The container carries a `shipnode.spec` label: a hash of everything it was started with. Deploy still pulls the image, then compares the label, the image id and "is it running" with what it wants. Same on all three: the container is left alone and deploy says so.
- A new image under the same tag still replaces the container, as before. A stopped container is started again, as before.

**PostgreSQL settings**

- `postgres()` passes settings computed on the server when the container starts, from its memory and its cores. The formulas are in `src/services/postgres-tuning.ts` and in the composition docs.
- Two sizes. `shared`: PostgreSQL plans for half of the server's memory, because apps run there too. `dedicated`: it plans for all of it.
- ShipNode picks `dedicated` when no app runs on the database's server, and `shared` otherwise. `.tune('shared' | 'dedicated' | 'off')` overrides it. `off` gives PostgreSQL's defaults.
- No value is set below PostgreSQL's own default, so a very small server loses nothing.
- The server's memory and cores are part of the container's spec. A resized server gets new settings, and one restart, on the next deploy.
- The container also gets a larger `/dev/shm`. Docker's 64 MB makes parallel queries fail.
- It is on by default. The first deploy after upgrading restarts each database once, to add the label and the settings.
- Not done: `synchronous_commit=off`. It would multiply write speed and can lose the last moments of committed data in a crash. That is the user's choice, not a default.

**Deploy output**

- The process list is read without being printed.
- Every printed line of remote output has the password of a URL with credentials replaced by `***`.

**Caddy**

- A site file is written only when its contents differ, and Caddy is reloaded only when a file was written since the last reload (or Caddy is not running).

## Also fixed in the same test

- A deploy to a server where the project folder cannot be created was reported as "Deployment already in progress". It now says to run `shipnode setup`, and that a renamed project still has its old folder.
- A deploy from a folder without `package.json` failed on the server, after the upload, with an error from the package manager. It now stops before the upload and explains `.source()`.

## Measured on real Hetzner servers, 2026-12-23

One CPX22 (2 vCPU, 4 GB) running the app and PostgreSQL 17. Raw output in `bench/results/`.

- Two deploys in a row: the second printed `shipnode-database is unchanged, left running`, and the container's start time did not change.
- A deploy while 500 requests per second read from the database for 70 seconds: 34,998 answered, 2 lost on a connection closed during the Caddy reload that switches releases.
- Tuned settings against PostgreSQL's defaults, pgbench at scale 100 (1.5 GB of data), median of three 60 second runs:
  - read-write: 4,631 against 4,539 transactions per second
  - read-only: 39,523 against 39,124
- So at this size the settings change nothing that can be measured. All the data fits in the server's memory either way. They are kept because the defaults are known to hold PostgreSQL back on larger servers and larger data, which was not measured here.

## Status

Accepted. Verified on real servers as described above. Not measured: a server with more memory than 4 GB, and data larger than memory.
