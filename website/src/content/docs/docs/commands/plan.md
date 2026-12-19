---
title: shipnode plan
description: Print the deploy dry-run as structured data without connecting to servers.
---

```bash
npx shipnode plan
npx shipnode plan --json
npx shipnode plan --app api
npx shipnode plan --skip-build --config shipnode.staging.config.ts
```

Builds the same preview as `shipnode deploy --dry-run`: workspace servers, each
app's deploy flow, build step, Caddy site and hints, then each accessory's
Docker flow. It never connects to a server and makes no changes locally or
remotely. Without `--json` it prints the same human-readable preview.

| Option | Purpose |
|---|---|
| `--json` | Print the plan as JSON for scripts and AI agents. |
| `--app <name>` | Plan one app instead of the whole workspace. |
| `--skip-build` | Show the plan as if `deploy --skip-build` were passed. |
| `--config <path>` | Use a different config file. |

`deploy --dry-run --json` is an alias for `plan --json`.

The JSON has `ok: true` with `plan`: `workspace` (servers, remote path, Node
version), `apps` (placement, rolling, PM2 processes, build, steps, hints and
Caddy; a frontend's `build.env` lists the variable names its local build gets,
without values) and `accessories` (server, image, ports, volumes, networks and Docker
steps). On a config or target error it has `ok: false` and `issues`, each with
`resource`, `message` and `hint`, and the command exits with code 1.
