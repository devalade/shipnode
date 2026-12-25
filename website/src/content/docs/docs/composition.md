---
title: Composition
description: Describe servers, apps and databases as separate values and compose them into a deployment.
---

The composition API describes infrastructure as separate values: a server, a database, a backend. You connect them, pass them to `defineConfig`, and ShipNode works out what runs where and in which order. It is the config API: deploys, rollbacks, fleets and health checks are driven by the resources you declare.

## The short form

```ts
import { backend, defineConfig, postgres, server } from '@devalade/shipnode';

export default defineConfig([
  server('1.2.3.4'),
  backend('shop').domain('api.example.com').connect(postgres()),
]);
```

- `server(address)`: the address is the SSH host. It can be an IPv4 or IPv6 address, or a hostname such as `ssh.example.com` that points straight at the server.
- With one server, `.on()` is not needed. Everything runs on it.
- `postgres()` and `redis()` default their names to `database` and `cache`.
- `remotePath` defaults to `/var/www/<project name>`, the `name` in `package.json`.

## A single backend

```ts
import { server, backend, defineConfig } from '@devalade/shipnode';

export default defineConfig([
  server('203.0.113.10'),
  backend('api')
    .port(3000)
    .domain('api.example.com')
    .healthCheck('/health'),
]);
```

`server('203.0.113.10')` uses the address as the SSH host and connects as the `deploy` user, the user `shipnode setup` creates.

## A monorepo with a database

```ts
import { server, postgres, backend, frontend, worker, defineConfig } from '@devalade/shipnode';

const db = postgres();

const api = backend('api')
  .source('apps/api')
  .connect(db)
  .port(3000)
  .domain('api.example.com');

const dashboard = frontend('dashboard')
  .source('apps/dashboard')
  .connect(api)
  .domain('app.example.com');

const jobs = worker('jobs')
  .source('apps/worker')
  .connect(db)
  .start('node dist/worker.js');

export default defineConfig([server('203.0.113.10'), api, dashboard, jobs]);
```

`db` is not in the list: resources reached through `.on()` and `.connect()` are included automatically. The order of the list does not matter either. Here the database starts first, then `api`, then `dashboard`, because `dashboard` connects to `api`.

## A rolling fleet

```ts
import { server, fleet, backend, defineConfig } from '@devalade/shipnode';

const web = fleet('web')
  .add(server('web-1').ssh('10.0.0.1'))
  .add(server('web-2').ssh('10.0.0.2'));

const api = backend('api').on(web).port(3000).domain('api.example.com');

export default defineConfig([api]);
```

A fleet rolls one server at a time with blue-green on each. Add `.balancer()` to the fleet and ShipNode runs a Caddy load balancer for it; without it you bring your own. `.replicas(n)` on an app picks `n` servers from the fleet, and `.minReplicas(n)` on the fleet guards the roll. See [Load balancer](/docs/load-balancer/).

## Reusable components

Resources are ordinary values, so a component is a function:

```ts
function provider(name: string, port: number) {
  return backend(name)
    .source(`apps/${name}`)
    .connect(db)
    .port(port)
    .domain(`${name}.pay.example.com`);
}

const providers = [provider('mtn', 3001), provider('moov', 3002), provider('wave', 3003)];

export default defineConfig([providers, gateway]);
```

Every method returns a new value and leaves the one it was called on unchanged, so a shared base can be extended in several directions safely. Nested arrays are flattened. Calling a component twice with the same arguments is fine; two different definitions with the same name are an error.

## Resources

| Function | What it is | Methods |
|---|---|---|
| `server(name)` | A machine you reach over SSH | `.ssh(host, user?)`, `.privateAddress(address)`, `.port(n)`, `.identityFile(path)`, `.cloudflareAccess(proxyCommand?)` |
| `fleet(name)` | Servers that run the same apps, rolled one at a time | `.add(...servers)` |
| `backend(name)` | A Node.js app supervised by PM2, watt or orange | `.source`, `.on`, `.connect`, `.port`, `.domain`, `.healthCheck`, `.zeroDowntime`, `.blueGreenRetention`, `.start`, `.instances`, `.maxMemory`, `.process`, `.env`, `.prebuilt`, `.watt`, `.orange`, `.caddy`, `.plainHttp`, `.envFile`, `.sharedDirs`, `.sharedFiles`, `.keepReleases`, `.preDeploy`, `.postDeploy`, `.beforeFleet`, `.afterFleet` |
| `frontend(name)` | Static files served by Caddy | `.source`, `.on`, `.connect`, `.domain`, `.buildDir`, `.env`, `.caddy`, `.plainHttp`, `.envFile`, `.sharedDirs`, `.sharedFiles`, `.keepReleases`, `.preDeploy`, `.postDeploy`, `.beforeFleet`, `.afterFleet` |
| `worker(name)` | A long-running process without a port | `.source`, `.on`, `.connect`, `.start`, `.instances`, `.maxMemory`, `.placement`, `.env`, `.envFile`, `.sharedDirs`, `.sharedFiles`, `.keepReleases`, `.preDeploy`, `.postDeploy`, `.beforeFleet`, `.afterFleet` |
| `postgres(name)` | PostgreSQL in Docker on one server | `.on`, `.version` (default 17), `.password` (generated on the server without it), `.port` (default 5432), `.backup`, `.tune` |
| `redis(name)` | Redis in Docker on one server | `.on`, `.version` (default 7), `.password` (generated on the server without it), `.port` (default 6379) |
| `accessory(name)` | Any other Docker image | `.on`, `.version`, `.image`, `.port`, `.env`, `.volumes`, `.command`, `.healthCheck` |

`.source(dir)` is the app's directory inside the repository. `defineConfig` takes workspace-wide settings as a second argument: `remotePath`, `nodeVersion`, `pkgManager`, `installCommand`, `environment`, `cloudflare` and `registry`.

## Runtimes

By default a backend runs under PM2. Two other runtimes are available.

### watt

```ts
const api = backend('api')
  .watt({ main: 'dist/server.js', maxHeapUsed: '512M' });
```

Runs the app with `wattpm`, which spreads it over several worker threads on one port.

### orange

```ts
const edge = backend('edge')
  .orange({ config: 'wrangler.jsonc', build: 'npm run build' });
```

Runs a Cloudflare Workers–style app on your own server with OpenOrange.

A backend has one runtime. If you call both `.watt()` and `.orange()`, the last one wins.

## Upload a local build

```ts
const api = backend('api')
  .prebuilt(['.output', 'package.json']);
```

Use this when you build on your machine. ShipNode uploads only these paths and does not install or build on the server. Without arguments it uploads `.output` and `package.json`.

## SSH through Cloudflare

```ts
const production = server('203.0.113.10')
  .cloudflareAccess();

export default defineConfig([production, api], {
  cloudflare: { zone: 'example.com', tunnelName: 'production' },
});
```

`.cloudflareAccess()` makes ShipNode reach the server through Cloudflare Access instead of a direct SSH connection. The `cloudflare` option holds the settings `shipnode cloudflare` uses to set up the tunnel.

## Backups

```ts
const db = postgres()
  .backup({
    s3Bucket: 'my-backups',
    s3Endpoint: 'https://<account-id>.r2.cloudflarestorage.com',
    schedule: 'daily',
    strategy: 'restic',
  });
```

`shipnode backup` uses these settings to back up this database to your bucket. Only one database per config can have `.backup()`.

## Ports and domains

You don't have to choose ports. A backend without `.port()` gets a free one, and your app reads it from `process.env.PORT`:

```ts
const api = backend('api').domain('api.example.com');
```

The port stays the same between deploys, even when you add more apps.

If you do set ports, ShipNode checks them before it connects to anything. Two apps on one server with the same port, or two apps with the same domain, stop the deploy with an error.

## What `.connect()` does

`.connect()` tells ShipNode what an app needs. ShipNode starts those things first and gives the app their addresses as environment variables.

```ts
const db = postgres();
const cache = redis();

const api = backend('api').domain('api.example.com').connect(db, cache);
const web = frontend('web').domain('example.com').connect(api);
```

With this config:

| App | Gets |
|---|---|
| `api` | `DATABASE_URL=postgres://database:…@127.0.0.1:5432/database` and `REDIS_URL=redis://:…@127.0.0.1:6379` |
| `web` (at build time) | `API_URL=https://api.example.com` |

So in your code you only read `process.env.DATABASE_URL`, `process.env.REDIS_URL` or `process.env.API_URL`.

More rules:

- A server can run several databases or caches. Give each extra one its own port: `postgres('stats').port(5433)`. The connection URLs use that port.
- Each connection also gets a variable named after it: `DATABASE_URL` and `CACHE_URL` above, or `PAYMENTS_URL` for `backend('payments')`. Use these when an app connects to two databases or two backends.
- A backend connected to another backend gets `https://<domain>`, or `http://<address>:<port>` if it has no domain.
- A frontend runs in the browser, so it only gets backends that have a domain. A frontend also gets each URL as `VITE_<NAME>`, `NEXT_PUBLIC_<NAME>` and `PUBLIC_<NAME>`, so Vite, Next.js, Astro and SvelteKit read it without extra config. Your own `.env()` values always win.
- A frontend cannot connect to a database. ShipNode reports it as an error.

## Database passwords and roles

You do not set a database password. `postgres()` is complete:

- **The server makes the password.** The first deploy creates a random one on the database's server and keeps it in `/etc/shipnode/secrets/database`, readable by root only. Every later deploy, from any laptop or CI runner, reads it over SSH. Nothing to invent, store or share.
- **Apps are not superuser.** Connected apps log in as a normal role named after the resource (`database` here), which owns a database of the same name and cannot touch anything else.
- **Nothing else needs it.** `validate`, `plan`, `logs`, `status` and every command except `deploy` and `backup setup` run without reading the password.
- **`shipnode config show` hides secrets.** Add `--reveal` to print them.

To read the password yourself, run `sudo cat /etc/shipnode/secrets/database` on the server.

Options when you need them:

| Call | What it does |
|---|---|
| `.database('shop')` | Name the role and database `shop` instead of the resource name |
| `.databasePerApp()` | Give each connected app its own role and database, named after the app |
| `.password(process.env.DB_PASSWORD)` | Use your own password. Apps then log in as the `postgres` superuser unless you also call `.database()`. Change the value and the next deploy rotates it |

Switching an existing database from `.password()` to the short form changes the role and database apps use. Data in the old `postgres` database is not moved; dump and restore it first.

## Database settings and restarts

PostgreSQL ships with settings for a machine with almost no memory: 128 MB of shared buffers, whatever the server has. `postgres()` starts it with settings computed on the server it runs on.

| Setting | A server shared with apps | A server for the database only |
|---|---|---|
| Memory PostgreSQL plans for | Half of the server | All of the server |
| `shared_buffers` | 1/8 of the server's memory | 1/4 |
| `effective_cache_size` | 3/8 | 3/4 |
| `maintenance_work_mem` | 1/32, at most 2 GB | 1/16, at most 2 GB |
| `work_mem` | From 4 MB to 64 MB, by memory | Same rule, twice the memory |
| `random_page_cost`, `effective_io_concurrency` | 1.1 and 200, for SSD disks | Same |
| `max_wal_size` | 1/4 of the server's memory, from 2 GB to 16 GB of disk | 1/2, same limits |
| `checkpoint_timeout` | 15 minutes | Same |
| `wal_compression` | `lz4` (PostgreSQL 15 and later) | Same |
| Background writer, autovacuum | Write and clean up earlier and faster than the defaults | Same |
| `jit` | Off: it slows the short queries apps run | Same |
| Query tracking | `pg_stat_statements` is loaded | Same |
| Parallel workers | One per core, never fewer than PostgreSQL's defaults | Same |

On a 4 GB server shared with an app this gives `shared_buffers=476MB`. No value is ever set below PostgreSQL's own default.

ShipNode picks the column: the second one when no app runs on the database's server, the first one otherwise. To choose yourself:

```ts
postgres().tune('dedicated')  // plan for the whole server
postgres().tune('shared')     // plan for half of it
postgres().tune('off')        // PostgreSQL's own defaults
```

How much this helps depends on the server and the data. On an 8-core, 32 GB server with 22 GB of data we measured 15% more writes and 8% more reads than PostgreSQL's defaults. On a 4 GB server with 1.5 GB of data we measured no real difference. See the [benchmarks](/docs/benchmarks/#postgresql). `fsync` and `synchronous_commit` stay on: a committed transaction survives a crash.

To see which queries cost the most time:

```bash
shipnode accessory queries database
```

It lists the statements PostgreSQL spent the most total time on, with their call count and average time, across every database of that `postgres()`.

**A deploy does not restart the database.** The container of a database, a cache or any `accessory()` is replaced only when its image or one of its settings changed. A deploy that changes only your app prints `shipnode-database is unchanged, left running`, and open connections stay open. Resizing the server changes the computed settings, so the next deploy restarts the database once with the new ones.

## Connection pooling

Every `postgres()` comes with [PgBouncer](https://www.pgbouncer.org/) next to it. A connected app gets two addresses:

| Variable | Goes to | Use it for |
|---|---|---|
| `DATABASE_URL` | PostgreSQL, port 5432 | Migrations, `LISTEN`/`NOTIFY`, session settings, temporary tables, long transactions |
| `DATABASE_POOL_URL` | PgBouncer, port 6432 | The queries your app runs to answer requests |

Both use the same user, password and database. Nothing changes until your app reads `DATABASE_POOL_URL`.

```ts
// Queries go through the pool; migrations keep the direct address.
const pool = new Pool({ connectionString: process.env.DATABASE_POOL_URL ?? process.env.DATABASE_URL });
```

Why use it: PostgreSQL accepts 100 connections, and each one costs memory. With several app processes on several servers, each holding its own pool, that limit is reached quickly. PgBouncer accepts up to 2,000 app connections and lends them 20 database connections, one transaction at a time. It does not make a single query faster.

The pooler runs in transaction mode: a database connection is yours for one transaction. Prepared statements work. Things that need the same connection across transactions do not, so keep those on `DATABASE_URL`.

`postgres().pool(false)` leaves the pooler out.

## A replica and failover

```ts
const db = postgres().on(db1).replica(db2);
```

A second copy of the database runs on `db2` and follows the first. Apps connect through a name that ShipNode points at the primary, so `DATABASE_URL` stays the same when the primary changes.

If the first server is lost, run [`shipnode db promote`](/docs/commands/db/). The replica becomes the primary and apps reconnect to it. Failover is a command you run, not automatic. With one replica, replication is asynchronous: the last moment of writes can be lost.

```ts
const db = postgres().on(db1).replica(db2, db3);
```

With two replicas a write is confirmed only once one of them has it, so a failover loses no confirmed write. One replica can be down and writes continue.

The database servers and the servers of the apps that use the database need a private network. Give each one a `.privateAddress()`; ShipNode refuses the config otherwise.

## Sharing a database across servers

An app on one server can use a database on another:

```ts
const dbServer = server('db').ssh('203.0.113.5');
const webServer = server('web').ssh('203.0.113.6');

const db = postgres().on(dbServer);
const api = backend('api').on(webServer).connect(db);
```

`api` gets a `DATABASE_URL` that points at the `db` server. ShipNode opens the database port to the `web` server only. Every other machine on the internet is blocked.

If your provider gives servers a private network, add the private address. Traffic then stays off the public internet:

```ts
const dbServer = server('db').ssh('203.0.113.5').privateAddress('10.0.0.5');
const webServer = server('web').ssh('203.0.113.6').privateAddress('10.0.0.6');
```

## Checking a config

Run `shipnode graph` to see every resource, where it runs, what it depends on, and the deploy order, without connecting to any server. `shipnode graph --json` prints the same for scripts and AI agents. Problems are reported together, one per line, each naming the resource and what to change:

```text
server:b: has no address. Call .ssh("203.0.113.10").
app:y: does not say where it runs. Call .on(server) or .on(fleet).
accessory:database: needs a password. Call .
```

## Monorepos

Point each app at its folder with `.source()`:

```ts
const api = backend('api').source('apps/api');
const web = frontend('web').source('apps/web');
```

ShipNode then:

- finds your package manager from the lock file at the repository root;
- builds just that app with your workspace tool (Turborepo, Nx, pnpm, npm, yarn or bun);
- reuses files already uploaded for the other apps on the same server, so each deploy uploads less.

Give each app's `package.json` a `name`. Without one, ShipNode builds the whole repository.

## Coming from the 3.x builder

3.x builder configs keep working, but the builder is deprecated.

| 3.x builder | Composition |
| --- | --- |
| `shipnode.backend()` / `.frontend()` | `backend('name')` / `frontend('name')` |
| `.ssh({ host, user })` | `server('production').ssh(host)`, then `.on(production)`; `.ssh(host, 'root')` changes the user, and `.port(n)` / `.identityFile(path)` set the rest |
| `.deployTo(path)`, `.nodeVersion(v)`, `.pkgManager(pm)`, `.installCommand(cmd)`, `.cloudflare(opts)`, `.environment(name)` | Options object, the second argument of `defineConfig`: `{ remotePath, nodeVersion, pkgManager, installCommand, cloudflare, environment }` |
| `.pm2('name', { instances, maxMemory })` | The name goes in `backend('name')`; use `.instances(n)` and `.maxMemory('512M')` |
| `.worker({ name, command })` | `backend.process({ name, command })` or a separate `worker('name').start(command)` |
| `.runtime('watt', { main })` | `.watt({ main })`; `.orange({...})` stays `.orange({...})` |
| `.noHealthCheck()` | `.healthCheck(false)` |
| `.noZeroDowntime()` | `.zeroDowntime(false)` |
| `.zeroDowntime(altPort)` | `.zeroDowntime(altPort)` |
| `.appRoot(dir)` | `.source(dir)` |
| `.apps([a, b])` | `defineConfig([a, b], options)` |
| `.servers({ hosts: [...] })` + `.on('1.2.3.4', '1.2.3.5')` | `server('web-a').ssh('1.2.3.4')` ... and `.on(fleet('web').add(a, b))` |
| `.accessories({ postgres: {...} })` + `.dependsOn(['postgres'])` | `postgres('database').on(server)` and `.connect(db)`; `redis('cache')`; any other image: `accessory('name').image('...').port(n)` |
| `.database({...})` + `.backup({...})` | `postgres('database')...backup({...})` |
| `.build()` | Removed; the file ends with `export default defineConfig([...], { ... });` |
