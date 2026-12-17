# Verification — Shipnode GUI

Leading words: **verification-cli**. Correctness first: does the GUI show what the fleet
actually runs? Quality (layout, polish) comes later.

## The two components

### 1. Repro CLI (shipped with the repo, never hand-rolled per run)

The GUI **must not** open SSH itself. Its only live data source is the existing
snapshot seam — the same code `shipnode status` and `shipnode monitor --once` use:

```
shipnode monitor --once --json [--app <name>] [--on <server>] [--config <path>]
```

- Implementation: `takeSnapshot()` in `src/cli/observe.ts` → `observeStateJson()`.
- Shape: `{ servers: ServerSnapshot[], fleets: FleetView[], events: ObserveEvent[], lastUpdate: string }`
  (types mirrored in `gui/src/snapshot.rs`; TS source of truth in
  `src/domain/observe/snapshot.ts` + `src/domain/observe/types.ts`).
- GUI bridge: `gui/src/bridge.rs::load_snapshot()` shells out to the CLI
  (`SHIPNODE_BIN`, default `shipnode`) or reads `gui/sample-snapshot.json` offline.

### 2. Evidence literacy (what to attach to every "fixed/done" claim)

| Check | Command | Pass threshold |
|---|---|---|
| Types mirror TS | `cargo test snapshot_parses_sample` | sample JSON parses; release name = last `/` segment |
| No drift in bridge | `cargo test` | all green |
| Lint gate (gardener) | `cargo clippy --all-targets -- -D warnings` | zero warnings |
| Format gate | `cargo fmt --check` | clean |
| Live parity (needs a `shipnode.config.ts` + SSH) | `shipnode monitor --once --json > /tmp/live.json` then GUI row count == `jq '[.fleets[] \| (.replicas | length) + (.unreachable | length)] | add'` | equal |
| Detail parity | `shipnode status` section for `<server>` vs GUI detail panel | same processes, same current release, same health |

## Build steps done in this run

1. One repeatable check: "GUI rows == snapshot fleets" (`cargo test` + sample JSON).
2. Wrapped in stable entry points: `bridge::load_snapshot()` / `bridge::sample_path()`.
3. Documented thresholds here (not in chat).
4. Require verifier output on every fix claim — no hand-rolled scripts, no "looks right".

Completion criterion: a repro + evidence pair exists for every GUI claim
(`cargo test` output + snapshot JSON used), produced with only these commands.
