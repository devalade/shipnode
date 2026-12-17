# Shipnode GUI (GPUI PaaS console) — v1 read-only

Native desktop window (Rust + [GPUI](https://gpui.rs/)) that visualizes every
product Shipnode manages — fleet overview, per-replica release/health/processes.
It acts like a tiny PaaS console. **Read-only in v1**: no deploy/rollback/restart.

## Paved path (architecture)

The GUI never opens SSH. Its only live input is the existing snapshot seam:

```sh
shipnode monitor --once --json [--app <name>] [--on <server>] [--config <path>]
```

- TS implementation: `takeSnapshot()` → `observeStateJson()` in `src/cli/observe.ts`.
- Rust mirror: `gui/src/snapshot.rs` (serde) + `gui/src/bridge.rs` (spawn CLI, parse stdout).
- Deleting this constraint is a regression: `gui/Cargo.toml` must never gain
  `ssh2`/socket deps. The mistake must stay unrepresentable (ARCHITECTURE.md).

## Run

```sh
cd gui
cargo run                                    # offline sample data
cargo run -- --live                          # live: SHIPNODE_BIN=shipnode monitor --once --json
cargo run -- --live --app api --on 1.2.3.4  # passthrough filters to the CLI
cargo run -- --snapshot /tmp/live.json       # inspect a captured snapshot
SHIPNODE_BIN=/path/to/shipnode cargo run -- --live
```

Needs the `shipnode` CLI on `PATH` (or `SHIPNODE_BIN`) for `--live`; sample mode
needs nothing.

## Verify (evidence required on every "done" claim)

```sh
cd gui
cargo test                                   # sample parses, row counts, release names
cargo clippy --all-targets -- -D warnings   # gardener gate: zero warnings
cargo fmt --check                            # format gate
shipnode monitor --once --json | jq '.fleets | length'   # live parity source
```

See `VERIFICATION.md` (thresholds), `FEATURE_MAP.md` (screens), `TRUST.md` (ladder rung).
