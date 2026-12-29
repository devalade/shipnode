---
title: shipnode dashboard
description: Deploy, roll back, restart and read logs by clicking, in your terminal.
---

A console for your apps, in the terminal. Click a button, or reach it with the arrow keys and press `Enter`.

```bash
npx shipnode dashboard
npx shipnode dashboard --app api     # open one app
```

It runs on your computer and connects with the SSH keys and config you already use. Nothing is installed on your servers.

## What you can do

**Projects** has a card per app: its state, the commit that is live, and how many new commits are in your folder. Open one for its page.

- **Overview**: the live release, each server, response time, CPU, memory and processes.
- **Deployments**: every recorded deploy with its commit. Select one to roll back to it, or to read why you cannot.
- **Logs**: every server in one stream. Filter by level, server or process, search, pause, copy.
- **Environment**: which variables differ between your env file and the server. Values are never shown.

**Databases** lists your databases and other containers, with buttons for logs, slow queries, replication state and restart, and for backups when the config has them.

**Activity** keeps the output of every command you ran since you opened it.

## Every button is a command

A button that changes something asks first and names the command it will run, such as `shipnode deploy --app api`. It then runs exactly that and shows its output. One change runs at a time.

If you quit while a command runs, it is not interrupted: its output continues in your terminal.

A deploy uploads your folder as it is, so the question also counts your uncommitted files.

## Rolling back

An app with zero-downtime releases can go back to the release before the live one. Other apps can go back to any successful release still on the server (`keepReleases`, default 5). A rollback does not change the database.

## Uploading environment variables

The upload replaces the file on the server. Variables that exist only there are removed, so the question names them first.

## Keys

| Key | Action |
|---|---|
| Arrows, `Tab` | Move between buttons |
| `Enter` | Press the highlighted one |
| `Esc` | Back |
| `1` `2` `3` `4` | Projects, Databases, Logs, Activity |
| `d` | Deploy the open app |
| `/` | Search the logs |
| `r` | Refresh now |
| `?` | Help |
| `q` | Quit |

To select text, hold Shift (Option in iTerm2 and Terminal.app) and drag.

## Options

| Flag | Purpose |
|---|---|
| `--app <name>` | Open this app first. |
| `--interval <seconds>` | How often servers are checked. Default `3`. |
| `--config <path>` | Use a non-default config file. |

To only watch, use [`shipnode monitor`](/docs/commands/monitor/).
