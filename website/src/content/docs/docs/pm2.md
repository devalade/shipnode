---
title: PM2 runtime
description: Run Node.js APIs, queue consumers and scheduled jobs on your VPS with ShipNode’s default process manager.
---

ShipNode uses PM2 by default for Node.js backends. Start here if your application listens on an HTTP port or runs background jobs. You can keep using the same entry point as in development, provided the server listens on `process.env.PORT`.

## Deploy an API

Save this as `shipnode.config.ts`. Replace the example IP and domain, and use a health route your app actually serves.

```ts
import { shipnode } from '@devalade/shipnode';

export default shipnode
  .backend()
  .ssh({ host: '203.0.113.10', user: 'deploy' })
  .deployTo('/var/www/api')
  .pm2('api', { instances: 2 })
  .port(3000)
  .domain('api.example.com')
  .healthCheck('/health')
  .build();
```

Follow the [quick start](/docs/quick-start/) to provision the server. Run `shipnode deploy` from your project directory and check the result with `shipnode status`.

With a domain and a web port, ShipNode starts a new release on the alternate port and checks it before switching Caddy to that release. Allow enough memory for both releases during the switch.

## Run background jobs

Add a [worker](/docs/workers/) before `.build()` for each long-running process. For example, `.worker({ name: 'mailer', command: 'node dist/mailer.js' })` runs a mail queue consumer alongside the API. A worker-only backend can omit the domain and port.

## Other workloads

Use [wattpm](/docs/watt/) for web workers that share a port in one process. To move a Cloudflare Worker onto your server, use [OpenOrange](/docs/orange/). It runs under PM2 and adds a local storage engine.
