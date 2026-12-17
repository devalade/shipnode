# Shipnode GUI — trust-kitchen placement

Leading words: **trust-ladder · feature-map · verification-cli · paved-path · gardener**.

## 1. Locate on the ladder (TRUST_LADDER.md)

**Rung 1 — babysit.** Evidence:

- No prior GUI agent runs to count rescues from (0/5 unattended successes).
- The request was vague ("Create a GUI", form factor answered only as `https://gpui.rs/`,
  scope answered only as "visualise all his product / act like a PAAS").
- Required clarification before building (asked form-factor / scope / seam questions).

Per the ladder: **do not scale parallelism. Build exactly one missing trust artifact
for the next rung.** For a GUI that means, in order:

1. `gui/FEATURE_MAP.md` — where every Shipnode feature lives in the GUI (this run).
2. `gui/src/bridge.rs` + `gui/sample-snapshot.json` — the verification CLI seam (this run).
3. Paved-path refactor — GUI talks to servers **only** through snapshot JSON (this run).
4. Gardener gates — `cargo fmt --check` + `cargo clippy -D warnings` (this run).

Advance to Rung 2 (trusted solo) only when the same GUI task class completes twice
in a row with zero rescues and verifier output attached.

## 2. Hardening order applied to this GUI

| Layer | Artifact in this run |
|---|---|
| 1. Codebase / architecture | `gui/src/snapshot.rs` + `gui/src/bridge.rs`: SSH is unrepresentable from the GUI — the only inbound shape is `ObserveState` JSON. No `ssh2`, no socket code in `gui/Cargo.toml`. |
| 2. Static analysis | `cargo clippy -- -D warnings` + `cargo fmt --check` required before any "done" claim. |
| 3. Rules / skills | `gui/FEATURE_MAP.md` (map) + `gui/VERIFICATION.md` (how to prove it). |
| 4. Human review | Mine for missing upper layers only; never the safety net. |

## 3. Correction rule

Every correction in this session must end as a codebase constraint, lint gate,
or map/verifier update — never as chat text alone — or be explicitly marked throwaway.
