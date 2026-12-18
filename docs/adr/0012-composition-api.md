# Composition API: resources compile to ShipnodeConfig

## Context

The 3.x builder describes a workspace through one mutable object. `export const shipnode = new ShipnodeBuilder()` is a singleton, so two configs built in one process share state. Root-level per-app methods and `.apps([...])` coexist, and the schema reconciles the two shapes. There is no way to name a server, a database or another app and pass it around as a value, so reusable pieces cannot be written as ordinary functions.

The deploy engine underneath (`assembleConfig` → `ShipnodeConfig` → `DeployOrchestrator` + `DeploymentStrategy`, `rollFleet` for fleets) is sound and well tested. The problem is the front door, not the engine.

## Decision

A new public API of independent, immutable **resources** that **compile** to the existing `ShipnodeConfig`. There is no second deploy engine.

```ts
import { server, postgres, backend, frontend, worker, defineConfig } from '@devalade/shipnode';

const production = server('production').ssh('203.0.113.10');

const db = postgres('database').on(production).password(process.env.DB_PASSWORD);

const api = backend('api')
  .source('apps/api')
  .on(production)
  .connect(db)
  .port(3000)
  .domain('api.example.com');

const web = frontend('web').source('apps/web').on(production).connect(api).domain('example.com');

const jobs = worker('jobs').source('apps/worker').on(production).connect(db);

export default defineConfig([api, web, jobs]);
```

### Resources

| Function | Kind | Compiles to |
|---|---|---|
| `server(name).ssh(host, user = 'deploy').privateAddress(address)` | server | `servers[name]` |
| `fleet(name).add(server, …)` | fleet | an app's `on: [server names]` (rolled by `rollFleet`) |
| `backend(name)` | app | `apps[]`, `appType: 'backend'`, one PM2 entry named after the app |
| `frontend(name)` | app | `apps[]`, `appType: 'frontend'` |
| `worker(name)` | app | `apps[]`, `appType: 'backend'`, one PM2 entry without a port, health check off |
| `postgres(name)`, `redis(name)` | accessory | `accessories[name]` (Docker, one server) |

Methods are verbs with one contract each: `.ssh(host, user?)`, `.privateAddress(address)`, `.port(n)`, `.identityFile(path)`, `.cloudflareAccess(proxyCommand?)` (server); `.on(server | fleet)`, `.source(dir)` (the app directory inside the repository, today's `appRoot`), `.connect(...resources)`, `.port(n)`, `.domain(d)`, `.healthCheck(path)`, `.zeroDowntime(on = true)`, `.start(cmd)`, `.instances(n)`, `.env(record)`, `.prebuilt(paths?)`, `.watt({ main, module?, maxHeapUsed? })`, `.orange({ config?, build?, engineImage? })`, `.preDeploy(fn)`, `.postDeploy(fn)`, `.buildDir(dir)` (frontend), `.version(v)`, `.password(v)`, `.backup(options)` (postgres).

### Rules

- **Immutable.** Every method returns a new resource. Extending one never changes another.
- **Identity.** A resource is identified by `kind:name` (`app:api`, `server:production`, `accessory:database`, `fleet:production`). backend, frontend and worker share the `app` namespace because they all become apps.
- **Discovery.** `defineConfig` takes resources and arrays of them, nested to any depth. Resources reached through `.on()` and `.connect()` are included without being listed.
- **Duplicates.** The same object reached twice is one resource. Two different objects with the same identity are accepted only if their definitions are equal, so a component function called twice is harmless; otherwise it is an error naming both.
- **Order.** The order of `defineConfig`'s list never matters. Apps compile in dependency order (`.connect()` edges, ties broken by name), so on each server an app deploys after the apps it connects to. Accessories are already ensured before apps. A cycle is an error that names the path.
- **`.connect()`.** To an accessory: becomes `dependsOn`, which deploys it first, sets `SHIPNODE_<NAME>_HOST` (existing behaviour), and injects the connection variables described under [Connection variables](#connection-variables). To an app: an ordering and documentation edge, shown in `shipnode graph`; when the target is a backend it also injects a URL variable. To a server or fleet: an error.
- **No side effects.** Evaluating the config and compiling it never connects to a server or touches the file system beyond loading the config.
- **Validation stays central.** Composition errors (duplicates, cycles, missing placement, bad references, missing addresses or passwords) are all reported together, one per resource with a hint; then the compiled object goes through `assembleConfig`, the one place that owns defaults and schema rules.
- **Workspace settings.** There is no workspace resource yet. Package manager and lockfile are detected from the repository root as today. Workspace-wide settings are a small options object: `defineConfig(resources, { remotePath, nodeVersion, pkgManager, cloudflare })`.

### Compatibility

`defineConfig(builder)` still returns the builder, and every 3.x config keeps working unchanged. `loadConfig` compiles a composition when the default export is one. Both shapes produce the same `ShipnodeConfig`, so `deploy`, `rollback`, `status` and the rest need no changes.

### Agents

`shipnode graph --json` prints resources, their placement and edges, and the deploy order, for compositions and 3.x configs alike. It evaluates the config only.

### Code

Resource and composition brands use `Symbol.for(...)`, because a config file can import a different copy of the package than the CLI that loads it (local install versus global CLI).


`src/compose/`, written in Effect v4 per AGENTS.md: tagged errors, one `run*` seam that turns typed failures into a `ConfigError` with one readable line per problem.

## Connection variables

For each `.connect(target)` on a backend or a worker, the compiler injects env vars into the app's PM2 process env. The name prefix is the target resource name uppercased, with non-alphanumerics turned into `_`.

- **Postgres:** `postgres://postgres:<urlencoded password>@<host>:5432/postgres` as `<NAME>_URL`. When the app connects to exactly one postgres, also set `DATABASE_URL` to the same value.
- **Redis:** `redis://<host>:6379` as `<NAME>_URL`. When the app connects to exactly one redis, also set `REDIS_URL` to the same value.
- **Backend app:** connecting to a backend injects `<NAME>_URL`:
  - `https://<domain>` when the target has a domain.
  - `http://<host>:<port>` otherwise. Every backend has a port (see Ports and domains).
  Connecting to a frontend or a worker adds nothing.
- **Host:** `127.0.0.1` when the target and the app run on the same single server; otherwise the target server's `privateAddress` when declared, else its SSH host.
- **Overrides:** values set with `.env({...})` always win over injected ones.
- **Frontends:** a frontend is built locally and runs in the browser, so `.connect()` fills its `buildEnv` (passed to the local build) with public addresses only: `<NAME>_URL=https://<domain>` per connected backend with a domain, and `API_URL` when there is exactly one. A backend without a domain stays an ordering edge. The frontend's `.env()` wins. Connecting a frontend to an accessory is a `CompositionIssue`.
- **Secrets:** the compiled env, including database passwords, lands in `ecosystem*.config.cjs` inside each release. `writeEcosystem` writes the file under `umask 077` and `chmod 600`, so the password reaches the server only in mode-600 files owned by the deploy user. The PM2 env is also what `shipnode plan --json` reads, so the injected variable names show up there per app.

## Ports and domains

A backend without `.port()` gets one from 4000–4999, derived from a hash of its name and moved up until it is free on all of its servers. Hashing the name keeps it stable when apps are added or reordered. Declared ports that collide on a server, and two apps on one domain, are `CompositionIssue`s: on the server they would fail as "port in use" or as conflicting Caddy sites whose failed reload affects every site on the box.

## Cross-server accessories

Servers may declare an optional `privateAddress` (a valid IP or hostname) in the schema, on `.servers()` entries, and on the composition resource: `server('db').ssh('203.0.113.5').privateAddress('10.0.0.5')`. SSH still connects to `host`; `privateAddress` is used only for app-to-accessory and app-to-app traffic.

- **Port binding.** If every app that connects to an accessory runs on the accessory's own single server, or nothing connects to it, `postgres()` and `redis()` keep publishing on `127.0.0.1:<port>:<port>`. Otherwise they bind to the accessory server's `privateAddress` (`10.0.0.5:5432:5432`) when it has one, and to `0.0.0.0:5432:5432` when it does not.
- **Addresses.** For a cross-server target, `SHIPNODE_<NAME>_HOST` and the injected connection URLs (`<NAME>_URL`, `DATABASE_URL`, `REDIS_URL`, and backend URLs) use the target server's `privateAddress ?? ssh host`. Co-located apps still get `127.0.0.1`.
- **Firewall.** `fleetFirewallRules` opens the accessory port only to the consuming servers, using each consumer's `privateAddress ?? host` as `from`. `shipnode deploy` applies the `DOCKER-USER` rules itself, right after the accessories start: Docker's published ports skip ufw, and a passwordless Redis must not wait for someone to run `harden`. `shipnode harden` still installs the ufw rules too.
- **Plan hint.** `shipnode plan` says the bind is limited to the consumers by deploy, and suggests a `.privateAddress()` to keep the port off the public interface.
- **Schema check kept.** The composition compiler no longer rejects cross-server connects; it compiles a reachable bind instead. The `schema.ts` superRefine still rejects a hand-written 3.x config whose cross-server accessory publishes only on loopback.

## Monorepos

`.source(dir)` compiles to the app's `appRoot`, and the app directory is used consistently for detection and builds:

- **Package manager detection** starts in the app directory and walks up to the nearest lock file, stopping at `.git` or `pnpm-workspace.yaml` (or the filesystem root).
- **Workspace tool detection** recognizes `turbo.json`, `nx.json`, `pnpm-workspace.yaml`, and a root `package.json` with `workspaces` (mapped to its lock file's manager).
- **Filtered builds.** Backends still install once at the repository root, then run the filtered workspace build (`turbo run build --filter=<name>`, `nx run <name>:build`, `pnpm --filter "<name>..." run build`, `npm run build --workspace <appRoot> --if-present`, `yarn workspace <name> run build`, or `bun run --filter <name> build`) guarded by the app's `build` script. Frontends build locally from the repository root with the same filtered command. If the app has no package name, both fall back to the repository-root build.
- **Frontend output.** The build directory is auto-detected inside `<appRoot>`, and `.buildDir()` is interpreted relative to `appRoot`.
- **Shared transfers.** Every rsync to a server with sibling apps also passes `--copy-dest=../../../<sibling>/current` for those siblings (up to 19), so files already uploaded by another app are reused.
- **Plan.** `shipnode plan` and `--dry-run` resolve the async build commands ahead of planning and show the filtered or root command that will run.

Each app still has its own release directory, install, and transfer invocation; workspace dependencies are built by the workspace tool or package manager filter, and sibling copy-dests avoid re-uploading shared files.

## Runtimes, prebuilt, Cloudflare and backups

Each maps onto existing `ShipnodeConfig` fields, so deploy, rollback and the rest need no engine changes:

- **Watt:** `backend.watt({ main, module?, maxHeapUsed? })` compiles to `runtime: 'watt'` and `watt`. `orange` is cleared.
- **Orange:** `backend.orange({ config?, build?, engineImage? })` compiles to `runtime: 'orange'` and `orange`, letting the schema defaults fill the rest. `watt` is cleared, so calling one after the other replaces the runtime on the same backend. Both still need a backend web app with a port.
- **Prebuilt:** `backend.prebuilt(paths?)` compiles to `prebuilt: { paths }`, defaulting to `['.output', 'package.json']`. The schema restricts `prebuilt` to backend apps, so frontend does not expose it.
- **Cloudflare:** `server.cloudflareAccess(proxyCommand?)` sets `proxyMode: 'cloudflare'` and an optional `proxyCommand` on that server's SSH entry. `cloudflare` in the composition options passes through to `config.cloudflare`.
- **Backups:** `postgres.backup(options)` compiles `config.backup` and sets `config.database` to `{ type: 'postgres', on: <its server>, host: '127.0.0.1', port: 5432, name: 'postgres', user: 'postgres', password }`, which is the shape `shipnode backup` reads. A second postgres with `.backup()` adds a composition issue (`only one database can be backed up per workspace`). Redis has no backup method.

## Not in this slice

Each is a follow-up with its own decision:

- Fixing the 3.x singleton itself. The new API does not use it.
