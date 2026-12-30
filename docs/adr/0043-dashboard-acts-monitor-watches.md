# 0043. `dashboard` acts, `monitor` watches

Date: 2026-12-29

## Context

`shipnode dashboard` was an alias of `shipnode monitor` (ADR 0042). The maintainer wants the dashboard to add more: "It will be a TUI that can be an interface like vercel of something that can make the user click and perform direct action."

A web page was considered and not chosen. The dashboard stays in the terminal.

## Decision

**Two commands.** `monitor` shows numbers and logs. `dashboard` is organised by app, like a hosting console: projects, deployments, logs, environment, databases, and an activity list. Everything on it takes a click, and the keyboard reaches the same buttons.

**A button runs a `shipnode` command.** The dashboard starts this same CLI as a child process and shows its output. The question before it names the command. There is one way to deploy, with one set of locks and health checks, and a command that calls `process.exit` ends only itself. The dashboard has no remote actions of its own.

**One change at a time.** Reading (logs, slow queries) can run beside it.

**Quitting does not interrupt a command.** Its output moves to the normal terminal and its exit code becomes the dashboard's.

**It offers only what will work.** A rollback goes to a named release (`rollback --to`, added for this). A zero-downtime app can only return to the release its servers kept, so the page reads the blue-green state and explains every release it does not offer.

**Values of environment variables are never drawn.** The page shows names and whether the server has the same value. An upload replaces the server's file, so the question names the variables it would remove.

**Few SSH channels.** OpenSSH allows ten per connection by default. Reading something for every app is one command per server, and the PM2 apps of a server share one log follower. A project with 39 apps showed why.

**It has its own look.** The first version drew boxes like `monitor`. The maintainer's verdict: "You make a simple draft. I want you to design a really beautiful UI that will make poeple want to use it." So:

- Areas are filled surfaces, not line boxes. `look.ts` holds the palette, dark and light, chosen from the terminal's background.
- Orange, from the brand, marks what is selected or acts. Blue is data. Green, yellow and red are only states.
- A sidebar keeps every app one click away; below 100 columns a row of tabs replaces it.
- Numbers and app names that matter are three rows tall.

**A map of what is connected.** The maintainer asked for a section "that show how thing are connected", with the replicas of databases and servers and the load balancer. It is drawn from the config (`balancer`, `on`, `dependsOn`) and coloured by the polls. Which database copy is the primary comes from PostgreSQL, with the probe `db status` uses, because a failover changes it without changing the config. Servers that run only a balancer are polled here, and only here.

## Consequences

- New actions start as CLI commands, then get a button.
- `restart`, `stop` and `env` now fail when PM2 fails. They used to print success, which a button would have repeated.
- Failover (`db promote`) and clearing a stuck lock stay typed commands.
- Code: `src/cli/dashboard/`. It shares drawing helpers, polling and log streaming with `src/cli/monitor/`.
