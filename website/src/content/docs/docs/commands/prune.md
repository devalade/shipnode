---
title: shipnode prune
description: Remove apps, balancer sites and accessories the config no longer places on a server.
---

Deploy only adds. When you rename or remove an app, when [`.replicas()`](/docs/load-balancer/#replicas-from-a-pool) picks different servers, or when you drop an accessory, the old copy keeps running. `prune` removes it.

```bash
npx shipnode prune
```

It prints what it would remove on each server, then asks before removing anything. Without a terminal (CI) it removes nothing unless you pass `--yes`.

## What it removes

| Found on the server | Removed when | What removing does |
|---|---|---|
| An app folder | The config does not place that app on this server | Deletes its PM2 processes, its Caddy site and its folder, including shared files and `.env` |
| A balancer site | The config has no balancer for that app on this server | Deletes the site file |
| An accessory container | The config has no accessory of that name on this server | Removes the container. Its data and generated password stay on the server |

Caddy is checked and reloaded when a site was removed.

## It only touches this project

Several projects can share one server, even one folder. Deploy marks what it creates with the project name (the `name` in `package.json`), and prune uses that mark:

- **Marked with this project:** listed and removed.
- **Marked with another project:** never listed, never removed.
- **Unmarked:** deployed by a ShipNode version older than the marks. Listed separately and left alone unless you pass `--unmarked`.

Apps get their mark the next time they are deployed.

## Before you confirm

The config is the only source of truth. If you run prune with a config that leaves an app out (another `--config`, or an environment variable that changes the list), that app is listed for removal. Read the list.

Prune does not remove accessory data, apps on the wattpm runtime (they are reported as skipped), the OpenOrange engine, or anything on a server that is no longer in the config.

## Options

| Flag | Purpose |
|---|---|
| `--dry-run` | Print the list and remove nothing. |
| `--yes` | Remove without asking. |
| `--unmarked` | Also remove unmarked items. |
| `--on <server>` | Only this server. |
| `--json` | Print the list as JSON and remove nothing. |
| `--config <path>` | Use a non-default config file. |
