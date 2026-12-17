# ShipNode Domain Model

## Domain Terms

### Config
The user's intent for how to deploy their application. Captured through the builder DSL or a plain object and then **assembled** into a trusted `ShipnodeConfig`.

### ShipnodeConfig
The fully-validated, canonical configuration object. All commands receive this after assembly. Immutable boundary: nothing mutates a ShipnodeConfig after creation.

### Assembly
The single pipeline that turns raw user intent (builder or plain object) into a validated `ShipnodeConfig`. Owns all defaults and validation in one place.

### RemoteExecutor
A seam for executing commands on a remote host. Implementations include `SshConnection` (real SSH) and `FakeRemoteExecutor` (tests). Callers do not know which implementation they hold.

### SshConnection
The concrete adapter satisfying `RemoteExecutor` over SSH2. Owns connection lifecycle, authentication, and wire-protocol details.

### Release
A snapshot of the application code deployed at a point in time. In zero-downtime mode, releases live in `/remotePath/releases/<timestamp>/`.

### Current
A symlink pointing to the active release. In zero-downtime mode, `/remotePath/current` is atomically switched to a new release.

### ReleaseManager
Owns release directory creation, symlink switching, release recording, and cleanup. Operates through a `RemoteExecutor`.

### DeployLock
An atomic `mkdir`-based lock preventing concurrent deployments. Lives at `/remotePath/.shipnode/deploy.lock/` (directory). Legacy file-shaped locks are still recognised.

### Zero-Downtime
The deployment mode where a new release is staged, then atomically switched via symlink. The old release remains available until the switch succeeds and health checks pass.

### Legacy
The deployment mode where files are rsynced directly to the remote path. No releases, no symlinks, no rollback.

### DeployOrchestrator
Owns the invariant deployment sequence: lock → release → stage → setup → hooks → symlink → start → health check → afterHealthy → caddy flip → record → cleanup → unlock. On failure: revert `current` symlink (when a previous release exists) and record a failed release. Knows nothing about app-specific details.

### DeploymentStrategy
An adapter that knows how to stage, prepare, and start a specific kind of application (backend, frontend, etc.). Plugs into the orchestrator at fixed lifecycle hooks.

### BackendStrategy
Stages source files, installs dependencies on the remote host, builds remotely, and reloads PM2.

### FrontendStrategy
Builds locally, stages build output, and relies on Caddy to serve static files.

### OrangeStrategy
Deploys an OpenOrange app (`runtime: 'orange'`): builds and packages locally with `orange deploy --dry-run`, ensures the server's Rivet engine, installs the runtime in the release, then hands PM2, blue-green and health checks to `BackendStrategy`. Written in Effect. See ADR-0011.

### RivetEngine
The `shipnode-rivet` container on each server that stores orange apps' Durable Objects, D1 and KV. One per server, shared by its orange apps, loopback only.

### HotSync
One iteration of `deploy --watch`: rsync changed files into the **live** release, reinstall only when a dependency manifest moved, rebuild, reload the running processes, probe health. Deliberately *not* a Release — it mutates what is already serving, so there is no rollback target. Trades the release pipeline's safety for a sub-second edit-to-live loop.

### ProjectWatcher
The local file-watching seam behind `deploy --watch`. Emits debounced batches of changed repo-relative paths. Prefers recursive `fs.watch` and falls back to an mtime-scan poller where that is unavailable.

### Hook
User-provided function that runs at a fixed point in the deployment lifecycle. `preDeploy` runs before the app goes live; `postDeploy` runs after cleanup.

### HealthCheck
A remote curl-based check that verifies the backend application is responding after a deployment. Only runs for backend apps in zero-downtime mode.

### Fleet
An app whose `on` target resolves to more than one host. Deployed by rolling through the replicas one at a time; blue-green stays intra-replica, so the composition is blue-green within a replica, rolling across replicas. The app's domain terminates TLS at the load balancer the user provisions — shipnode configures nothing provider-specific.

### Roll
`rollFleet` — the sequential loop above `DeployOrchestrator`. The per-replica operation is a callback (`applyToReplica`), so a deploy and a rollback drive the same roll with the same ordering and partial-failure reporting. Resolves rather than throws when a replica fails: a partly-rolled fleet is a state for `status` to report, not an exception to unwind.

### Servers
The workspace's server declaration: `.servers({ user, hosts })`. The host string is the server's identity everywhere — `on`, `--on`, accessory `on`, status output — and `hosts` order is the roll order. Every key beside `hosts` (`user`, `port`, `identityFile`, `proxyMode`, `proxyCommand`) is the default for all of them; a host given as an object instead of a string overrides what it names and keeps the rest.

### Pm2Config
The process-supervision section of a `ShipnodeConfig`. Contains an `apps` list — one entry per long-running process PM2 should supervise (web server, workers, etc.). Backend-only; frontend apps don't have one.

### Pm2App
A single PM2-supervised process within a `Pm2Config`. Carries its own `name`, optional `command` (defaults to the package manager's `start` script), `instances`, `maxMemory`, `env`, and optionally a `port`. **The entry with a `port` is the web app** — it receives the HTTP health check and Caddy upstream wiring. Entries without a `port` are workers: PM2 supervises them, but shipnode doesn't curl them. At most one entry may carry a `port`; zero is legal (worker-only deployments).

### Caddy
The reverse proxy / static file server configured per-deployment. `CaddyService` writes config to `/etc/caddy/conf.d/` and reloads the service.

### CommandRunner
Owns config-loading and SSH lifecycle for CLI commands. Each command is pure business logic that receives an already-connected executor.

### Resource
A value in the composition API (`server`, `fleet`, `backend`, `frontend`, `worker`, `postgres`, `redis`). Immutable: every method returns a new resource. Identified by `kind:name` (`app:api`, `server:production`); backend, frontend and worker share the `app` kind. See ADR-0012.

### Composition
What `defineConfig([...resources], options)` returns. Resources reached through `.on()` and `.connect()` are discovered, so the list only needs the entry points, in any order. `runCompose` compiles it to a `ShipnodeConfig` through `assembleConfig`; evaluating or compiling one never touches a server.

### Connect
`.connect()` from an app. To an accessory it becomes `dependsOn` (started first, `SHIPNODE_<NAME>_HOST` injected). To another app it only orders deploys on each server.

## Architectural Boundaries

- **Config seam**: `assembleConfig` is the only entry point from raw config → trusted config. Compositions reach it through `runCompose` (`src/compose/`).
- **Remote seam**: `RemoteExecutor` is the only way services talk to the remote host.
- **Deployment seam**: `DeployOrchestrator` + `DeploymentStrategy` split invariant sequence from app-specific behaviour.
- **Fleet seam**: `rollFleet` sits above the orchestrator; the per-replica operation is injected, so deploy and rollback share ordering and partial-failure reporting. Fleet-ness is derived from the `on` target, not declared.
- **Watch seam**: `ProjectWatcher` (local file events) and `HotSync` (remote patch + reload) are independent; the watch session owns the deploy lock, cycle serialisation, and reconnection.
- **CLI seam**: `runRemoteCommand` / `runLocalCommand` separate connection ceremony from command logic.
