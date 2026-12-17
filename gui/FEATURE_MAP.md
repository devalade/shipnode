# Feature map — Shipnode GUI (GPUI)

Leading word: **feature-map**. Materialized memory: what the app does and how a user reaches it.
Store: this file, in-repo. Refresh: update it whenever a CLI command gains/loses flags
(`src/cli/index.ts` is the source of truth). A stale map is worse than none.

## Screens (v1 — read-only PaaS view)

| Screen | What it does (user language) | How to reach it | What "working" looks like |
|---|---|---|---|
| Fleet overview | See every product (app) on every server, one row per replica: release, online/total procs, CPU, RAM, health | Launch GUI → default view. Rows come from `FleetView[]` | Converged fleet shows `converged on <release>`; split roll shows `split across N releases`; unreachable shows `unreachable` tone, never a crash |
| Replica detail | Drill into one app on one server: processes (PM2/systemd), current release + recent releases, health probe, system load/mem | Click a fleet row (or ↑/↓ + Enter) | Processes list matches `shipnode status` for that server; current release matches `releaseNameOf(snapshot)` = last path segment of `currentRelease` |
| Log strip / events | Bottom strip shows recent converge/health events while polling | Always visible under fleet + detail | `health-failing` event rings bell in TUI; GUI shows same text via `describeEvent` wording |
| Refresh | Re-poll every server, update rows without losing selection | Auto every `interval` (default 5s); `r` or Refresh button forces one tick | Selection key (`app\0server`) survives refresh; `lastUpdate` timestamp advances |

## Explicitly out of v1 (no map entry → no UI)

`deploy`, `rollback`, `restart`, `stop`, `run`, `env`, `setup`, `harden`, `backup`,
`cloudflare`, `user`, `accessory`, `eject`, `upgrade`, `ci`. The GUI is read-only:
adding any mutation requires a new map row + verifier command + confirm dialog
(mirror `ConfirmDialog` in `src/cli/monitor/components/ConfirmDialog.tsx`).

## Routes / selectors (for agents, not users)

- Data in: **only** `shipnode monitor --once --json [--app <name>] [--on <server>] [--config <path>]`
  (see `src/cli/commands/monitor.ts` → `takeSnapshot` → `observeStateJson` in `src/cli/observe.ts`).
- Offline/dev in: `gui/sample-snapshot.json` (same shape, checked in).
- No DOM selectors (native GPUI, not web). GPUI view hierarchy: `ShipnodeView` → header / fleet rows / detail / event strip / footer.

## Verifier pairing

Map says *where to go*, CLI says *how to prove it* (`gui/VERIFICATION.md`):

- `shipnode monitor --once --json | jq '.fleets | length'` — fleets exist.
- GUI row count == `fleets[].replicas + fleets[].unreachable` count.
- GUI detail for `<app> on <server>` == `shipnode status` section for that server.
