---
title: shipnode.config.ts
description: The typed config that drives every deploy.
---

Every ShipNode project has a `shipnode.config.ts` at the root. `shipnode init` generates it interactively; you can also write it by hand.

## Choose a runtime

Start with [PM2](/docs/pm2/) for a Node.js service, [wattpm](/docs/watt/) for worker threads, or [OpenOrange](/docs/orange/) to run a Cloudflare Worker on your own infrastructure.

## Minimal backend

```ts
import { backend, defineConfig, server } from '@devalade/shipnode';

export default defineConfig([
  server('203.0.113.10'),
  backend('api')
    .port(3000)
    .domain('api.example.com')
    .healthCheck('/health')
    .instances(2),
], {
  nodeVersion: '22',
  pkgManager: 'pnpm',
});
```

## Static frontend

```ts
import { defineConfig, frontend, server } from '@devalade/shipnode';

export default defineConfig([
  server('203.0.113.10'),
  frontend('web').domain('example.com').buildDir('dist'),
]);
```

## Multiple servers and accessories

Create one `server()` for each machine. Apps and Docker accessories pick where they run with `.on()`. The server name is its identity everywhere else.

```ts
import { backend, defineConfig, redis, server } from '@devalade/shipnode';

const web = server('web').ssh('203.0.113.10');
const data = server('data').ssh('203.0.113.20');

const cache = redis().on(data);

const api = backend('api')
  .on(web)
  .domain('api.example.com')
  .port(3000)
  .caddy({
    append: 'header X-Content-Type-Options "nosniff"',
  })
  .connect(cache);

export default defineConfig([api], {
  remotePath: '/var/www/api',
  registry: {
    server: 'ghcr.io',
    username: 'my-org',
    passwordEnv: 'REGISTRY_TOKEN',
  },
});
```

### Per-host settings

Each `server()` carries its own connection settings: `.ssh(host, user?)`, `.port(n)`, `.identityFile(path)` and `.cloudflareAccess(proxyCommand?)`. The user defaults to `deploy` and the port to `22`. Pass a second argument to `.ssh()` to override the user:

```ts
const a = server('web-a')
  .ssh('203.0.113.10')
  .port(2222)
  .identityFile('~/.ssh/id_ed25519');

const b = server('web-b')
  .ssh('203.0.113.20')
  .identityFile('~/.ssh/id_ed25519');

const c = server('web-c')
  .ssh('203.0.113.30', 'root')
  .port(2222)
  .identityFile('~/.ssh/id_ed25519');
```

Targets are single-host in this version (one host per app or accessory — an app on *several* hosts is a fleet, see the [load balancer guide](/docs/load-balancer)). ShipNode does not provision a load balancer, and Docker Compose is not used.

Accessory management commands:

```bash
shipnode accessory status
shipnode accessory logs redis --lines 200
shipnode accessory restart redis
shipnode accessory stop redis
shipnode accessory health redis
shipnode accessory queries database   # slowest queries of a postgres()
```

Registry passwords are read from environment variables on the remote host. If `REGISTRY_TOKEN` is missing remotely, accessory deploy fails before `docker login` with a clear error.

`shipnode deploy --dry-run` includes the generated Caddy site block for each app with a domain, including any appended directives.

## Method reference

**Resources**

| Resource | What it is |
|---|---|
| `server(name)` | A machine reached over SSH |
| `fleet(name).add(server, …)` | Several servers running the same app |
| `fleet(name).add(…).balancer(server?)` | Same, with a Caddy load balancer ShipNode manages (on the first server, or the one given) |
| `fleet(name).add(…).minReplicas(n)` | Deploy refuses to touch a healthy replica when fewer than `n` others are healthy |
| `fleet(name).provider(hetzner({ type, location, sshKeys }))` | Servers for this fleet are created by `shipnode scale` through a provider. `hetzner()` and `digitalocean()` are built in; any object implementing the provider contract works |
| `.autoscale({ min, max, load })` on an app | Instead of `.replicas(n)` on a fleet with a provider: `shipnode autoscale` moves the server count between `min` and `max` to keep load per core near `load` percent |
| `backend(name)` | A Node.js web app |
| `frontend(name)` | A static site, built locally |
| `worker(name)` | A long-running process with no port |
| `postgres(name)`, `redis(name)` | A database or cache in Docker |
| `accessory(name)` | Any other Docker image |

**Server**

| Method | Default | Description |
|---|---|---|
| `.ssh(host, user?)` | user `deploy` | SSH address and login user |
| `.port(n)` | `22` | SSH port |
| `.identityFile(path)` | your default key | SSH private key |
| `.privateAddress(address)` | — | Address other servers use to reach this one |
| `.cloudflareAccess(proxyCommand?)` | — | Connect through Cloudflare Access |

**Apps**

| Method | On | Default | Description |
|---|---|---|---|
| `.on(server \| fleet)` | all | the only server | Where it runs |
| `.replicas(n)` | all | every fleet server | Run on `n` servers picked from the fleet |
| `.source(dir)` | all | repository root | The app's folder in a monorepo |
| `.connect(...resources)` | all | — | Deploy after these and receive their addresses |
| `.domain(d)` | all | — | Domain for the Caddy site (HTTPS is automatic) |
| `.envFile(f)` | all | `.env` | Local .env file to upload (automatically on the first deploy) |
| `.env(record)` | all | — | Extra variables; a frontend gets them at build time |
| `.sharedDirs(dirs)` / `.sharedFiles(files)` | all | — | Paths kept across releases |
| `.keepReleases(n)` | all | `5` | Releases kept on the server |
| `.preDeploy(fn)` / `.postDeploy(fn)` | all | — | Hooks around the release switch |
| `.beforeFleet(fn)` / `.afterFleet(fn)` | all | — | Hooks that run once per roll |
| `.plainHttp()` / `.caddy({ append })` | all | — | Serve HTTP only; add raw Caddy directives |
| `.port(n)` | backend | a free port | Port the web process listens on |
| `.start(cmd)` | backend, worker | from `package.json` | Start command |
| `.instances(n \| 'max')` | backend, worker | `1` | Copies on each server. `'max'` is one per CPU core, counted on each server at deploy. A backend's copies listen on `n` ports counting up from its port, and Caddy balances across them |
| `.maxMemory(limit)` | backend, worker | — | Restart above this, e.g. `'512M'` |
| `.healthCheck(path, opts?)` | backend | any response below 500 passes | Require 2xx/3xx from a path; `opts` are `timeout`, `retries`, `startupDelay` |
| `.healthCheck(false)` | backend | — | Skip the health check |
| `.zeroDowntime(on?)` | backend | automatic with a domain | Force blue-green on, or `false` to recreate processes |
| `.blueGreenRetention('warm' \| 'rollback' \| 'none')` | backend | `'warm'` | What happens to the old colour after the switch |
| `.process({ name, command, … })` | backend | — | Extra process shipped with the backend |
| `.prebuilt(paths?)` | backend | — | Upload a local build instead of building on the server |
| `.watt({ main })` / `.orange({ config })` | backend | PM2 | Alternative runtimes |
| `.placement('primary')` | worker | `'all'` | Run on the first fleet server only |
| `.buildDir(dir)` | frontend | auto-detected | Build output folder |

**Services**

| Method | On | Description |
|---|---|---|
| `.on(server)` | all | Where it runs |
| `.version(v)` | postgres, redis | Image tag |
| `.password(value)` | postgres | Optional. Without it the server generates and keeps the password. With it, change the value and the next deploy rotates it |
| `.database(name)` | postgres | Name of the role and database apps get (default: the resource name) |
| `.databasePerApp()` | postgres | Give each connected app its own role and database |
| `.backup(opts)` | postgres | S3 / R2 backups (snapshot or incremental restic) |
| `.tune(mode)` | postgres | `'shared'`, `'dedicated'` or `'off'`. PostgreSQL settings sized to the server's memory and cores. Without it: `dedicated` when no app runs on the same server, `shared` otherwise |
| `.pool(false)` | postgres | Leaves out PgBouncer. Without it, PgBouncer runs next to the database and connected apps get `DATABASE_POOL_URL` beside `DATABASE_URL` |
| `.image(ref)`, `.port(n)`, `.env(record)`, `.volumes(mounts)`, `.command(cmd)`, `.healthCheck(cmd)` | accessory | Docker settings |

**Workspace** — the second argument of `defineConfig`

| Option | Default | Description |
|---|---|---|
| `remotePath` | `/var/www/<project name>` | Remote deploy path |
| `nodeVersion` | `lts` | Node version (via mise) |
| `pkgManager` | auto-detected | `npm` \| `yarn` \| `pnpm` \| `bun` |
| `installCommand` | from the package manager | Install command run on the server |
| `environment` | `production` | Name passed to hooks as `env` |
| `cloudflare` | — | Cloudflare Tunnel config |
| `registry` | — | Private Docker registry login |

Backend apps with both `.domain(...)` and a PM2 web `.port(...)` use blue-green deploys by default. The alternate port defaults to a less commonly occupied value offset by 10,000 (`3000 → 13000`), with a subtraction near the top of the TCP range. They temporarily need about 2× the web process memory while both colours are resident. Backends without a domain and worker-only apps use PM2 recreate. Use `.zeroDowntime(false)` to opt out.

## Aliases

`shipnode run` matches its first argument against the alias map and expands it. Useful for one-off operational commands you don't want to memorize.

```ts
const aliases = {
  migrate: 'pnpm prisma migrate deploy',
  seed:    'pnpm tsx scripts/seed.ts',
  repl:    'node --experimental-repl-await',
};
```

Now on the server:

```bash
npx shipnode run "migrate"
# -> runs `pnpm prisma migrate deploy` inside the current release
npx shipnode run "seed"
```

Anything after the alias name is appended to the expanded command, so `shipnode run "migrate --create-only"` works.

## Hooks

Hooks let you run logic on the server at well-defined points in the deploy. They receive a typed context with the resolved config and a server-side `exec` helper that runs inside the release directory with the project's environment loaded.

```ts
import { backend, defineConfig, server } from '@devalade/shipnode';

const production = server('production').ssh('203.0.113.10', 'root');

const api = backend('api')
  .port(3000)
  .preDeploy(async (ctx) => {
    // Runs inside the new release, before PM2 reload + health check.
    await ctx.exec('pnpm prisma migrate deploy');
  })
  .postDeploy(async (ctx) => {
    // Runs after the release is healthy.
    await ctx.exec('curl -X POST $SLACK_WEBHOOK -d \'{"text":"deployed"}\'');
  });

export default defineConfig([production, api]);
```

### When each hook runs

| Hook | Timing |
|---|---|
| `preDeploy` | After install + build + symlink flip, **before** PM2 reload and the health check. Throw to abort the deploy — the symlink rolls back. |
| `postDeploy` | After the health check passes. Failures here log but do not roll back the release. |

### The context

```ts
type HookFn = (ctx: HookContext) => Promise<void> | void;

interface HookContext {
  config: ShipnodeConfig;            // the resolved config for this deploy
  app: ShipnodeApp;                  // the app being deployed
  release: string;                   // the new release id (timestamp directory name)
  releasePath: string;               // the new release directory (absolute path on the server)
  env: string;                       // config.environment, or 'production' by default
  exec(cmd: string,
       options?: { cwd?: string; env?: Record<string, string>; timeout?: number }
  ): Promise<{ stdout: string; stderr: string; exitCode: number }>;
}
```

`ctx.exec` runs the command on the **remote** server, in the new release directory (or `<release>/<appRoot>` when `appRoot` is set), with `mise` in `PATH` (so `node`, `pnpm`, etc. are available). `options.cwd` is resolved relative to that hook directory unless absolute. `options.env` is passed as explicit environment, so it wins over the uploaded `.env` file, and `options.timeout` is forwarded to the remote executor. Stdout streams to your terminal prefixed with `│`. Non-zero exit throws — that's enough to fail the deploy from a `preDeploy` hook.

See [Recipes](/docs/recipes/) for ready-to-paste hook patterns (Prisma migrations, Slack notifications, Sentry releases, CDN purge, cache priming).

## Where the config can live

Default: `./shipnode.config.ts`. Override with `--config <path>` on any command — useful for multi-environment setups (see [Multi-environment](/docs/environments/)).
