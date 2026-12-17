//! Bridge — the single paved path from servers to the GUI.
//!
//! The GUI never opens SSH. It reads exactly one shape (`ObserveState` JSON)
//! produced by exactly one command:
//!
//! ```sh
//! shipnode monitor --once --json [--app <name>] [--on <server>] [--config <path>]
//! ```
//!
//! That command is implemented by `takeSnapshot()` in `src/cli/observe.ts`.
//! Offline/dev mode reads `gui/sample-snapshot.json` (same shape, checked in).

use std::path::PathBuf;
use std::process::Command;

use anyhow::{Context, Result};

use crate::snapshot::ObserveState;

/// `shipnode` binary (or `SHIPNODE_BIN` override) used for live snapshots.
pub fn shipnode_bin() -> String {
    std::env::var("SHIPNODE_BIN").unwrap_or_else(|_| "shipnode".to_string())
}

/// Checked-in offline snapshot — same shape as `--once --json`.
pub fn sample_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("sample-snapshot.json")
}

/// Load a snapshot file (live `--once --json` output or the sample).
pub fn load_file(path: &std::path::Path) -> Result<ObserveState> {
    let text = std::fs::read_to_string(path)
        .with_context(|| format!("read snapshot {}", path.display()))?;
    parse(&text)
}

/// Parse snapshot JSON (camelCase from the TS seam → snake_case here).
pub fn parse(text: &str) -> Result<ObserveState> {
    // The TS seam emits camelCase (`lastUpdate`, `currentRelease`, ...).
    // Convert keys once so the Rust structs stay idiomatic snake_case.
    let mut value: serde_json::Value =
        serde_json::from_str(text).context("snapshot is not valid JSON")?;
    camel_to_snake(&mut value);
    serde_json::from_value(value).context("snapshot JSON does not match ObserveState")
}

/// Run the verifier CLI once and parse its stdout.
pub fn load_live(extra_args: &[String]) -> Result<ObserveState> {
    let bin = shipnode_bin();
    let output = Command::new(&bin)
        .arg("monitor")
        .arg("--once")
        .arg("--json")
        .args(extra_args)
        .output()
        .with_context(|| format!("spawn `{bin} monitor --once --json`"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        anyhow::bail!("`{bin} monitor --once --json` failed: {stderr}");
    }
    let stdout = String::from_utf8(output.stdout).context("snapshot stdout is not UTF-8")?;
    parse(&stdout)
}

fn camel_to_snake(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            let keys: Vec<String> = map.keys().cloned().collect();
            for key in keys {
                if let Some(mut v) = map.remove(&key) {
                    camel_to_snake(&mut v);
                    map.insert(to_snake(&key), v);
                }
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                camel_to_snake(item);
            }
        }
        _ => {}
    }
}

fn to_snake(camel: &str) -> String {
    // `lastUpdate` → `last_update`, `ok2xx` → `ok_2xx`, `httpCode` → `http_code`.
    // The TS seam emits lowerCamelCase, so three transitions suffice:
    // lower→Upper (`tU` → `t_u`), letter→digit (`k2` → `k_2`).
    // Digit→letter stays joined (`2xx` → `2xx`) to yield `ok_2xx`.
    let mut out = String::with_capacity(camel.len() + 4);
    let mut prev: Option<char> = None;
    for ch in camel.chars() {
        if ch.is_ascii_uppercase() {
            if matches!(prev, Some(p) if p.is_ascii_lowercase() || p.is_ascii_digit()) {
                out.push('_');
            }
            out.push(ch.to_ascii_lowercase());
        } else if ch.is_ascii_digit() {
            if matches!(prev, Some(p) if p.is_ascii_alphabetic()) {
                out.push('_');
            }
            out.push(ch);
        } else {
            out.push(ch);
        }
        prev = Some(ch);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sample_loads_through_bridge() {
        let state = load_file(&sample_path()).expect("sample loads");
        assert_eq!(state.fleets.len(), 2);
    }

    #[test]
    fn key_conversion_matches_struct_fields() {
        assert_eq!(to_snake("lastUpdate"), "last_update");
        assert_eq!(to_snake("currentRelease"), "current_release");
        assert_eq!(to_snake("httpCode"), "http_code");
        assert_eq!(to_snake("responseMs"), "response_ms");
        assert_eq!(to_snake("deployLock"), "deploy_lock");
        assert_eq!(to_snake("ageSeconds"), "age_seconds");
        assert_eq!(to_snake("ok2xx"), "ok_2xx");
        assert_eq!(to_snake("err4xx"), "err_4xx");
        assert_eq!(to_snake("err5xx"), "err_5xx");
        assert_eq!(to_snake("serviceActive"), "service_active");
    }
}
