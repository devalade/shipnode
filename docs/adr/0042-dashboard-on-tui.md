# 0042. The dashboard is drawn with tui, bundled into the package

Date: 2026-12-29

## Context

`shipnode monitor` was drawn with Ink and React. The maintainer asked for the dashboard to be built with [tui](https://github.com/vercel-labs/tui), a TypeScript library that draws the whole terminal from plain state on every change.

Two facts about tui 0.5.3 matter for a CLI that people install with `npx`:

- Its npm package depends on `scriptc`, a compiler to native code. Installed on macOS, `tui` takes 442 MB. ShipNode runs on Node and never compiles.
- It asks for Node 24. ShipNode accepts Node 18.

It is also marked experimental: its API will change before 1.0.

## Decision

**tui replaces Ink and React** for the dashboard. The command stays `shipnode monitor`. (`shipnode dashboard` was an alias at first; ADR 0043 made it a command of its own.) Polling, health streaks, log streaming, `--once` and `--json` are unchanged.

**tui is a development dependency, bundled at build time.** `src/vendor/tui.ts` names the functions the dashboard uses. `scripts/bundle-tui.mjs` replaces its compiled form in `dist` with one 136 KB file built for Node 18, next to tui's Apache-2.0 license. The published package does not depend on tui, `scriptc`, Ink or React. In this repository a pnpm override leaves `scriptc` out of the install.

**tui is imported only through `src/vendor/tui.ts`.** An import of `'tui'` elsewhere would work here and fail once published. The version is pinned exactly, because the API is still moving.

**State and drawing are separate.** `monitor.ts` holds the state, keys and actions as plain fields. The files in `views/` are functions that draw it. There is no Effect here: nothing in it is a service or a typed failure that a caller handles.

**The mouse is on, except in the logs.** A click selects a row and a second click opens it. In the logs the terminal keeps the mouse, so a drag still selects text to copy.

## Consequences

- An upgrade of tui is a deliberate change, checked by `tests/unit/monitor-screen.test.ts` and `tests/unit/dashboard.test.ts`, which run the real screens in memory.
- `pnpm build` empties `dist` first. Files of removed modules used to stay in it and were published.
- The dashboard needs a terminal. Without one it says to use `--once` or `--json`.
- tui can also compile an app to a native executable. That is not used: the dashboard needs `ssh2` and the project's TypeScript config, which are loaded by Node.
