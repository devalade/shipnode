//! Snapshot types — serde mirror of the TypeScript observe seam.
//!
//! Paved-path rule: this is the ONLY shape the GUI understands. There is no
//! SSH, no `ssh2`, no socket code in this crate. Live data arrives exclusively
//! as `shipnode monitor --once --json` output parsed into [`ObserveState`].
//!
//! TS sources of truth:
//! - `src/domain/observe/snapshot.ts` (ServerSnapshot, AppSnapshot, FleetView, ReplicaView)
//! - `src/domain/observe/types.ts` (ProcessInfo, SystemInfo, HealthInfo, ...)
//! - `src/domain/deploy/convergence.ts` (FleetConvergence)
//! - `src/services/observe/session.ts` (ObserveState)
//! - `src/services/observe/events.ts` (ObserveEvent)

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ObserveState {
    #[serde(default)]
    pub servers: Vec<ServerSnapshot>,
    #[serde(default)]
    pub fleets: Vec<FleetView>,
    #[serde(default)]
    pub events: Vec<ObserveEvent>,
    #[serde(default)]
    pub last_update: Option<String>,
    #[serde(default)]
    pub polling: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerSnapshot {
    pub server: String,
    pub timestamp: String,
    pub system: SystemInfo,
    #[serde(default)]
    pub accessories: Option<Vec<AccessoryInfo>>,
    pub deploy_lock: Option<DeployLockInfo>,
    #[serde(default)]
    pub apps: Vec<AppSnapshot>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub planned_apps: Option<Vec<PlannedApp>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlannedApp {
    pub app: String,
    pub app_type: AppType,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AppType {
    Backend,
    Frontend,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppSnapshot {
    pub app: String,
    pub app_type: AppType,
    #[serde(default)]
    pub processes: Vec<ProcessInfo>,
    pub current_release: Option<String>,
    #[serde(default)]
    pub releases: Vec<ReleaseRecord>,
    #[serde(default)]
    pub health: Option<HealthInfo>,
    #[serde(default)]
    pub caddy: Option<CaddyInfo>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FleetView {
    pub app: String,
    pub app_type: AppType,
    #[serde(default)]
    pub replicas: Vec<ReplicaView>,
    pub convergence: FleetConvergence,
    #[serde(default)]
    pub unreachable: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplicaView {
    pub server: String,
    pub snapshot: AppSnapshot,
    pub system: SystemInfo,
    pub reachable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FleetConvergence {
    #[serde(default)]
    pub releases: Vec<String>,
    #[serde(default)]
    pub undeployed: Vec<String>,
    pub converged: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProcessInfo {
    pub name: String,
    #[serde(default = "default_pm2_name")]
    pub pm2_name: String,
    #[serde(default)]
    pub supervisor: Option<String>,
    pub pid: Option<u32>,
    pub status: String,
    #[serde(default)]
    pub cpu: f32,
    #[serde(default)]
    pub memory: f32,
    #[serde(default)]
    pub uptime: u64,
    #[serde(default)]
    pub restarts: u32,
    #[serde(default = "default_exec_mode")]
    pub exec_mode: String,
    #[serde(default = "default_instances")]
    pub instances: u32,
    #[serde(default)]
    pub unstable_restarts: u32,
    #[serde(default)]
    pub node_version: Option<String>,
    pub exit_code: Option<i32>,
}

fn default_pm2_name() -> String {
    String::new()
}

fn default_exec_mode() -> String {
    "unknown".to_string()
}

fn default_instances() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SystemInfo {
    #[serde(default)]
    pub load1: f64,
    #[serde(default)]
    pub load5: f64,
    #[serde(default)]
    pub load15: f64,
    #[serde(default = "default_cores")]
    pub cores: u32,
    #[serde(default)]
    pub total_mem: u64,
    #[serde(default)]
    pub used_mem: u64,
    #[serde(default)]
    pub total_disk: u64,
    #[serde(default)]
    pub used_disk: u64,
    #[serde(default)]
    pub uptime: u64,
}

fn default_cores() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeployLockInfo {
    pub locked_at: String,
    pub age_seconds: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HealthInfo {
    pub status: String,
    pub http_code: u16,
    pub response_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccessoryInfo {
    pub name: String,
    pub status: String,
    pub health: String,
    pub image: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CaddyInfo {
    pub service_active: bool,
    #[serde(default)]
    pub total: u64,
    #[serde(default)]
    pub ok_2xx: u64,
    #[serde(default)]
    pub err_4xx: u64,
    #[serde(default)]
    pub err_5xx: u64,
    #[serde(default)]
    pub recent: Vec<CaddyRequest>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CaddyRequest {
    pub status: u16,
    pub method: String,
    pub uri: String,
    pub ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReleaseRecord {
    pub timestamp: String,
    pub status: String,
    #[serde(default)]
    pub duration: u64,
    #[serde(default)]
    pub git_commit: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ObserveEvent {
    HealthFailing {
        at: String,
        server: String,
        app: String,
        streak: u32,
    },
    HealthRecovered {
        at: String,
        server: String,
        app: String,
    },
    ServerUnreachable {
        at: String,
        server: String,
        message: String,
    },
    ServerRecovered {
        at: String,
        server: String,
    },
    AppError {
        at: String,
        server: String,
        app: String,
        message: String,
    },
    Notice {
        at: String,
        message: String,
    },
}

/// The release directory name — what is comparable between replicas.
/// Mirrors `releaseNameOf()` in `src/domain/observe/snapshot.ts`.
pub fn release_name_of(current_release: Option<&str>) -> Option<&str> {
    current_release
        .and_then(|full| full.rsplit('/').next())
        .filter(|name| !name.is_empty())
}

/// One-line fleet headline. Mirrors `describeFleet()` in
/// `src/cli/monitor/fleet-model.ts` (wording kept identical so GUI and TUI agree).
pub fn describe_fleet(fleet: &FleetView) -> (bool, String) {
    let total = fleet.replicas.len() + fleet.unreachable.len();
    let mut bad: Vec<String> = Vec::new();
    let mut warn: Vec<String> = Vec::new();
    if !fleet.unreachable.is_empty() {
        bad.push(format!(
            "{}/{} unreachable: {}",
            fleet.unreachable.len(),
            total,
            fleet.unreachable.join(", ")
        ));
    }
    if fleet.convergence.releases.len() > 1 {
        bad.push(format!(
            "split across {} releases - a roll stopped partway",
            fleet.convergence.releases.len()
        ));
    }
    if !fleet.convergence.undeployed.is_empty() {
        warn.push(format!(
            "no release on {}",
            fleet.convergence.undeployed.join(", ")
        ));
    }
    if !bad.is_empty() || !warn.is_empty() {
        let mut parts = bad;
        parts.extend(warn);
        return (false, parts.join(" · "));
    }
    let text = if total > 1 {
        format!(
            "converged on {}",
            fleet
                .convergence
                .releases
                .first()
                .map(String::as_str)
                .unwrap_or("no release")
        )
    } else {
        "ok".to_string()
    };
    (true, text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_parses_sample() {
        let path = crate::bridge::sample_path();
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("read sample {}: {e}", path.display()));
        let state: ObserveState = crate::bridge::parse(&text).expect("sample parses");
        assert_eq!(state.fleets.len(), 2);
        assert_eq!(state.servers.len(), 2);

        let api = state
            .fleets
            .iter()
            .find(|f| f.app == "api")
            .expect("api fleet");
        assert!(!api.convergence.converged);
        assert_eq!(api.convergence.releases.len(), 2);

        let web = state
            .fleets
            .iter()
            .find(|f| f.app == "web")
            .expect("web fleet");
        assert!(web.convergence.converged);

        let replica = &api.replicas[0];
        assert_eq!(
            release_name_of(replica.snapshot.current_release.as_deref()),
            Some("20240102T090000")
        );
    }

    #[test]
    fn release_name_of_handles_paths() {
        assert_eq!(
            release_name_of(Some("/var/www/api/releases/20240102T090000")),
            Some("20240102T090000")
        );
        assert_eq!(release_name_of(None), None);
        assert_eq!(release_name_of(Some("")), None);
    }

    #[test]
    fn fleet_row_count_matches_snapshot() {
        let text = std::fs::read_to_string(crate::bridge::sample_path()).unwrap();
        let state: ObserveState = crate::bridge::parse(&text).unwrap();
        let rows: usize = state
            .fleets
            .iter()
            .map(|f| f.replicas.len() + f.unreachable.len())
            .sum();
        // Sample: api on 2 replicas + web on 1 = 3 rows.
        assert_eq!(rows, 3);
    }
}
