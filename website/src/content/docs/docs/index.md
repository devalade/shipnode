---
title: ShipNode
description: Run Node.js apps or Cloudflare Workers on your servers with PM2, wattpm or OpenOrange.
---

ShipNode deploys applications over SSH to one or more Ubuntu or Debian servers. Define your apps, hosts and services in `shipnode.config.ts`.

[![ShipNode homepage showing the install and deployment commands and detected frameworks](/landing-page.png)](/)

## Choose a runtime

| Workload | Runtime | How it runs |
| --- | --- | --- |
| Node.js API, queue consumer or scheduled job | [PM2](/docs/pm2/) (default) | PM2 supervises Node.js processes. |
| Node.js server using multiple CPU cores | [wattpm](/docs/watt/) | Worker threads share one port under systemd. |
| Cloudflare Worker moving to your own VPS | [OpenOrange](/docs/orange/) | PM2 runs the Worker on Node.js. A local Rivet engine stores Durable Objects, D1 and KV. |

PM2 and wattpm can run without Docker. OpenOrange requires Docker for Rivet. For a [static frontend](/docs/configuration/#static-frontend), Caddy serves the built files directly.

## What it does

- **Zero-downtime releases.** Timestamped directories + atomic `current` symlink flip.
- **Process supervision.** PM2 or systemd keeps processes running.
- **HTTPS edge.** Caddy reverse proxy with automatic certificates.
- **Health checks + rollback.** Verifies the new release; reverts if it fails.
- **One config file.** A typed `shipnode.config.ts` per project.

## Who it's for

You have a VPS (Ubuntu or Debian), a Node.js app or a compatible Cloudflare Worker, and you want a real deploy workflow without rebuilding a platform from shell history.

## Next steps

- [Install](/docs/install/)
- [Quick start](/docs/quick-start/)
- [Configuration](/docs/configuration/)

## Pair these docs with an AI

Every page on this site has actions in the header to **Copy as Markdown**, **View the raw .md**, or jump straight into **Claude** or **ChatGPT** with the current page pre-loaded as context.

Working inside [Claude Code](https://claude.com/claude-code)? The `shipnode` skill ships with the CLI and knows the full command surface — deploys, rollbacks, Caddy/PM2 templates, `.env` management, server inspection. It auto-triggers when you describe a deploy task, or run `/shipnode` to invoke it directly.
