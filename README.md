<p align="center">
  <a href="https://shipnode.dev/"><img src="website/public/shipnode-mark.svg" width="84" height="84" alt="ShipNode home"></a>
</p>

<h1 align="center">ShipNode</h1>

<p align="center">Deploy Node.js apps and compatible Cloudflare Workers to your own servers over SSH.</p>

<p align="center">
  <a href="https://shipnode.dev/docs/quick-start/">Quick start</a> ·
  <a href="https://shipnode.dev/docs/">Documentation</a> ·
  <a href="https://www.npmjs.com/package/@devalade/shipnode">@devalade/shipnode</a>
</p>

[![ShipNode homepage showing the install and deployment commands and detected frameworks](website/public/landing-page.png)](https://shipnode.dev/)

## Install

```bash
npm install -g @devalade/shipnode
```

## Quick start

For a new project with a detected framework and a fresh Ubuntu or Debian VPS, run this from the project root with your server address.

```bash
shipnode up 203.0.113.10 --domain app.example.com
```

The domain is optional. You need root SSH access and a default local SSH key pair. Review the detected app, server and key before confirming. Shipnode writes the config, provisions the server, grants the deploy user passwordless sudo and deploys the app. The first backend deploy can upload your local `.env`. Subsequent releases use `shipnode deploy`.

To choose the app type yourself or review the config before provisioning, run each step separately.

```bash
shipnode init     # asks for your server's IP (and a domain, if you have one)
shipnode setup    # once per server: installs Node, PM2, Caddy, creates a 'deploy' user
shipnode deploy   # every time you ship
```

That's it. All you need is a fresh Ubuntu/Debian VPS you can `ssh root@<ip>` into with your key.

- `setup` logs in as `root` the first time, because the `deploy` user it creates doesn't exist yet. After that, everything runs as `deploy`.
- On the first deploy, your local `.env` is uploaded to the server. After you change it, run `shipnode env` to push it again.
- The health check passes once your app answers HTTP on its port. Add `.healthCheck('/health')` to the backend to require a real 2xx from a specific route.
- `shipnode harden` (optional) disables root and password SSH and turns on a firewall.

## Configuration

`shipnode init` creates a `shipnode.config.ts` in your project root. A config is a list of **resources**: servers, apps and the services they use. Each is a plain value you name, pass around and connect.

### One app

```ts
import { backend, defineConfig, server } from '@devalade/shipnode';

export default defineConfig([
  server('1.2.3.4'),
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

With one server everything runs on it, so `.on()` is not needed. A backend without `.port()` gets a free port. `remotePath` defaults to `/var/www/<name in package.json>`. The server can be an IPv4 or IPv6 address, or a hostname such as `ssh.example.com` that points straight at it.

Every method returns a new resource, so keep the result: `const api = backend('api').port(3000)`. Calling `api.port(3000)` on its own line changes nothing.

### Several apps, a database and a cache

```ts
import { backend, defineConfig, frontend, postgres, redis, server, worker } from '@devalade/shipnode';

const db = postgres();
const cache = redis();

const api = backend('api')
  .source('apps/backend')
  .domain('api.example.com')
  .connect(db, cache)
  .preDeploy(async ({ exec }) => exec('node ace.js migration:run --force'));

const jobs = worker('jobs').source('apps/jobs').connect(cache);

const web = frontend('web')
  .source('apps/frontend')
  .domain('www.example.com')
  .connect(api);

export default defineConfig([server('1.2.3.4'), web, api, jobs], {
  nodeVersion: '22',
  pkgManager: 'pnpm',
});
```

- `.connect()` deploys the target first and hands the app its address: `api` gets `DATABASE_URL` and `REDIS_URL`, and the `web` build gets `API_URL`. See [Composition](https://shipnode.dev/docs/composition/) for every variable.
- A backend without `.port()` gets a free port.
- Resources reached through `.on()` and `.connect()` are included without being listed.
- Each app gets its own release directory, Caddy site, PM2 ecosystem and health check. Deploy everything with `shipnode deploy`, or one app with `shipnode deploy --app api`.
- `shipnode graph` prints the resources, where they run and the deploy order without connecting to a server.

### Opt-in: wattpm runtime

Run the web app as worker threads sharing one port (`SO_REUSEPORT`) instead of PM2 processes — no supervisor in the request path and no per-process V8 duplication. PM2 remains the default.

```ts
const api = backend('api')
  .port(3000)
  .domain('api.example.com')
  .instances(4)                       // worker threads
  .maxMemory('512M')
  .watt({ main: 'dist/server.js' })   // file each thread loads; must listen on process.env.PORT
  .process({ name: 'mailer', command: 'node dist/worker.js' }); // runs as its own systemd unit
```

Shipnode installs `wattpm` and `@platformatic/node` for you if your app doesn't list them; add them to your own dependencies to pin the versions. Zero-downtime blue-green, `rollback`, `logs`, `stop` and `env` work as with PM2; supervision is systemd (`shipnode-<app>[-<colour>]`). Scaling past one worker needs Linux. See `docs/adr/0009-watt-runtime.md` for the trade-offs.

### OpenOrange apps (Cloudflare Workers on your server)

Deploy a Worker built for Cloudflare to your own VPS with [OpenOrange](https://www.npmjs.com/package/open-orange). Durable Objects, D1 and KV are stored in a Rivet engine that shipnode runs on each server (`shipnode-rivet`, loopback only).

```ts
const game = backend('game')
  .port(3010)
  .domain('game.example.com')
  .orange({ config: 'wrangler.deploy.jsonc' })  // the config `orange deploy` packages
  .plainHttp();                                 // only behind Cloudflare's Flexible mode
```

The app needs `open-orange` in its devDependencies. `shipnode setup` installs Docker for the engine; `deploy` builds locally, packages with `orange deploy --dry-run`, uploads the release, and runs `orange serve` under PM2 with the usual blue-green flip. Configs using `images`, `vectorize` or `artifacts` are refused: OpenOrange cannot run them. Keep apps with state on one server. See `docs/adr/0011-orange-runtime-and-effect.md`.

### Web + workers

There are two ways to run a long-running process next to a web app.

A `worker()` is its own app: its own source folder, releases and deploys.

```ts
const jobs = worker('jobs').source('apps/jobs').start('node dist/worker.js');
```

`.process()` adds a process inside a backend. It ships with the backend's code and restarts with it.

```ts
const api = backend('myapp')
  .port(3000)
  .instances(2)
  .process({ name: 'mailer', command: 'node dist/worker.js' })
  .process({ name: 'cron', command: 'node dist/cron.js', env: { JOB: 'cleanup' } });
```

After deploy, `shipnode status` lists every process, and `shipnode restart` / `stop` / `logs` operate on the whole deployment by default. Use `--process <name>` to target a single one (use the short name from your config — shipnode handles the PM2-side naming):

```bash
shipnode logs --process mailer
shipnode restart --process cron
```

> **Note on PM2 naming.** PM2 has a flat global namespace, so two deployments on the same host with a `mailer` entry would collide. To prevent that, shipnode prefixes extra process names with the app name when registering them with PM2. `backend('api')` with `.process({ name: 'mailer' })` shows up in `pm2 list` as `api` and `api-mailer`. You always use the short name (`mailer`) in shipnode commands.

### Multiple environments (staging, production, …)

Every command takes `--config <path>`, so keep one config file per environment and share the parts that are the same as ordinary functions.

```ts
// shipnode.shared.ts
import { backend, defineConfig, server } from '@devalade/shipnode';

export function environment(name: string, host: string, domain: string, instances: number) {
  const box = server(name).ssh(host);
  const api = backend(`myapp-${name}`)
    .on(box)
    .port(3000)
    .domain(domain)
    .envFile(`.env.${name}`)
    .instances(instances);
  return defineConfig([api], { remotePath: `/var/www/${name}`, environment: name });
}
```

```ts
// shipnode.staging.config.ts
import { environment } from './shipnode.shared';

export default environment('staging', 'staging.example.com', 'staging.example.com', 1);
```

```ts
// shipnode.production.config.ts
import { environment } from './shipnode.shared';

export default environment('production', 'prod.example.com', 'api.example.com', 2);
```

```bash
shipnode deploy   --config shipnode.staging.config.ts
shipnode logs     --config shipnode.staging.config.ts
shipnode rollback --config shipnode.production.config.ts --app myapp-production
```

Distinct app names (`myapp-staging`, `myapp-production`) keep the processes apart if you ever put both environments on one host.

### Frontend apps

```ts
import { defineConfig, frontend, server } from '@devalade/shipnode';

export default defineConfig([
  server('1.2.3.4'),
  frontend('site').domain('example.com').buildDir('dist'),
]);
```

### Horizontal scaling (fleets)

Put an app on a `fleet()` and it runs on every server in it, deployed by rolling through the replicas one at a time. Blue-green runs *within* each replica, so a replica keeps serving until the new release passes its health check — nothing is taken out of rotation to deploy it.

```ts
import { backend, defineConfig, fleet, postgres, server } from '@devalade/shipnode';

const a = server('web-a').ssh('1.2.3.4');
const b = server('web-b').ssh('1.2.3.5');
const dbServer = server('db').ssh('1.2.3.6');

const db = postgres().on(dbServer);

const api = backend('api')
  .on(fleet('web').add(a, b))
  .port(3333)
  .domain('api.example.com')
  .connect(db)
  .process({ name: 'mailer', command: 'node dist/worker.js' })
  .process({ name: 'cron', command: 'node dist/cron.js', placement: 'primary' })
  .beforeFleet(async ({ exec }) => { await exec('pnpm db:apply'); });

export default defineConfig([api], { remotePath: '/var/www/example' });
```

`shipnode deploy` now rolls: deploy the first replica (blue-green, health-checked) → deploy the next → … The server name is its identity everywhere — `--on web-a`, status output — and the order of `.add()` is the roll order.

**ShipNode can run the load balancer.** Add `.balancer()` to the fleet and deploy puts a Caddy load balancer on the first server (or on `.balancer(server('203.0.113.20'))`): it holds the certificate, health-checks each replica, and retries on another replica when one fails. Point DNS at that server. It is one server, so it is a single point of failure; for higher availability bring your own.

**Or you bring the load balancer.** Shipnode never talks to it. Point your Hetzner / DigitalOcean / ALB / nginx load balancer at each replica on port 80 and set its health check to your app's own health path (e.g. `/health`). No provider APIs, no credentials, and no shipnode-specific settings on the load balancer — the full setup and verification walkthrough is in the [load balancer guide](https://shipnode.dev/docs/load-balancer).

Blue-green is enabled automatically for fleet backends: a replica boots the new release on its idle colour, health-checks it, and only then does Caddy's upstream flip — so a bad release never reaches your users and the fleet never skips a beat mid-roll.

Replicas serve plain HTTP and never request a certificate — five replicas all asking for the same name would race Let's Encrypt. **TLS terminates at your load balancer.**

> **Give a fleet app a `.domain()`.** Your load balancer forwards the client's `Host` header, so each replica has to recognise it. Shipnode configures the replica to answer on every interface on port 80 (which is what the LB's health check dials) and on the domain (for forwarded traffic) — over plain HTTP, so no replica ever requests a certificate.

Each replica installs and builds, so a three-replica roll takes roughly three times a single deploy. `shipnode ci github` sizes the workflow timeout accordingly.

#### Hooks that must run once

`preDeploy` runs **once per replica** — a migration there runs three times on a three-server fleet. Use `.beforeFleet()` (runs on the first replica, before the new code goes live anywhere) and `.afterFleet()` (runs on the last, once every replica is updated). A roll that fails partway never reaches `afterFleet`.

#### Workers that must run once

`.process({ placement: 'primary' })` and `worker('cron').placement('primary')` pin a process to the first server in the fleet. Use it for crons and schedulers, where N copies means every job fires N times. Queue workers competing for jobs want the default (`'all'`).

#### Talking to services on another server

`.connect(db)` gives the app a `DATABASE_URL` that already points at the right machine: `127.0.0.1` when the database is on the same server, the other server's address when it is not. Moving Postgres to its own box is a one-line change to `.on()`.

If your provider gives servers a private network, declare it and traffic stays off the public internet:

```ts
const dbServer = server('db').ssh('1.2.3.6').privateAddress('10.0.0.6');
```

> **Deploy closes the port to everyone else.** Docker publishes container ports straight past UFW — a `ufw allow from …` rule is accepted, shows in `ufw status`, and restricts nothing. So `shipnode deploy` writes `DOCKER-USER` rules right after the service starts, the chain Docker actually consults, allowing only the servers whose apps connect to it. `shipnode harden` adds the matching UFW rules.

#### Fleet commands

```bash
shipnode deploy                      # roll every replica
shipnode deploy --on web-a           # deploy one replica
shipnode status                      # per-replica release, flags skew
shipnode rollback --app api          # roll the rollback across the fleet
```

`shipnode status` is what tells you a roll died halfway: it compares replicas and reports which ones are on which release.

See [ADR-0007](docs/adr/0007-fleet-replication.md) and [ADR-0008](docs/adr/0008-reactive-health.md) for the design and its limits.

### Other services

`postgres()` and `redis()` are built in. Anything else that runs as a Docker image is an `accessory()`:

```ts
const search = accessory('search')
  .image('getmeili/meilisearch:v1.11')
  .port(7700)
  .volumes(['shipnode-search-data:/meili_data']);

const api = backend('api').connect(search); // gets SEARCH_HOST and SEARCH_PORT
```

### All options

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
| `.ssh(host, user?)` | user `deploy` | Only needed when the name is not the address, or to change the user |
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
| `.connect(...resources)` | all | — | Deploy after these and receive their addresses; a frontend also gets VITE_, NEXT_PUBLIC_ and PUBLIC_ forms |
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
| `.zeroDowntime(on?)` | backend | automatic with a domain | Force blue-green on, `false` to recreate processes, or a number to choose the alternate port |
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
| `.replica(server)` | postgres | A second copy on another server. `shipnode db promote` makes it the primary; apps follow without a change. `.replica(a, b)` makes writes wait for one of two copies. Needs `.privateAddress()` on the servers |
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
| `aliases` | — | Short names for `shipnode run` |

### Coming from the 3.x builder

Configs written with `shipnode.backend()…build()` keep working, but the builder is deprecated and new settings land on resources only. [Composition](https://shipnode.dev/docs/composition/) has the mapping.

## Commands

### Core

```bash
shipnode init                  # Generate shipnode.config.ts interactively
shipnode setup                 # Install Node, PM2, Caddy, fail2ban on server
shipnode deploy                # Deploy (zero-downtime by default)
shipnode deploy --dry-run      # Preview without making changes
shipnode deploy --skip-build   # Skip local build step
shipnode deploy --verbose      # Show the output of every remote command
shipnode deploy --watch        # Deploy once, then sync + reload on every save
shipnode deploy --on web-a     # Deploy one server (or one replica of a fleet)
shipnode doctor                # Check local + remote config
shipnode doctor --security     # Run security audit
shipnode status                # PM2 status; for a fleet, per-replica release + skew
```

### Release management

```bash
shipnode rollback              # Roll back to the previous release (rolls across a fleet)
shipnode rollback --steps 3    # Roll back 3 releases
shipnode rollback --on 1.2.3.4 # Roll back one replica
```

### Environment

```bash
shipnode env                   # Upload local .env to server
shipnode run "npm run migrate" # Run a one-off command on the server
shipnode run bash              # Open an interactive shell
```

### Process management

```bash
shipnode logs                       # Tail PM2 logs for the whole deployment
shipnode logs --process mailer      # Tail logs for one app
shipnode logs --lines 500           # Show 500 lines
shipnode restart                    # Reload every app with --update-env
shipnode restart --process mailer   # Reload one app
shipnode stop                       # Stop every app in the deployment
shipnode stop --process mailer      # Stop one app
shipnode dashboard                  # Deploy, roll back, restart and read logs by clicking, in the terminal
shipnode monitor                    # Live numbers and logs across every server
```

### Security & maintenance

```bash
shipnode harden                # SSH hardening, UFW firewall, fail2ban
shipnode unlock                # Clear a stuck deployment lock
shipnode prune                 # Remove what the config no longer places on a server (asks first)
shipnode scale                 # Create or delete provider servers to match .replicas(n) (needs the provider's token)
shipnode autoscale             # One pass: measure load, add or remove provider servers between .autoscale() limits
```

### Users

`shipnode setup` bootstraps a `deploy` user by default (using `${ssh.identityFile}.pub`) and grants it passwordless sudo — this is the account subsequent `harden` and `deploy` runs authenticate as. Add teammates via:

```bash
shipnode user add alice --key ~/keys/alice.pub --sudo
shipnode user add ci    --key ~/keys/ci.pub                 # no sudo
```

This writes `.shipnode/users.yml` and syncs the entry to the server in one step. Add `--no-sync` to only write locally.

You can also edit `.shipnode/users.yml` by hand and run `shipnode user sync`:

```yaml
- username: alice
  publicKey: ssh-ed25519 AAAA... alice@laptop
  sudo: true
- username: bob
  publicKey: ssh-ed25519 AAAA... bob@laptop
```

```bash
shipnode user sync             # Create/update users from users.yml
shipnode user list             # List non-system users on server
shipnode user remove alice     # Remove a user
```

### Backups

Two strategies are supported:

- **`snapshot`** (default) — full `pg_dump` + `tar.gz` uploaded via `aws s3` each run. Simple, no client-side state, back-compat with pre-3.1 configs.
- **`restic`** — streams `pg_dump` straight into a [restic](https://restic.net/) repository on any S3-compatible store. Block-level dedup + client-side encryption + retention → daily incrementals are typically 1–5% of full size. Recommended for anything past a toy deployment.

#### Snapshot strategy

```ts
const db = postgres()
  .backup({
    s3Bucket: 'my-backups',
    s3Prefix: 'myapp/',
    schedule: 'daily',        // hourly | daily | weekly
    retentionDays: 14,
  });
```

Requires `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` in your local env and the `aws` CLI on the server (setup installs it).

#### Restic strategy (recommended)

Cloudflare R2 pairs well with restic — S3-compatible API, zero egress fees, so full-repo restores stay cheap.

```ts
const db = postgres()
  .backup({
    strategy: 'restic',
    s3Bucket: 'my-backups',
    s3Endpoint: 'https://<account-id>.r2.cloudflarestorage.com',
    schedule: 'daily',
    keepDaily: 7,
    keepWeekly: 4,
    keepMonthly: 6,
  });
```

Requires three env vars locally at `setup` time:

- `AWS_ACCESS_KEY_ID` — R2 API token access key (create at Cloudflare dashboard → R2 → Manage R2 API Tokens with Object Read & Write)
- `AWS_SECRET_ACCESS_KEY` — the matching secret
- `RESTIC_PASSWORD` — encryption passphrase. **Save this outside the server.** If you lose it the repository is unrecoverable. Omit and shipnode generates one and prints it.

Setup installs restic, writes `/etc/shipnode/backup.env` (root-owned 600), the backup script, and a systemd unit + timer. On the first run restic initializes the R2 repository; subsequent runs stream `pg_dump` via `--stdin`, back up `shared/` files, and prune with the configured retention.

#### Commands

```bash
shipnode backup setup                              # Install/refresh script + timer + env
shipnode backup run                                # Run a backup immediately
shipnode backup status                             # Show timer and last run log
shipnode backup list                               # Snapshots (restic) or S3 objects (snapshot)
shipnode backup restore --tag db --target /tmp/r   # Restore latest DB snapshot (restic only)
shipnode backup restore <id> --tag files           # Restore a specific snapshot
```

`backup restore` extracts files to the target directory but never applies them — a bad restore should not silently trash production. Run the actual recovery step by hand:

```bash
# On the server, once restore extracted the snapshot:
psql -U <user> -d <db> -f /tmp/restore/db.sql
rsync -a /tmp/restore/var/www/<app>/shared/ /var/www/<app>/shared/
```

### Cloudflare Tunnel

Expose your apps (and optionally SSH) through Cloudflare without opening ports. Ingress entries are derived automatically from each app's `.domain()` + web port, so there is no `appHostname` to configure — the tunnel routes `app.domain → localhost:<port>` for every app in the workspace.

Requires a `CLOUDFLARE_API_TOKEN` env var with:

- `Zone:Zone:Read` + `Zone:DNS:Read` + `Zone:DNS:Edit` on the target zone
- `Account:Cloudflare Tunnel:Edit` on the account

Create it at https://dash.cloudflare.com/profile/api-tokens.

```ts
export default defineConfig([api], {
  cloudflare: {
    zone: 'example.com',
    tunnelName: 'myapp',       // optional, defaults to a slug of the server's host
    sshHostname: 'ssh.example.com', // optional — adds an ssh://localhost:22 ingress
    lockdownFirewall: true,    // Restrict inbound to CF IPs only
  },
});
```

```bash
shipnode cloudflare init       # Install cloudflared, create tunnel via API, wire DNS
shipnode cloudflare audit      # Verify DNS records and tunnel
shipnode cloudflare status     # Show cloudflared service + config
```

`cloudflare init` finds-or-creates the tunnel via the Cloudflare REST API (no browser-based `cloudflared tunnel login` step), writes the credentials JSON to `/etc/cloudflared/<id>.json`, upserts CNAME records pointing at `<id>.cfargotunnel.com`, and enables the systemd unit. Reusing a tunnel by name across hosts is not supported — Cloudflare doesn't echo the secret back on GET, so credentials from another host would need to be copied over manually.

Falls back to installing `cloudflared` from the upstream GitHub `.deb` if `pkg.cloudflare.com` has no package for your Ubuntu codename (a common issue on very fresh releases like 26.04/`resolute`).

### CI/CD

```bash
shipnode ci github             # Generate a server-managed-env deploy workflow
shipnode env --app api         # Upload runtime env directly to the VPS (default)

# Opt in to GitHub-managed env for one app/environment
shipnode ci env-sync --app api --environment production --all
shipnode ci github --app api --environment production --sync-env
```

The default workflow deploys code without copying application secrets through GitHub. With `--sync-env`, Shipnode stores the complete dotenv file as one GitHub Environment secret, uploads it with `--no-reload`, deploys, then removes the runner copy. Production and staging use distinct environments and secret names.

### Configuration

```bash
shipnode config show                  # Print resolved workspace + every app (secrets masked; --reveal shows them)
shipnode config show --app api        # Narrow to a single app in a multi-app workspace
shipnode validate                     # Validate config file
shipnode config path                  # Print path to config file
```

### Customization

```bash
shipnode eject pm2             # Eject PM2 ecosystem template to .shipnode/templates/
shipnode eject caddy           # Eject Caddy config template
shipnode eject all             # Eject all templates
shipnode upgrade               # Upgrade to the latest version
```

## Deploy hooks

Run code before or after the symlink switch:

```ts
const api = backend('api')
  .domain('api.example.com')
  .preDeploy(async ({ exec }) => {
    await exec('npx prisma migrate deploy');
  })
  .postDeploy(async ({ exec }) => {
    await exec('curl -s https://api.example.com/health');
  });
```

## Zero-downtime releases

Backends with a domain and a PM2 web port use blue-green releases automatically. Shipnode starts the new web process on the idle port, checks it, and moves traffic to it only after it is healthy. Caddy is not reloaded for that, so no request is dropped. Apps without a domain and worker-only apps keep the PM2 recreate path. Use `.zeroDowntime(false)` to opt out explicitly.

By default (`warm`) the old colour is stopped a few seconds after Caddy switches traffic, so only one copy of the web app is in memory. Its release stays on disk, and `shipnode rollback` starts it again, waits for its health check, then flips traffic — seconds, not a redeploy. This is the model Kamal uses. On an eligible Caddy backend, `.zeroDowntime()` forces the mode and `.zeroDowntime(3100)` also chooses the alternate port. By default, Shipnode uses a less commonly occupied port offset by 10,000 (`3000 → 13000`); near the top of the TCP range it subtracts 10,000 instead.

To trade memory for an instant rollback, keep the old colour running:

```ts
const api = backend('api').domain('api.example.com').blueGreenRetention('rollback');
```

Budget about **2× the web process memory** with `rollback`, since both colours stay resident. `'none'` behaves like `warm` but disables `shipnode rollback` entirely. See [ADR-0010](docs/adr/0010-warm-blue-green-retention.md).

Every app still uses a Capistrano-style release structure:

```
/var/www/myapp/
  releases/
    20240101T120000/   ← previous
    20240102T090000/   ← current (symlinked)
  shared/
    .env
    uploads/
  current -> releases/20240102T090000
```

On the first migration, the new release starts on green while the existing uncoloured process keeps serving on blue. After health succeeds and Caddy reloads, Shipnode removes that legacy process. If health fails, Caddy and the legacy process remain untouched.

## Benchmarks

Measured on 23 December 2026 on Hetzner CPX22 servers (2 shared vCPU, 4 GB) that ShipNode set up and deployed to. HTTPS through Caddy, a plain `node:http` app on Node.js 24 with one process per core, load from a server in the same data centre.

**One server** running the app, PostgreSQL and Caddy:

| Requests | Route | Time | Per second | p99 | Errors |
|---|---|---|---|---|---|
| 1,000 | small JSON answer | 0.23 s | 4,288 | 134 ms | 0 |
| 100,000 | small JSON answer | 16 s | 6,210 | 68 ms | 0 |
| 1,000,000 | small JSON answer | 151 s | 6,620 | 64 ms | 0 |
| 100,000 | one PostgreSQL read each | 24 s | 4,169 | 56 ms | 0 |

**Autoscale**, `autoscale({ min: 2, max: 3, load: 60 })`, 400 requests per second on a route that costs 8 ms of CPU, for 24 minutes:

| Time after the load began | What happened |
|---|---|
| 0:00 | Two servers. p99 between 64 and 136 ms |
| 1:00 | The autoscale pass sees 88% load and creates a third server |
| 4:03 | The third server is set up, deployed and in the balancer |
| after that | p99 between 26 and 41 ms. 575,919 requests answered, none with an error status |

**Deploying under load:** a new release went out while 500 requests per second read from the database. 34,998 of 35,000 were answered, and the database was not restarted.

**PostgreSQL** on that same small server did 39,523 read transactions and 4,631 write transactions per second in pgbench (10 million rows). On a larger server (8 cores, 32 GB, 22 GB of data) ShipNode's settings gave 15% more writes and 8% more reads than PostgreSQL's defaults.

The method, the limits of these numbers and every other result are on the [benchmarks page](https://shipnode.dev/docs/benchmarks/). The app, configs, scripts and raw output are in [`bench/`](bench/).

## Requirements

**Local:** Node ≥ 18, `rsync`, `ssh`

**Server:** Ubuntu/Debian (setup installs everything else via `apt`)

## License

MIT
