---
title: shipnode schema
description: Print the configuration JSON Schema and composition resource catalog.
---

```bash
npx shipnode schema
npx shipnode schema --json
```

Prints the composition factories (`server`, `fleet`, `backend`, `frontend`,
`worker`, `postgres`, `redis`, `accessory`) and their methods. Without `--json` it
prints a short human-readable list.

| Option | Purpose |
|---|---|
| `--json` | Print the version, resource catalog and JSON Schema as JSON. |

The JSON has `version` (the shipnode package version), `resources` (each entry
has `factory`, `kind`, `summary` and `methods` with `name`, `signature` and
`summary`) and `config` (the JSON Schema of the configuration schema from
`zod-to-json-schema`). It never reads a config file or connects to a server.
