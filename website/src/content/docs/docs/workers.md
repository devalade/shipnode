---
title: Workers
description: Long-running PM2 processes deployed alongside the web app.
---

A backend can run additional long-running processes alongside the web server. PM2 supervises all of them under one deployment.

```ts
import { backend, defineConfig, server } from '@devalade/shipnode';

const production = server('production').ssh('203.0.113.10');

const api = backend('api')
  .on(production)
  .port(3000)
  .instances(2)
  .process({ name: 'mailer', command: 'node dist/worker.js' })
  .process({ name: 'cron', command: 'node dist/cron.js', env: { JOB: 'cleanup' } });

export default defineConfig([api], { remotePath: '/var/www/api' });
```

## Targeting one process

By default `logs`, `restart`, `stop` operate on the whole deployment. Use `--process <name>` to target one (use the short name from your config):

```bash
npx shipnode logs    --process mailer
npx shipnode restart --process cron
```

## PM2 naming

PM2 has a flat global namespace, so two deployments with a process named `mailer` on the same host would collide. ShipNode prefixes extra process names with the app name when registering with PM2.

`backend('api')` with `.process({ name: 'mailer' })` appears in `pm2 list` as `api` and `api-mailer`. You always use the short name (`mailer`) in shipnode commands.

## Worker-only deployments

Use `worker()` for an app with no web server — useful for queue consumers or cron runners. It has its own releases and deploys:

```ts
import { defineConfig, server, worker } from '@devalade/shipnode';

const production = server('production').ssh('203.0.113.10');

const jobs = worker('jobs').on(production).start('node dist/worker.js');

export default defineConfig([jobs], { remotePath: '/var/www/queue-runner' });
```
