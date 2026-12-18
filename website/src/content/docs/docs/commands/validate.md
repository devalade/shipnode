---
title: shipnode validate
description: Validate the configuration and list its apps, servers and accessories.
---

```bash
npx shipnode validate
npx shipnode validate --json
npx shipnode validate --config shipnode.staging.config.ts
npx shipnode config validate --json
```

Evaluates `shipnode.config.ts` against the schema and checks composition
placements, dependencies and required settings. It never connects to a server.
`shipnode config validate` runs the same validation.

| Option | Purpose |
|---|---|
| `--json` | Print the validation result as JSON for scripts and AI agents. |
| `--config <path>` | Use a different config file. |

The JSON has `ok: true` with `apps`, `servers` and `accessories` (resource
names), or `ok: false` with `issues`, each having `resource`, `message` and
`hint`. A composition reports every issue at once. On failure the command exits
with code 1.
