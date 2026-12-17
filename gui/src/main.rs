//! Shipnode GUI — GPUI PaaS console (v1: read-only fleet visualization).
//!
//! Paved path: the window renders an [`ObserveState`] loaded once at startup
//! from either `sample-snapshot.json` (default, offline) or the live verifier
//! CLI `shipnode monitor --once --json` (`--live`). No SSH in this process.

mod bridge;
mod snapshot;

use gpui::{
    div, prelude::*, px, rgb, size, App, Application, Bounds, Context, SharedString, Window,
    WindowBounds, WindowOptions,
};

use snapshot::{describe_fleet, release_name_of, ObserveState};

struct ShipnodeView {
    state: ObserveState,
    source: SharedString,
}

impl Render for ShipnodeView {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        let total_replicas: usize = self
            .state
            .fleets
            .iter()
            .map(|f| f.replicas.len() + f.unreachable.len())
            .sum();
        let header = format!(
            "Shipnode — {} {} on {} {}",
            self.state.fleets.len(),
            if self.state.fleets.len() == 1 {
                "product"
            } else {
                "products"
            },
            total_replicas,
            if total_replicas == 1 {
                "replica"
            } else {
                "replicas"
            }
        );
        let updated: SharedString = self
            .state
            .last_update
            .clone()
            .unwrap_or_else(|| "never".to_string())
            .into();
        let source: SharedString = self.source.clone();

        let mut root = div()
            .flex()
            .flex_col()
            .gap_3()
            .bg(rgb(0x1e1e2e))
            .size_full()
            .p_4()
            .text_color(rgb(0xcdd6f4))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(div().text_xl().text_color(rgb(0xffffff)).child(header))
                    .child(
                        div()
                            .text_sm()
                            .text_color(rgb(0x9399b2))
                            .child(format!("updated {updated} · source {source}")),
                    ),
            );

        if self.state.fleets.is_empty() {
            root = root.child(
                div()
                    .border_1()
                    .border_color(rgb(0x45475a))
                    .p_4()
                    .child("Nothing to monitor: no server runs an app or accessory."),
            );
            return root;
        }

        for fleet in &self.state.fleets {
            let (ok, headline) = describe_fleet(fleet);
            let tone = if ok { rgb(0xa6e3a1) } else { rgb(0xf38ba8) };
            let title: SharedString = format!("{} · {}", fleet.app, headline).into();

            let mut panel = div()
                .flex()
                .flex_col()
                .gap_2()
                .border_1()
                .border_color(rgb(0x45475a))
                .p_3()
                .child(div().text_color(tone).child(title));

            for replica in &fleet.replicas {
                let release = release_name_of(replica.snapshot.current_release.as_deref())
                    .unwrap_or("no release");
                let online = replica
                    .snapshot
                    .processes
                    .iter()
                    .filter(|p| p.status == "online")
                    .count();
                let total = replica.snapshot.processes.len();
                let cpu: f32 = replica.snapshot.processes.iter().map(|p| p.cpu).sum();
                let mem: f32 = replica.snapshot.processes.iter().map(|p| p.memory).sum();
                let health = replica
                    .snapshot
                    .health
                    .as_ref()
                    .map(|h| format!("{} {} {}", h.status, h.http_code, h.response_ms))
                    .unwrap_or_else(|| "no probe".to_string());
                let line: SharedString = format!(
                    "{} · {} · {}/{} online · cpu {:.1} · mem {:.0}MB · health {}",
                    replica.server, release, online, total, cpu, mem, health
                )
                .into();
                let row_color = if replica.reachable {
                    rgb(0xcdd6f4)
                } else {
                    rgb(0xf38ba8)
                };
                panel = panel.child(div().text_sm().text_color(row_color).child(line));
            }
            for server in &fleet.unreachable {
                let line: SharedString = format!("{server} · unreachable").into();
                panel = panel.child(div().text_sm().text_color(rgb(0xf38ba8)).child(line));
            }
            root = root.child(panel);
        }

        root.child(
            div()
                .text_sm()
                .text_color(rgb(0x9399b2))
                .child("read-only v1 · live: shipnode-gui --live [--app <name>] [--on <server>] · verify: cargo test + shipnode monitor --once --json"),
        )
    }
}

fn load_initial_state() -> (ObserveState, SharedString) {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--live") {
        let passthrough: Vec<String> = args.into_iter().filter(|a| a != "--live").collect();
        match bridge::load_live(&passthrough) {
            Ok(state) => (state, "live monitor --once --json".into()),
            Err(e) => {
                eprintln!("live snapshot failed ({e}); falling back to sample");
                let state =
                    bridge::load_file(&bridge::sample_path()).expect("sample snapshot loads");
                (state, "sample (live failed)".into())
            }
        }
    } else if let Some(path) = snapshot_arg(&args) {
        let state = bridge::load_file(std::path::Path::new(&path)).expect("snapshot file loads");
        (state, format!("file {path}").into())
    } else {
        let state = bridge::load_file(&bridge::sample_path()).expect("sample snapshot loads");
        (state, "sample-snapshot.json".into())
    }
}

fn snapshot_arg(args: &[String]) -> Option<String> {
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == "--snapshot" {
            return iter.next().cloned();
        }
    }
    None
}

fn main() {
    let (state, source) = load_initial_state();
    Application::new().run(move |cx: &mut App| {
        let bounds = Bounds::centered(None, size(px(900.), px(640.)), cx);
        cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                ..Default::default()
            },
            |_, cx| {
                cx.new(|_| ShipnodeView {
                    state: state.clone(),
                    source: source.clone(),
                })
            },
        )
        .expect("open shipnode window");
    });
}
