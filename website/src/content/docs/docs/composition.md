---
title: Composition
description: Describe servers, apps and databases as separate values and compose them into a deployment.
---

The composition API describes infrastructure as separate values: a server, a database, a backend. You connect them, pass them to `defineConfig`, and ShipNode works out what runs where and in which order. It is the config API: deploys, rollbacks, fleets and health checks are driven by the resources you declare.

## A single backend

```ts
import { server, backend, defineConfig } from '@devalade/shipnode';

const production = server('production').ssh('203.0.113.10');

const api = backend('api')
  .on(production)
  .port(3000)
  .domain('api.example.com')
  .healthCheck('/health');

export default defineConfig([api]);
```

`.ssh(host, user)` defaults the user to `deploy`, the user `shipnode setup` creates.

## A monorepo with a database

```ts
import { server, postgres, backend, frontend, worker, defineConfig } from '@devalade/shipnode';

const production = server('production').ssh('203.0.113.10');

const db = postgres('database')
  .on(production)
  .password(process.env.DB_PASSWORD);

const api = backend('api')
  .source('apps/api')
  .on(production)
  .connect(db)
  .port(3000)
  .domain('api.example.com');

const dashboard = frontend('dashboard')
  .source('apps/dashboard')
  .on(production)
  .connect(api)
  .domain('app.example.com');

const jobs = worker('jobs')
  .source('apps/worker')
  .on(production)
  .connect(db)
  .start('node dist/worker.js');

export default defineConfig([api, dashboard, jobs], { remotePath: '/var/www/platform' });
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

A fleet rolls one server at a time with blue-green on each. See [Load balancer](/docs/load-balancer/).

## Reusable components

Resources are ordinary values, so a component is a function:

```ts
function provider(name: string, port: number) {
  return backend(name)
    .source(`apps/${name}`)
    .on(production)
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
| `postgres(name)` | PostgreSQL in Docker on one server | `.on`, `.version` (default 17), `.password` (required), `.backup` |
| `redis(name)` | Redis in Docker on one server | `.on`, `.version` (default 7) |
| `accessory(name)` | Any other Docker image | `.on`, `.version`, `.image`, `.port`, `.env`, `.volumes`, `.command`, `.healthCheck` |

`.source(dir)` is the app's directory inside the repository. `defineConfig` takes workspace-wide settings as a second argument: `remotePath`, `nodeVersion`, `pkgManager`, `installCommand`, `environment`, `cloudflare` and `registry`.

## Runtimes

By default a backend runs under PM2. Two other runtimes are available.

### watt

```ts
const api = backend('api')
  .on(production)
  .watt({ main: 'dist/server.js', maxHeapUsed: '512M' });
```

Runs the app with `wattpm`, which spreads it over several worker threads on one port.

### orange

```ts
const edge = backend('edge')
  .on(production)
  .orange({ config: 'wrangler.jsonc', build: 'npm run build' });
```

Runs a Cloudflare Workers–style app on your own server with OpenOrange.

A backend has one runtime. If you call both `.watt()` and `.orange()`, the last one wins.

## Upload a local build

```ts
const api = backend('api')
  .on(production)
  .prebuilt(['.output', 'package.json']);
```

Use this when you build on your machine. ShipNode uploads only these paths and does not install or build on the server. Without arguments it uploads `.output` and `package.json`.

## SSH through Cloudflare

```ts
const production = server('production')
  .ssh('203.0.113.10')
  .cloudflareAccess();

export default defineConfig([api], {
  cloudflare: { zone: 'example.com', tunnelName: 'production' },
});
```

`.cloudflareAccess()` makes ShipNode reach the server through Cloudflare Access instead of a direct SSH connection. The `cloudflare` option holds the settings `shipnode cloudflare` uses to set up the tunnel.

## Backups

```ts
const db = postgres('database')
  .on(production)
  .password(process.env.DB_PASSWORD)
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
const api = backend('api').on(production).domain('api.example.com');
```

The port stays the same between deploys, even when you add more apps.

If you do set ports, ShipNode checks them before it connects to anything. Two apps on one server with the same port, or two apps with the same domain, stop the deploy with an error.

## What `.connect()` does

`.connect()` tells ShipNode what an app needs. ShipNode starts those things first and gives the app their addresses as environment variables.

```ts
const db = postgres('database').on(production).password(process.env.DB_PASSWORD);
const cache = redis('cache').on(production);

const api = backend('api').on(production).domain('api.example.com').connect(db, cache);
const web = frontend('web').on(production).domain('example.com').connect(api);
```

With this config:

| App | Gets |
|---|---|
| `api` | `DATABASE_URL=postgres://postgres:…@127.0.0.1:5432/postgres` and `REDIS_URL=redis://127.0.0.1:6379` |
| `web` (at build time) | `API_URL=https://api.example.com` |

So in your code you only read `process.env.DATABASE_URL`, `process.env.REDIS_URL` or `process.env.API_URL`.

More rules:

- Each connection also gets a variable named after it: `DATABASE_URL` and `CACHE_URL` above, or `PAYMENTS_URL` for `backend('payments')`. Use these when an app connects to two databases or two backends.
- A backend connected to another backend gets `https://<domain>`, or `http://<address>:<port>` if it has no domain.
- A frontend runs in the browser, so it only gets backends that have a domain. To rename a variable for your framework, set it yourself: `.env({ VITE_API_URL: 'https://api.example.com' })`. Your own `.env()` values always win.
- A frontend cannot connect to a database. ShipNode reports it as an error.

Database passwords end up in a file on the server that only the deploy user can read.

## Database passwords and roles

- **Only deploys need the password.** `logs`, `status`, `graph`, `monitor` and other read-only commands work without `DB_PASSWORD`. `validate`, `plan`, `deploy` and `setup` still require it.
- **`shipnode config show` hides secrets.** Add `--reveal` to print them.
- **Changing the password is safe.** Change the value you pass to `.password()` and deploy. ShipNode updates the password inside Postgres on every deploy, so the database and the app's `DATABASE_URL` never drift apart.
- **Give apps their own role.** By default a connected app logs in as the `postgres` superuser. Add `.database()` and it gets a normal role instead:

```ts
const db = postgres('database')
  .on(production)
  .password(process.env.DB_PASSWORD)
  .database('shop');
```

`api` now gets `DATABASE_URL=postgres://shop:…@127.0.0.1:5432/shop`. The role `shop` owns the database `shop` and cannot touch anything else. Its password is derived from yours, so there is nothing extra to store.

Use `.databasePerApp()` when several apps share one Postgres but must not see each other's data. Each connected app gets a role and a database named after it.

Adding `.database()` to a Postgres that already holds data in the default `postgres` database does not move that data. Dump and restore it into the new database first.

## Sharing a database across servers

An app on one server can use a database on another:

```ts
const dbServer = server('db').ssh('203.0.113.5');
const webServer = server('web').ssh('203.0.113.6');

const db = postgres('database').on(dbServer).password(process.env.DB_PASSWORD);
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
accessory:database: needs a password. Call .password(process.env.DB_PASSWORD).
```

## Monorepos

Point each app at its folder with `.source()`:

```ts
const api = backend('api').on(production).source('apps/api');
const web = frontend('web').on(production).source('apps/web');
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
| `.zeroDowntime(altPort)` | `.zeroDowntime()` |
| `.appRoot(dir)` | `.source(dir)` |
| `.apps([a, b])` | `defineConfig([a, b], options)` |
| `.servers({ hosts: [...] })` + `.on('1.2.3.4', '1.2.3.5')` | `server('web-a').ssh('1.2.3.4')` ... and `.on(fleet('web').add(a, b))` |
| `.accessories({ postgres: {...} })` + `.dependsOn(['postgres'])` | `postgres('database').on(server).password(process.env.DB_PASSWORD)` and `.connect(db)`; `redis('cache')`; any other image: `accessory('name').image('...').port(n)` |
| `.database({...})` + `.backup({...})` | `postgres('database')...backup({...})` |
| `.build()` | Removed; the file ends with `export default defineConfig([...], { ... });` |
