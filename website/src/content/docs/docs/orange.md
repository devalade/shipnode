---
title: OpenOrange runtime
description: Run a Cloudflare Worker on your VPS with OpenOrange, keeping Durable Objects, D1 and KV in a Rivet engine on the server.
---

If you have a Cloudflare Worker and want to move hosting to your own VPS, [OpenOrange](https://www.npmjs.com/package/open-orange) runs compatible Worker code on Node.js. ShipNode packages the Worker locally, uploads the release and runs `orange serve` under PM2. Caddy handles HTTPS.

## Before moving off Cloudflare

- Check your Wrangler bindings. ShipNode rejects `images`, `vectorize` and `artifacts` before upload. Replace any features that rely on them before deploying.
- Keep stateful Workers on **one server**. Durable Objects, D1 and KV use a local Rivet engine. Two servers have separate data stores. Only replicate stateless Workers.
- Plan the data transfer separately. Deploying code does **not** copy existing Cloudflare data. Test your migration against a staging instance and verify records before routing production traffic to the VPS.

## Configure the Worker

Install the [ShipNode CLI](/docs/install/) and add OpenOrange to the Worker project.

```bash
pnpm add -D open-orange
```

Save this as `shipnode.config.ts`. Replace the server IP, domain and Wrangler file with your own values. Make sure the Worker answers `/health` or choose another route.

```ts
import { shipnode } from '@devalade/shipnode';

export default shipnode
  .orange({ config: 'wrangler.jsonc' })
  .ssh({ host: '203.0.113.10', user: 'deploy' })
  .deployTo('/var/www/game')
  .pm2('game')
  .port(3010)
  .domain('game.example.com')
  .healthCheck('/health')
  .build();
```

| Option | Default | Description |
|---|---|---|
| `orange.config` | `wrangler.jsonc` | Wrangler config that `orange deploy` packages. |
| `orange.build` | the app's `build` script, run locally | Local build command run before packaging. |
| `orange.engineImage` | `rivetdev/engine:3.1.1` | Rivet engine image started on the server. |

`plainHttp()` serves `http://<domain>` from Caddy. Use it only when TLS ends in front of the server, such as Cloudflare's Flexible mode, where Caddy's HTTPS redirect would loop.

## Deploy and verify

Use a staging domain pointed at the VPS first. Follow the [server prerequisites](/docs/quick-start/) before setup. The commands below assume the CLI is on your PATH. For a project-local installation, use `pnpm exec shipnode`.

```bash
shipnode config validate
shipnode deploy --dry-run
shipnode setup
shipnode deploy
shipnode status
shipnode logs
curl -fsS https://game.example.com/health
```

Setup installs Docker for Rivet. Each deploy runs your build locally, packages the Worker with `orange deploy --dry-run`, uploads the release and checks the engine. ShipNode starts the new release under PM2 and checks its health before switching Caddy to it.

Before changing DNS, test a request that reads and writes each binding you use. Confirm that secrets, scheduled tasks and external services work in the new environment. Plan a final data sync and a rollback path for any writes made during the switch.

## State and recovery

ShipNode runs one `shipnode-rivet` container per server on `127.0.0.1:6420`. OpenOrange apps on that server share the engine. The runtime gets `RIVET_ENDPOINT` from `shared/.rivet.env`, separate from the app's `.env`.

Run these checks on the VPS if the engine fails to start.

```bash
docker ps --filter name=shipnode-rivet
curl -fsS http://127.0.0.1:6420/health
```

`shipnode rollback` switches application releases. It leaves Rivet data in place. Back up the engine's Docker volumes separately and test recovery before moving production data.
