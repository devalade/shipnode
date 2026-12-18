# Open deploy engine: strategy registry, events, injectable services and hook context

## Context

The deploy engine was closed in four places. Strategies were chosen by a private switch inside `DeployOrchestrator`, so a custom strategy could not be plugged in. Deploys had no structured lifecycle events, leaving watchers and tests to parse console output. `DeployService` constructed every collaborator itself, so callers could not swap the lock, health check, Caddy, accessories or listener. Hooks also had a broken context: `release` was never set, `ctx.exec` ignored `cwd`, `env` and `timeout`, and `ctx.env` was hardcoded to `production` even when the workspace was named another environment.

None of these change what a default deploy does.

## Decision

- **Hook context.** `HookContext` carries `app`, `release` (the release id), `releasePath` (the release directory on the server), and `env` (`config.environment ?? 'production'`). `exec(cmd, options)` resolves `cwd` relative to the hook directory unless absolute, passes `env` as `runWithDotenv`'s explicit environment (so it wins over `.env`), and forwards `timeout` to the executor. Workspace `environment` is an optional non-empty string on the schema and types, `.environment(name)` on the builder, and `environment` in composition options.
- **Strategy registry.** `StrategyRegistry` holds `StrategyRegistration` entries (`name`, `matches(app)`, `create(config, app, cwd)`). `register` prepends, so custom strategies win over defaults. `defaultStrategyRegistry()` registers orange, backend and frontend in today's order. `resolve(app)` returns the first match or throws `DeployError` with the app identity. `DeployOrchestrator` accepts an optional registry and uses it instead of the private switch.
- **Deploy events.** A typed `DeployEvent` union covers deploy, app, strategy stage/setup/start, hooks, symlink switch, health, traffic flip, release record and failures, with `app`, `release`, `hook`, `color`, `message` and `at`. The orchestrator emits through an optional `onEvent`; listener errors are caught and ignored. Console output is unchanged.
- **Injectable service.** `DeployService` accepts a `deps` object whose keys are all optional: `lock`, `healthCheck`, `caddy`, `accessories`, `strategies`, `onEvent` and `transport`. Omitted dependencies are the same defaults as before, so existing callers are untouched.

## Transport

File uploads go through `FileTransport { sync(SyncRequest): Promise<SyncResult> }` instead of strategies calling `execa('rsync')` directly. `SyncRequest` describes the transfer (sources, remote destination, excludes, copy-dest dirs, delete/relative/checksum flags, stream) and `RsyncTransport` in `src/infrastructure/ssh/rsync.ts` owns the rsync arg building (`-avz`, `--progress` when streaming, `-e` remote shell, `user@host:destination`) and the execa call. `releaseCopyArgs` and `rsyncRemoteShell` stay exported for orange, which keeps its own `LocalCommand` Effect service.

`StrategyContext.transport` carries the seam. `DeployOrchestrator` defaults to `new RsyncTransport(config.ssh)` and accepts an injected transport; `DeployServiceDeps` exposes `transport`. Backend stage, prebuilt staging and frontend stage call `ctx.transport.sync(...)` with the same effective rsync arguments as before. `HotSync` takes an injected transport (default `RsyncTransport`) too, and its stdout parsing is unchanged. `FileTransport`, `SyncRequest` and `RsyncTransport` are exported from the package entry point.

## Consequences

Callers can register custom strategies, observe deploy progress without scraping stdout, and test the service by injecting collaborators. `defaultStrategyRegistry()` and the default `DeployService` path keep existing deploys byte-for-byte equivalent; the only observable additions are the richer hook context, the optional `environment` setting, and emitted events when a listener is supplied.
