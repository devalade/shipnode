---
title: shipnode graph
description: Print resources, placement, dependencies and deploy order without connecting to servers.
---

```bash
npx shipnode graph
npx shipnode graph --json
npx shipnode graph --config shipnode.staging.config.ts
```

Evaluates `shipnode.config.ts` and prints every resource in deploy order: servers, databases and other accessories, then apps. It never connects to a server. It works with both the [composition API](/docs/composition/) and builder configs.

| Option | Purpose |
|---|---|
| `--json` | Print the graph as JSON for scripts and AI agents. |
| `--config <path>` | Use a different config file. |

The JSON has `ok: true` with `resources` (`id`, `kind`, `name`, `placement`, and `appKind` or `service`), `edges` (`from`, `to`, `kind`: `on`, `connect` or `member`) and `order`. When the config is invalid it has `ok: false` and `issues`, each with `resource`, `message` and `hint`, and the command exits with code 1.
