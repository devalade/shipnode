# shipnode v3 Reference

For the 2.x single-app API (npm `latest` / `@devalade/shipnode@2`), see [REFERENCE-v2.md](REFERENCE-v2.md).

## All commands

Most commands accept `--config <path>` and `--app <name>` (multi-app). `rollback` requires `--app` when more than one app exists.

### Core
| Command | Description |
|---|---|
| `init [--non-interactive] [--print]` | Generate shipnode.config.ts |
| `setup [--no-deploy-user]` | Install Node, PM2, Caddy, mise; bootstrap `deploy` user |
| `deploy [--dry-run] [--skip-build] [--verbose] [--app name]` | Deploy all apps or one |
| `doctor [--security]` | Local + remote config / security audit |
| `status [--app name]` | PM2 process status |

### Release management
| Command | Description |
|---|---|
| `rollback --app name [--steps n]` | Roll back n releases (default 1). Blue-green: one-step Caddy flip |
| `migrate` | Migrate existing deploy to release/symlink structure |

### Environment & process
| Command | Description |
|---|---|
| `env [--file path] [--app name]` | Upload .env → `<appPath>/shared/` |
| `run [cmd] [--tty] [--app name]` | One-off remote command (or alias) |
| `logs [--lines n] [--app name]` | Tail PM2 logs |
| `restart [--app name]` | Reload PM2 with `--update-env` |
| `stop [--app name]` | Stop the application |
| `metrics` | PM2 monitoring dashboard |
| `monitor [--app name]` | Live TUI (PM2, system, health, logs) |
| `unlock` | Clear stuck deploy lock (`.shipnode/deploy.lock/`) |

### Accessories & secrets
| Command | Description |
|---|---|
| `accessory status [name]` | Docker accessory status |
| `accessory logs <name>` | Accessory logs |
| `accessory restart <name>` | Restart accessory |
| `accessory stop <name>` | Stop accessory |
| `accessory health <name>` | Run accessory health check |
| `accessory queries <name>` | Queries a `postgres()` spent the most time on |
| `secret set <name> [value]` | Set remote secret (value or local env) |
| `registry login` | Store registry token + `docker login` on target |

### Security & maintenance
| Command | Description |
|---|---|
| `harden` | SSH hardening, UFW, fail2ban, PM2 boot check |
| `doctor --security` | Security audit |

### Users
| Command | Description |
|---|---|
| `user add <name> [--key path] [--sudo] [--no-sync]` | Write `.shipnode/users.yml` + sync |
| `user sync` | Sync users from `.shipnode/users.yml` |
| `user list` | List non-system users |
| `user remove <username>` | Remove user |

### Backup
| Command | Description |
|---|---|
| `backup setup` | Install script + systemd timer |
| `backup run` | Run immediately |
| `backup status` | Timer + last run |
| `backup list` | List S3 / restic snapshots |
| `backup restore [snapshot] --target <path>` | Extract restic snapshot (default `latest`) |

### Cloudflare
| Command | Description |
|---|---|
| `cloudflare init` | Tunnel + DNS + ingress for every app domain |
| `cloudflare audit` | Verify DNS + tunnel |
| `cloudflare status` | cloudflared service status |

### CI/CD
| Command | Description |
|---|---|
| `ci github [--app name] [--environment name] [--sync-env]` | Write the deploy workflow; app env stays server-managed unless opted in |
| `ci env-sync [--app name] [--environment name] [--file path] [--dry-run] [--all]` | Store one complete dotenv file as a GitHub Environment secret |

### Config
| Command | Description |
|---|---|
| `config show [--app name]` | Print resolved config |
| `config validate` | Validate config file |
| `config path` | Print config file path |

### Misc
| Command | Description |
|---|---|
| `eject [pm2\|caddy\|all]` | Eject templates to `.shipnode/templates/` |
| `upgrade` | Upgrade shipnode CLI |

---

## Composition resources

Configs are written with `defineConfig([...resources], options)`. Every method returns a new resource, so chain or assign the result: `const api = backend('api').port(3000)`. Builder configs from 3.x still load but are deprecated.

### All options

**Resources**

| Resource | What it is |
|---|---|
| `server(name)` | A machine reached over SSH |
| `fleet(name).add(server, …)` | Several servers running the same app |
| `fleet(name).add(…).balancer(server?)` | Same, with a Caddy load balancer ShipNode manages (on the first server, or the one given) |
| `fleet(name).add(…).minReplicas(n)` | Deploy refuses to touch a healthy replica when fewer than `n` others are healthy |
| `fleet(name).provider(hetzner({ type, location, sshKeys }))` | Servers for this fleet are created by `shipnode scale` through a provider. `hetzner()` is built in; any object implementing the provider contract works |
| `.autoscale({ min, max, load })` on an app | Instead of `.replicas(n)` on a Hetzner fleet: `shipnode autoscale` moves the server count between `min` and `max` to keep load per core near `load` percent. With `.balancer()`, `min` must be 2 or more |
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
| `remotePath` | `/var/www/app` | Remote deploy path |
| `nodeVersion` | `lts` | Node version (via mise) |
| `pkgManager` | auto-detected | `npm` \| `yarn` \| `pnpm` \| `bun` |
| `installCommand` | from the package manager | Install command run on the server |
| `environment` | `production` | Name passed to hooks as `env` |
| `cloudflare` | — | Cloudflare Tunnel config |
| `registry` | — | Private Docker registry login |
| `aliases` | — | Short names for `shipnode run` |

### Backup options
```ts
.backup({
  s3Bucket: string,
  s3Prefix?: string,
  s3Endpoint?: string,          // e.g. R2
  schedule?: 'hourly' | 'daily' | 'weekly',
  retentionDays?: number,       // snapshot strategy
  strategy?: 'snapshot' | 'restic',
  keepDaily?: number,           // restic (default 7)
  keepWeekly?: number,          // default 4
  keepMonthly?: number,         // default 6
})
```

### Accessory shape
```ts
{
  image: string,
  on?: string,                  // server target name
  port?: string | string[],
  volumes?: string[],
  networks?: string[],
  command?: string | string[],
  env?: Record<string, string>,
  restart?: 'no' | 'always' | 'unless-stopped' | 'on-failure',
  registry?: { server, username, passwordEnv },
  healthCheck?: { command: string },
}
```

---

## Deploy lifecycle

```
lock → accessories → per app:
  release dir → stage → setup (install/build) → preDeploy
  → symlink current → start (web colour if blue-green)
  → health → afterHealthy (workers) → Caddy flip (blue-green)
  → record success → postDeploy → cleanup
→ caddy.configureAll → unlock
```

On failure after symlink: revert `current` (if previous exists), record `failed`, unlock.

### Blue-green notes
- Requires backend + one PM2 app with `.port()`.
- Web process duplicated (`name-blue` / `name-green`); workers single set, reloaded only after health.
- State: `<appPath>/.shipnode/deploy-state.json` (port pair frozen after first deploy).
- Health failure: old colour keeps traffic; workers untouched; `current` reverted.

---

## Deploy hook API

```ts
const api = backend('api')
  .on(production)
  .preDeploy(async ({ exec, config }) => { ... })
  .postDeploy(async ({ exec, config }) => { ... });
```

`exec(cmd)` runs on the remote in the new release dir (or `<release>/<appRoot>`). Env file sourced when configured. Throws on non-zero exit.

---

## Run aliases

```ts
export default defineConfig([api], {
  aliases: {
    migrate: 'pnpm db:apply',
    seed: 'pnpm db:seed',
  },
});
```

```bash
shipnode run migrate
shipnode run migrate --step 2
shipnode run "echo hello"
```

---

## Paths (per app)

| Path | Purpose |
|---|---|
| `<remotePath>/<app>/releases/<ts>/` | Release snapshot |
| `<remotePath>/<app>/current` | Symlink to active release |
| `<remotePath>/<app>/shared/` | Env + shared dirs/files |
| `<remotePath>/<app>/.shipnode/releases.json` | Release history |
| `<remotePath>/<app>/.shipnode/deploy-state.json` | Blue-green colour/ports |
| `<remotePath>/.shipnode/deploy.lock/` | Workspace deploy lock (mkdir) |
