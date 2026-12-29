---
title: shipnode monitor
description: Live terminal dashboard across every server, with filterable streaming logs.
---

```bash
npx shipnode monitor                 # the whole workspace
npx shipnode monitor --app api       # one app, on every server it runs on
npx shipnode monitor --on web-2      # one server
npx shipnode monitor --once          # one snapshot, then exit
npx shipnode monitor --json          # the same snapshot as JSON
```

To deploy, roll back or restart by clicking, use [`shipnode dashboard`](/docs/commands/dashboard/).

The monitor holds one SSH connection per server and shows three views.

**Fleet overview** starts with a card per server: CPU, memory, disk, any deploy
lock, and the databases and other accessories on it. `←/→` pages through servers
that do not fit. Below, a table lists every app on every server it runs on: its
condition, the health check, the release it serves, processes, CPU and memory. An
unreachable server keeps its row. `↑/↓` selects, `Enter` opens a replica; a click
selects a row and a second click opens it.

From 124 columns, the selected replica is shown beside the table: whether the
fleet agrees on a release (a half-finished rolling deploy reads `split across 2
releases`), charts of response time, CPU and memory since the dashboard opened,
and its processes. In a narrower terminal, open the replica to see them.

What is wrong anywhere is named in red at the top: an unreachable server, a
failing health check, a stopped process, a stopped or unhealthy accessory.

**Replica detail** is the per-process view: PM2 or systemd processes, charts,
system gauges, accessories and releases. `Enter` on a process restarts it. `Enter` on a
release rolls back, except for an app that runs on several servers: rolling back
one replica would split the fleet, so use `shipnode rollback` for those.

**Logs** (`f`) streams every server's logs live into one merged view. Opening it
from the overview scopes it to the selected app; from a replica, to that app on
that server. Filters apply to what is already in the buffer, so changing them
never reconnects and never loses a line that was only hidden.

| Key | Action |
|---|---|
| `s` / `S` | Filter by server (next / previous), cycling through *all* |
| `a` / `A` | Filter by app |
| `p` / `P` | Filter by process |
| `v` | Level: all → warn and above → error only |
| `/` | Search: plain text, `/regex/`, or `!text` to exclude |
| `m` | Search mode: hide non-matching lines, or keep them dimmed for context |
| `c` | Clear filters |
| `space` | Pause and resume |
| `↑/↓`, `PgUp/PgDn` | Scroll back (pauses); `G` returns to the newest line |
| `C` | Clear the buffer |
| `Esc` / `f` | Back |

To copy log lines, drag over them. In the other views the dashboard takes clicks,
so hold Shift (Option in iTerm2 and Terminal.app) while you drag.

The filter bar shows live `ERR` and `WARN` counts under the current server, app
and search filters, so you can see what a level filter would show before you
switch to it. A source that stops delivering is retried with backoff and flagged
in the view. `l` toggles a small log strip under the overview and detail views.

The buffer keeps the newest 2,000 lines across all servers. Lines are ordered
by when they arrived here, not by the servers' clocks, which are not trusted to
agree.

## Options

| Flag | Purpose |
|---|---|
| `--interval <seconds>` | Polling interval (default `2`). |
| `--app <name>` | Watch one app. |
| `--on <server>` | Watch one server instead of the whole fleet. |
| `--once` | Collect one snapshot and exit. |
| `--json` | Print one snapshot as JSON (implies `--once`). |
| `--config <path>` | Use a non-default config file. |
