# 0033. A deploy shows its steps; `instances('max')` counts the cores

Date: 2026-12-24

## Context

Two things seen while benchmarking on real servers (ADR 0031, 0032):

1. A deploy of a small app printed 112 lines: every line of every remote command (mise, npm, PM2 tables, the rsync file list). The steps and the reason for a failure were hard to find in it.
2. `.instances(n)` is typed by hand and must match the server. A Node.js process uses one core, so the right number is almost always the core count, and it differs between servers of a fleet.

## Decision

### Deploy output

- `shipnode deploy` prints one line per step with how long it took, and no remote output.
- When a remote command fails, its output is printed. The step that failed is marked.
- `--verbose` (or `SHIPNODE_VERBOSE=1`, for `scale` and `autoscale`, which deploy on their own) prints everything, as before.
- Output of deploy hooks is always shown: the user wrote them.

### `instances('max')`

- `.instances('max')` on a backend or worker means one copy per CPU core of the server it runs on.
- The count is read with `nproc` when a command connects to the server, before anything uses it. Ports, Caddy upstreams, health checks and the PM2 file then work with a number, per server.
- It is capped at 64. Before the count is known (port allocation, `altPort` checks), 64 ports are reserved.
- A config that does not use `'max'` makes no extra round trip.
- Commands that do not connect (`plan`, `deploy --dry-run`) show "one per CPU core of each server".

## Verified

On a Hetzner CPX22 (2 vCPU), 2026-12-24:

- `instances('max')` started 2 PM2 processes on consecutive ports and Caddy balanced across both.
- The same deploy printed 27 lines by default and 112 with `--verbose`.
- A deploy whose install failed printed the npm error, marked the step, exited 1 and left the site serving.

## Consequences

- A server resized to more cores gets more copies on its next deploy, with no config change.
- A CI log is short by default. Add `--verbose` in CI to keep the full log.
- Known gap: `shipnode monitor` reads the config without counting cores, so for a watt app with `instances('max')` it expects one worker thread. Not fixed here.
