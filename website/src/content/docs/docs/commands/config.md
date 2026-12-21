---
title: shipnode config
description: Inspect the resolved configuration.
---

```bash
npx shipnode config show
npx shipnode config path
```

| Subcommand | Purpose |
|---|---|
| `show` | Print the resolved config (all defaults filled in). Secrets are masked; add `--reveal` to print them. |
| `path` | Print the absolute path to the config file shipnode will load. |

Each takes `--config <path>` to target a non-default file.

To check the file, use [`shipnode validate`](/docs/commands/validate/).
