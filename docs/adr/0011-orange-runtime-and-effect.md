# OpenOrange runtime, written in Effect

## Context

OpenOrange (`open-orange`, the `orange` CLI) runs a Cloudflare Worker on Node: `orange serve` loads the Worker and keeps its Durable Objects, D1 and KV in a Rivet engine. Until now each such app was deployed by hand: a Docker image built from `orange deploy --dry-run`, a compose file with the engine, and a Caddy container routing by host.

## Decision

`runtime: 'orange'` (builder: `.orange({ config })`) deploys an OpenOrange app as a backend app.

- **Build locally.** The app's build runs (`orange.build`, default `<pm> run build`), then `orange deploy --dry-run` packages it. The release is laid out as the runtime at the root (`package.json`, lockfile, `dist/`) and the Worker in `worker/`, so it installs like any Node app and the Worker needs no dependencies at run time.
- **Refuse what cannot run.** A wrangler config with `images`, `vectorize` or `artifacts` stops the deploy before upload: OpenOrange throws on those at request time.
- **One Rivet engine per server.** `rivetdev/engine` runs as the `shipnode-rivet` container on `127.0.0.1:6420`, shared by every orange app on the box. Every deploy makes sure it is running and healthy and that the `default` pool exists, so `setup` only has to install Docker. The admin token lives in `~/.shipnode/rivet/token` and is never rotated.
- **Credentials outside `.env`.** `RIVET_ENDPOINT` goes to `<app>/shared/.rivet.env`, read with `node --env-file`, which does not override variables already set. `shipnode env` replaces the user's `.env` and so can never drop it.
- **PM2, blue-green, health checks and Caddy are unchanged.** `OrangeStrategy` extends `BackendStrategy`; the web process command becomes `node --env-file=… ../dist/bin.js serve --config <config>`, run from `worker/`. The runtime is installed fully in the release, so there is nothing to relink.
- **Plain HTTP behind a proxy.** `caddy.http` (builder: `.plainHttp()`) serves `http://<domain>`. Behind Cloudflare's Flexible mode, a bare domain makes Caddy redirect the proxied HTTP request back to HTTPS forever.

## State and fleets

The engine stores state on the server it runs on. Two servers running the same orange app have two separate databases. Run apps that use Durable Objects, D1 or KV on one server; replicate only stateless Workers.

## Effect for new code

New modules are written in [Effect](https://effect.website) (v4). The orange runtime is the first: `src/domain/runtime/orange/` holds typed errors (`Data.TaggedError`), the `Remote` and `Local` services, and the packaging and engine programs. `runOrange` is the only seam: it provides the services, runs the program, and turns a typed failure into a `DeployError` for the orchestrator.

Existing code keeps `better-result`. It is not rewritten to Effect for its own sake; a module moves when it is being reworked anyway.
