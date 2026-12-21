---
title: shipnode metrics
description: Open the PM2 monitoring dashboard.
---

Deprecated: use [`shipnode monitor`](/docs/commands/monitor/), which covers every server and both runtimes. `metrics` still works and will be removed in the next major version.

```bash
npx shipnode metrics
```

Streams the PM2 `monit` view — per-process CPU and memory.

## Options

| Flag | Purpose |
|---|---|
| `--config <path>` | Use a non-default config file. |
