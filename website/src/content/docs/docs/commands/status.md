---
title: shipnode status
description: Inspect PM2 state, the active release, and recent deploys.
---

```bash
npx shipnode status
npx shipnode status --json
```

Prints:

- PM2 process list for the deployment (web + workers)
- The release currently pointed at by `current`
- Recent releases from `.shipnode/releases.json`
- Whether a deploy lock is held

## Options

| Flag | Purpose |
|---|---|
| `--json` | Print the snapshot as JSON for scripts and AI agents. |
| `--app <name>` | Target a specific app. |
| `--on <server>` | Target a specific server. |
| `--config <path>` | Use a non-default config file. |

The JSON has `servers`, `fleets`, `events` and `lastUpdate`. On error it has
`ok: false` and `issues`, each with `resource` (`status`), `message` and `hint`,
and the command exits with code 1.
