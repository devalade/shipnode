# Agent Instructions

## Git branch naming

- Never create branches with the `codex/` prefix.
- For implementation PRs, use descriptive prefixes such as `feature/`, `fix/`, `chore/`, or the repository's established convention.

## Effect for new modules

- New modules are written in Effect (v4): typed errors with `Data.TaggedError`, dependencies as `Context.Service`, one `run*` seam that converts typed failures for the Promise-based callers. See `src/domain/runtime/orange/` and `docs/adr/0011-orange-runtime-and-effect.md`.
- Do not rewrite existing `better-result` code to Effect unless that module is being reworked anyway.

## Error handling

- Use `better-result` for expected/domain failures in existing modules.
- Prefer `Result<T, E>` with typed `TaggedError` classes for recoverable errors such as missing app targets, invalid server targets, missing accessories, validation failures, and command precondition failures.
- Keep exceptions for programmer defects and unexpected infrastructure failures at process or adapter boundaries.
- At CLI boundaries, convert `Result.err(...)` into a clear `ui.error(...)` message and exit code `1`.
- Use the project-local skills when adopting or migrating error handling:
  - `.claude/skills/better-result-adopt`
  - `.claude/skills/better-result-migrate-v2`
