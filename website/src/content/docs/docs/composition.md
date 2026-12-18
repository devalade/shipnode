---
title: Composition (preview)
description: Describe servers, apps and databases as separate values and compose them into a deployment.
---

The composition API describes infrastructure as separate values: a server, a database, a backend. You connect them, pass them to `defineConfig`, and ShipNode works out what runs where and in which order. It compiles to the same configuration the [builder](/docs/configuration/) produces, so deploys, rollbacks, fleets and health checks behave exactly as they do today.

It is a preview. The builder stays supported, and features not listed on this page still need it.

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

A fleet rolls one server at a time with blue-green on each, the same as `.servers()` and `.on([...])` in the builder. See [Load balancer](/docs/load-balancer/).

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
| `backend(name)` | A Node.js app supervised by PM2, watt or orange | `.source`, `.on`, `.connect`, `.port`, `.domain`, `.healthCheck`, `.zeroDowntime`, `.start`, `.instances`, `.env`, `.prebuilt`, `.watt`, `.orange`, `.preDeploy`, `.postDeploy` |
| `frontend(name)` | Static files served by Caddy | `.source`, `.on`, `.connect`, `.domain`, `.buildDir`, `.env`, `.preDeploy`, `.postDeploy` |
| `worker(name)` | A long-running process without a port | `.source`, `.on`, `.connect`, `.start`, `.instances`, `.env`, `.preDeploy`, `.postDeploy` |
| `postgres(name)` | PostgreSQL in Docker on one server | `.on`, `.version` (default 17), `.password` (required), `.backup` |
| `redis(name)` | Redis in Docker on one server | `.on`, `.version` (default 7) |

`.source(dir)` is the app's directory inside the repository. `defineConfig` takes workspace-wide settings as a second argument: `remotePath`, `nodeVersion`, `pkgManager` and `cloudflare`.

## Runtimes

### watt

```ts
const api = backend('api')
  .on(production)
  .port(3000)
  .watt({ main: 'dist/server.js', maxHeapUsed: '512M' });
```

The web app runs under `wattpm` with worker threads sharing its port. `.watt()` compiles to `runtime: 'watt'` and the `watt` settings.

### orange

```ts
const edge = backend('edge')
  .on(production)
  .port(3001)
  .orange({ config: 'wrangler.jsonc', build: 'npm run build' });
```

OpenOrange serves the app from `orange serve` against a Rivet engine on the server. `.orange()` compiles to `runtime: 'orange'` and lets the schema fill the remaining orange defaults.

Calling `.watt()` and `.orange()` on the same backend replaces the previous runtime and its settings. Both runtimes need a backend web app with a `.port()`.

## Prebuilt uploads

```ts
const api = backend('api')
  .on(production)
  .port(3000)
  .prebuilt(['.output', 'package.json']);
```

Uploads only the listed runtime paths built locally and skips remote install/build. Paths default to `.output` and `package.json`, and must be relative and inside the app root. Prebuilt applies to backend apps only.

## Cloudflare access

```ts
const production = server('production')
  .ssh('203.0.113.10')
  .cloudflareAccess('cloudflared access ssh --hostname %h');

const api = backend('api').on(production).port(3000).domain('api.example.com');

export default defineConfig([api], {
  cloudflare: { zone: 'example.com', tunnelName: 'production' },
});
```

`.cloudflareAccess(proxyCommand?)` sets `proxyMode: 'cloudflare'` on that server's SSH entry, with an optional proxy command. The workspace `cloudflare` composition option compiles to `config.cloudflare`.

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

`.backup()` compiles `config.backup` from those settings and sets `config.database` to that postgres on `127.0.0.1:5432` with the resource's password, which is what `shipnode backup` reads. Only one postgres per workspace can carry `.backup()`; a second reports a composition issue. Redis has no `.backup()`.

## Ports and domains

A backend without `.port()` gets one: a number between 4000 and 4999 derived from its name, moved up until it is free on its servers. Adding or reordering apps does not move it. The app receives it as `PORT`. Two apps on one server with the same `.port()`, or two apps with the same `.domain()`, are reported as issues before anything connects to a server.

## What `.connect()` does

For each connection on a backend or worker, ShipNode injects env vars into the app's compiled PM2 env. The variable prefix is the target resource name uppercased, with non-alphanumerics turned into `_`.

- **To a database:** the database is started before the app, the app gets `SHIPNODE_<NAME>_HOST` (for `postgres('database')`, `SHIPNODE_DATABASE_HOST`), and a URL:
  - Postgres: `<NAME>_URL=postgres://postgres:<urlencoded password>@<host>:5432/postgres`. If the app connects to exactly one postgres, `DATABASE_URL` is set to the same value too.
  - Redis: `<NAME>_URL=redis://<host>:6379`. If the app connects to exactly one redis, `REDIS_URL` is set to the same value too.
- **To another backend:** on each server, the app deploys after the backend it connects to, and gets `<NAME>_URL`: `https://<domain>` if that backend has a domain, otherwise `http://<host>:<port>` from its port.
- **To a worker or frontend:** adds nothing to the env.
- **From a frontend:** the frontend is built on your machine and runs in the browser, so its build gets public addresses only: `<NAME>_URL=https://<domain>` for each connected backend with a domain, and `API_URL` when there is exactly one. Values set with the frontend's `.env()` win, which is how you rename one for a framework (`.env({ VITE_API_URL: '...' })`). Connecting a frontend to a database is reported as an issue.

`<host>` is `127.0.0.1` when the target and the app run on the same single server, and otherwise the target server's private address if it has one (set with `.privateAddress()`), else its SSH host. Values you set with `.env({...})` always win over injected ones.

The compiled env, including database passwords, is written to `ecosystem*.config.cjs` inside each release with mode 600 (`umask 077` and `chmod 600`), so the password reaches the server only in mode-600 files owned by the deploy user.

## Sharing a database across servers

A server can declare a private address for app-to-app and app-to-accessory traffic while SSH keeps using its `.ssh(host)` address:

```ts
const dbServer = server('db').ssh('203.0.113.5').privateAddress('10.0.0.5');
const appServer = server('web').ssh('203.0.113.6').privateAddress('10.0.0.6');
```

When every app that connects to a `postgres()` or `redis()` runs on the accessory's own server, or nothing connects to it, the accessory binds to `127.0.0.1:<port>:<port>`. If an app on another server connects to it, the accessory binds to the accessory server's private address (`10.0.0.5:5432:5432`), or to `0.0.0.0:5432:5432` when that server has no `.privateAddress()`. Cross-server connection URLs and `SHIPNODE_<NAME>_HOST` use the target server's private address when set, else its SSH host.

A `0.0.0.0` bind would be reachable from anywhere, and Docker's published ports skip `ufw`. So `shipnode deploy` adds `DOCKER-USER` rules right after the container starts that allow only the consuming servers (`privateAddress ?? host`), and saves them across reboots. `shipnode plan` says so, and suggests giving the server a `.privateAddress()` to keep the port off the public interface. Hand-written 3.x configs that publish an accessory only on loopback while another server depends on it are still rejected by the schema.

## Checking a config

Run `shipnode graph` to see every resource, where it runs, what it depends on, and the deploy order, without connecting to any server. `shipnode graph --json` prints the same for scripts and AI agents. Problems are reported together, one per line, each naming the resource and what to change:

```text
server:b: has no address. Call .ssh("203.0.113.10").
app:y: does not say where it runs. Call .on(server) or .on(fleet).
accessory:database: needs a password. Call .password(process.env.DB_PASSWORD).
```

## Monorepos

`.source('apps/api')` maps to the app's `appRoot`. For an app inside a workspace:

- **Package manager.** Detection starts in the app directory and walks up to the nearest lock file, stopping at the repository (`.git`) or a `pnpm-workspace.yaml`. A root `pnpm-lock.yaml` is found from `apps/web` without setting `pkgManager`.
- **Workspace tool.** ShipNode detects `turbo.json` (Turborepo), `nx.json` (Nx), `pnpm-workspace.yaml` (pnpm), or a root `package.json` with `workspaces` (the lock file's manager). If the app's `package.json` has no `name`, the build falls back to the repository-root build.
- **Builds.** The build is filtered to the app's package name: `turbo run build --filter=<name>`, `nx run <name>:build`, `pnpm --filter "<name>..." run build`, `npm run build --workspace <appRoot> --if-present`, `yarn workspace <name> run build` or `bun run --filter <name> build`. Backends still install once at the repository root and then run the filtered build there, skipping when the app has no `build` script. Frontends build locally from the repository root with the same filtered command.
- **Output and transfer.** A frontend's build directory is detected inside `<appRoot>`, and `.buildDir()` is relative to `appRoot`. When several apps deploy to the same server, each rsync also passes `--copy-dest=../../../<sibling>/current` for sibling apps on that server, reusing files a sibling already uploaded.

## Not covered yet

Use the builder for these for now: custom accessories and extra PM2 processes inside one app.
