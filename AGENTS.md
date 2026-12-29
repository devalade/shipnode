# Agent Instructions

## Git branch naming

- Never create branches with the `codex/` prefix.
- For implementation PRs, use descriptive prefixes such as `feature/`, `fix/`, `chore/`, or the repository's established convention.

## Effect for new modules

- New modules are written in Effect (v4): typed errors with `Data.TaggedError`, dependencies as `Context.Service`, one `run*` seam that converts typed failures for the Promise-based callers. See `src/domain/runtime/orange/` and `docs/adr/0011-orange-runtime-and-effect.md`.
- Do not rewrite existing `better-result` code to Effect unless that module is being reworked anyway.

## Terminal dashboard

- `shipnode monitor` watches; `shipnode dashboard` acts, by running `shipnode` commands as child processes. Never give the dashboard a remote action of its own: add or extend a command. See `docs/adr/0043-dashboard-acts-monitor-watches.md`.
- Both are drawn with tui. Import it from `src/vendor/tui.ts`, never from `'tui'`: it is bundled at build time and is not a dependency of the published package. See `docs/adr/0042-dashboard-on-tui.md`.

## Error handling

- Use `better-result` for expected/domain failures in existing modules.
- Prefer `Result<T, E>` with typed `TaggedError` classes for recoverable errors such as missing app targets, invalid server targets, missing accessories, validation failures, and command precondition failures.
- Keep exceptions for programmer defects and unexpected infrastructure failures at process or adapter boundaries.
- At CLI boundaries, convert `Result.err(...)` into a clear `ui.error(...)` message and exit code `1`.
- Use the project-local skills when adopting or migrating error handling:
  - `.claude/skills/better-result-adopt`
  - `.claude/skills/better-result-migrate-v2`

## Deploy

- The website deploys to https://shipnode.dev via GitHub Pages from the `v3` branch only (the environment allows `v*` branches).
- Pushes to `v3` that touch `website/**` deploy automatically.
- Manual deploy: `pnpm deploy:website [ref]` (needs `gh` auth and the ref pushed).
- npm releases are run locally by the maintainer, not by agents.
