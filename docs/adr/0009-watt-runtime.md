# Opt-in `watt` runtime (wattpm) alongside PM2

PM2 stays the default. `runtime: 'watt'` (builder: `.runtime('watt', { main })`) runs the web app under wattpm instead: N worker threads in one process, each accepting straight from the kernel via `SO_REUSEPORT`, so no supervisor process sits in the request path and V8's startup state is not duplicated per worker.

## Mechanism

- **Web app** → wattpm. `instances` becomes the worker-thread count. Shipnode renders two per-release files into the app root (ADR-0001): `shipnode.watt.json` (runtime config, `port: "{PORT}"`) and `shipnode.platformatic.json` (tells `@platformatic/node` which file to load — `watt.main`). The runtime file has its own name and is passed with `wattpm start -c`: an app at path `.` would otherwise pick up a same-directory `watt.json` as *its own* config and fail to start.
- **Workers** (declared processes without a port) → one plain systemd unit each. wattpm supervises HTTP threads, not arbitrary commands, so workers keep an OS process and get systemd's restart/logging.
- **Supervision** → systemd units `shipnode-<namespace>[-<process>][-<colour>]`, each running a per-release launcher script (`shipnode-run-*.sh`). A script file sidesteps systemd's `%`/`$` expansion and keeps dotenv handling identical to PM2 (ADR-0003): the env file is parsed as data, never sourced.
- **Dependencies** → if the release does not already have `wattpm` and `@platformatic/node`, shipnode installs both at the version its rendered configs target (`WATT_VERSION`, also the schema version) with the app's own package manager, after the normal install and relink so nothing prunes them. An app that lists them itself keeps its own versions and nothing is installed. Nothing is installed globally, so every release carries the runtime it was deployed with and a rollback restores the matching one. The auto-installed packages are not in the app's lockfile; pin them there for fully reproducible production installs. A custom `module` is never auto-installed.

## Zero-downtime

Blue-green (ADR-0005) works unchanged in shape: the idle colour is a separate unit (`shipnode-api-green`) on its own port, health-checked before Caddy flips. Workers are a single unit set restarted in `afterHealthy`. Rollback flips Caddy to the previous colour after checking its unit is `active`. Adopting watt on a host that ran PM2 retires the PM2 process after the first successful flip (`pm2 delete <namespace>`, a no-op when PM2 was never there).

## Trade-offs

- **`SO_REUSEPORT` is Linux-only.** On other OSes wattpm forces a single worker for the entrypoint (observed on macOS). Production VPSes are Linux; local runs are not representative of scaling.
- **Thread isolation is weaker than processes.** A native crash or OOM takes down every worker in the process; `health.maxHeapUsed` (from `maxMemory`) recycles a bloated worker before that.
- **`shipnode restart` is an in-place systemd restart**, not PM2's rolling `reload`. Use `deploy` (blue-green) for a zero-drop roll.
- **Load spread is kernel-hashed**, so clients that share few source ports (e.g. a local proxy over loopback) can land unevenly. Validate with a real traffic split before rolling out widely.
- **Observation reads systemd, not PM2.** `status`, the monitor and `--json` sample `systemctl show` for each candidate unit. CPU is a rate but systemd only exposes a cumulative counter, so the observe script samples it twice ~200ms apart (adds ~0.2s per poll on hosts running watt apps). `metrics` shows a refreshing `systemctl status` since there is no `pm2 monit` equivalent.
- **Deploy health is systemd-aware.** A unit must be `active` with `NRestarts=0`; a crash loop under `Restart=always` would otherwise look healthy between crashes. Failures include the last journal lines.
- `harden`'s PM2 steps do not apply to watt apps: units are enabled at install time and start at boot without a saved process list.

## Dynamic workers: tried, not offered

On 2026-12-21 a Watt app ran behind the balancer on two real servers, 24 clients for 45 seconds, no failed request. With `static: 2` both workers took an even share. With `dynamic: true` (1 to 2 workers) Watt started the second worker after a few seconds, but it received no request for the rest of the run: Caddy keeps its connections open, and an open connection stays with the worker that accepted it. ShipNode keeps rendering a static count.

Watt reports event loop utilisation per worker without any setup, on a local socket: `GET /api/v1/metrics` on `/tmp/platformatic/runtimes/<pid>/socket`, metric `nodejs_eventloop_utilization`. In the same run it reached 1 within about ten seconds, while the 5-minute load per core stayed at or below 26%.
