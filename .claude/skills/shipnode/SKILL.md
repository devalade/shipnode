---
name: shipnode
description: Deploy Node.js apps to a single VPS with the shipnode CLI v3 (multi-app workspaces, blue-green releases, PM2, Caddy, SSH, accessories, backups). Use when the user asks about deploying, setting up a server, rolling back, configuring Caddy/PM2, multi-app monorepos, .env on a remote server, accessories/Docker sidecars, or running shipnode commands.
---

# shipnode (v3)

Package: `@devalade/shipnode` (v3 line; alpha tag may be newer than `latest`).

Configs written with the 3.x builder (shipnode.backend()...) still load but are deprecated; write new configs with defineConfig([...resources]).

## Quick start

```bash
shipnode init        # generate shipnode.config.ts
shipnode setup       # provision server (deploy user, Node, PM2, Caddy, mise)
shipnode env         # upload .env → shared/
shipnode deploy      # first deploy
```

## Config

A config is a list of **resources** passed to `defineConfig([...resources], options)`. Each resource is a plain value you name, pass around and connect. Every method returns a new resource, so keep the result: `const api = backend('api').port(3000)`.

**Workspace options** (second argument of `defineConfig`): `remotePath`, `nodeVersion`, `pkgManager`, `installCommand`, `environment`, `cloudflare`, `registry`, `aliases`.

**Resources**: `server(name)`, `fleet(name).add(...servers)`, `backend(name)`, `frontend(name)`, `worker(name)`, `postgres(name)`, `redis(name)`, `accessory(name)`.

Resources reached through `.on()` and `.connect()` are included without listing them. `shipnode graph` prints every resource, where it runs and the deploy order; `shipnode config show --app api` narrows to one app.

### Single app

```ts
import { backend, defineConfig, server } from '@devalade/shipnode';

const api = backend('api')
  .port(3000)
  .instances(2)
  .maxMemory('512M')
  .process({ name: 'worker', command: 'node dist/worker.js' })
  .domain('api.example.com')
  .healthCheck('/health');

export default defineConfig([server('1.2.3.4'), api], {
  nodeVersion: '22',
  pkgManager: 'pnpm',
});
```

Frontend: `frontend('site').domain('example.com').buildDir('dist')`, no `.process()` / `.port()`.

### Multi-app workspace

Layout on server: `<remotePath>/<app-name>/releases/<ts>/` + `current` symlink.

```ts
import { backend, defineConfig, frontend, server } from '@devalade/shipnode';

const api = backend('api')
  .source('apps/backend')
  .domain('api.example.com')
  .port(3333)
  .envFile('apps/backend/.env.production')
  .preDeploy(async ({ exec }) => {
    await exec('pnpm db:apply');
  });

const web = frontend('web')
  .source('apps/web')
  .domain('example.com')
  .buildDir('dist')
  .envFile('apps/web/.env.production');

export default defineConfig([server('1.2.3.4'), api, web], {
  nodeVersion: '24',
  pkgManager: 'pnpm',
});
```

Target one app: `shipnode deploy --app api`, `shipnode logs --app web`. `rollback` requires `--app`.

## Workflows

### First deploy
1. `shipnode init` — asks only for the server IP and an optional domain; `--host <ip> --domain <d> --non-interactive` skips prompts
2. `shipnode setup` — creates the `deploy` user (`--no-deploy-user` to skip). When the config says `user: 'deploy'` and that user does not exist yet, it logs in as `root` for this run
3. `shipnode deploy` — the first deploy uploads the local `envFile` when the server has none (outside CI). With no local `.env`, it starts from an empty one. Use `shipnode env` to push later changes

The health check passes on any response below 500 until `.healthCheck(path)` is set; a configured path must return 2xx/3xx.

### CI/CD

Runtime env stays on the VPS by default: upload it with `shipnode env`, then generate a code-only workflow with `shipnode ci github`. To opt one app into GitHub-managed env, run `shipnode ci env-sync --app api --environment production`, then generate with the matching `--app api --environment production --sync-env` flags. Shipnode stores the complete dotenv file as one Environment secret and uploads it with `--no-reload` immediately before deployment.

### Releases
Every deploy uses release dirs + atomic `current` symlink. Failed deploys revert `current` (when a previous release exists) and record `status: 'failed'`.

**Blue-green (automatic):** backends with a domain and `.port()` boot the idle colour → health (web only) → reload workers → flip Caddy. The green port defaults to an uncommon port offset by 10,000 (`3000 → 13000`), subtracting 10,000 above 55535. Use `.zeroDowntime()` to force the mode, and `.zeroDowntime(false)` to opt out. Rollback is an instant Caddy flip to the previous colour (one step).

### Rollback
```bash
shipnode rollback --app api           # one release back
shipnode rollback --app api --steps 3
```

### Migrations
```ts
const api = backend('api')
  .preDeploy(async ({ exec }) => {
    await exec('pnpm db:apply'); // after remote build, before go-live
  });
```
`prisma generate` belongs in `package.json` `"build"`, not `preDeploy`.

### Accessories (Docker sidecars)
```ts
const db = postgres();

const search = accessory('search')
  .image('getmeili/meilisearch:v1.11')
  .port(7700)
  .volumes(['shipnode-search-data:/meili_data']);

const api = backend('api').connect(db, search);
```
```bash
shipnode accessory status
shipnode accessory logs postgres
shipnode registry login    # if private image
shipnode secret set POSTGRES_PASSWORD
```

### Backups
```ts
const db = postgres()
  .backup({
    s3Bucket: 'my-backups',
    s3Endpoint: 'https://<account>.r2.cloudflarestorage.com',
    strategy: 'restic',       // or 'snapshot' (default)
    schedule: 'daily',
    keepDaily: 7,
  });
```
```bash
shipnode backup setup
shipnode backup run
shipnode backup list
shipnode backup restore latest --target /tmp/restore
```

**SQLite backup mechanics:**
- Uses `sqlite3 ... ".backup"` so the copy is WAL-safe, not a raw file copy.
- Relative paths resolve to `$DEPLOY_PATH/shared/...` first (survives releases), then `$DEPLOY_PATH/current/...`. Absolute paths are left as-is.
- **Snapshot:** uploads `db_*.sqlite` to S3 under the `db/` prefix.
- **Restic:** restic snapshot tagged `db`.
- `backup.env` gets `DB_TYPE=sqlite` and `DB_NAME`.
- `shipnode backup setup` installs `sqlite3` when the config is SQLite.
- Restore help includes `sqlite3 /path/to/app.db ".restore 'db.sqlite'"`.
- If the file is missing, the run logs a skip and continues with `shared/` files.
- **Operational rule:** Put the DB under `shared/` (or an absolute path) so it is not tied to a single release. After changing database or backup config, re-run `shipnode backup setup` so the remote script and env pick up the change.

### Security / Cloudflare
```bash
shipnode doctor --security
shipnode harden
shipnode cloudflare init   # one tunnel, ingress per app domain
```

### Monitor
```bash
shipnode dashboard         # clickable console for a person: deploy, roll back, env, logs (needs a TTY)
shipnode monitor           # live TUI across every server: fleet overview, replica detail, streaming logs
shipnode monitor --app api # one app on all its servers
shipnode monitor --on web-2
shipnode monitor --once    # one snapshot; --json for machine-readable
```

## Day-to-day

```bash
shipnode status [--app name]
shipnode logs [--app name] [--lines 500]
shipnode logs --follow [--level error] [--grep '/timeout/i'] [--on server]   # live, merged across servers
shipnode restart [--app name]
shipnode stop [--app name]
shipnode run "pnpm db:apply" [--app name]
shipnode run bash
shipnode deploy --dry-run
shipnode deploy --skip-build
shipnode deploy --watch [--app name]   # dev loop: patches the live release, no rollback target
shipnode unlock            # stuck .shipnode/deploy.lock (directory)
shipnode prune             # remove apps/balancer sites/accessory containers no longer in the config; asks first, --dry-run to list
shipnode scale             # Hetzner fleets: create/delete servers to match .replicas(n); needs HCLOUD_TOKEN, --dry-run to preview
shipnode autoscale         # Hetzner fleets with .autoscale({min,max,load}): one pass, deletes WITHOUT asking; run on a schedule; --dry-run to preview
shipnode config show [--app name]
shipnode user add alice --key ~/.ssh/alice.pub --sudo
```

See [REFERENCE.md](REFERENCE.md) for the full v3 command & resource tables.
Still on 2.x / reading an old config? See [REFERENCE-v2.md](REFERENCE-v2.md).


## Troubleshooting

### Build fails on remote, works locally
Remote runs full `build` (e.g. `next build` + tsc). Run `pnpm build` locally first.

### Prisma types missing at build
Put `prisma generate` in `"build"` script. Migrations stay in `.preDeploy()`.

### PORT
`.port(n)` → PM2 `env.PORT`. Next.js 13.5+ reads it automatically. Multi-app: unique ports per app.

### pnpm ignored build scripts
Deploy fails fast on `ERR_PNPM_IGNORED_BUILDS`. Fix: `pnpm approve-builds`, commit, redeploy.

### Stuck lock
Lock is `.shipnode/deploy.lock/` (mkdir). Clear with `shipnode unlock` after confirming no deploy running.
