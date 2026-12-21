# `shipnode prune`: remove what the config no longer places on a server

## Context

Deploy only ever adds. When an app is renamed or removed, when `.replicas()` picks different servers (ADR 0019), or when an accessory is dropped, the old copy keeps running on the server: its processes, its Caddy site, its folder, its container. Nothing cleaned that up.

Deleting is the one thing ShipNode does that cannot be undone, and one server folder can be shared by several projects (the examples in this repo all deploy to `/var/www/examples`). A prune that trusted the folder layout alone would delete another project's apps.

## Decision

### Ownership markers

Deploy marks what it creates with the project name (the `package.json` name, as in ADR 0017):

- each app folder gets `<remotePath>/<app>/.shipnode/project`,
- each accessory container gets the label `shipnode.project`,
- each balancer site starts with the line `# shipnode project: <name>`.

Markers are written on every deploy, so existing apps gain one the next time they are deployed.

### What prune looks at, per server

- **Apps**: a folder under `remotePath` that has a `releases` folder and is not an app the config places on this server.
- **Balancer sites**: a `/etc/caddy/conf.d/<app>-balancer.caddy` when the config has no balancer for that app on this server.
- **Accessories**: a container named `shipnode-<name>` when the config has no accessory of that name on this server. The OpenOrange engine container is never touched.

### Who owns it decides what happens

- Marked with **this project**: listed and removed.
- Marked with **another project**: never listed, never removed.
- **Unmarked** (deployed by an older ShipNode): listed separately and left alone, unless `--unmarked` is passed.

### What removing means

- **App**: delete the PM2 processes whose working directory is inside the app folder, remove its Caddy site, delete the folder (releases, shared files and its `.env` included). An app that a systemd unit still points at (the wattpm runtime) is skipped and reported.
- **Balancer site**: remove the file.
- **Accessory**: remove the container. Its data folders, volumes and generated password stay on the server, and prune says where.
- Caddy is validated and reloaded once per server when a site was removed.

### How it runs

- `shipnode prune` prints the list. In a terminal it then asks before removing. Without a terminal it removes nothing unless `--yes` is passed.
- `--dry-run` only prints. `--on <server>` limits it to one server. `--json` prints the list as JSON and removes nothing.
- It needs no secrets, like the other read-mostly commands.

## Consequences

The config is the only source of truth: running prune with a config that leaves an app out (another `--config`, an environment variable that changes the resource list) lists that app for removal. The printed list and the confirmation are the protection against that.

## Not in this decision

Removing accessory data, wattpm units, the OpenOrange engine, old servers that left the config entirely (they are not in the config, so prune cannot reach them), and pruning automatically during deploy.

## Verified

The built CLI was run over real SSH against a throwaway server (a local container; PM2, Docker and Caddy were stand-ins that record their calls) holding a mix of items. It removed this project's orphaned app (folder, both PM2 processes, Caddy site), balancer site and accessory container. It left alone the app still in the config, another project's app, balancer site and container, the unmarked app and container, the wattpm app, a folder without `releases`, and a sibling folder outside `remotePath`. Without `--yes` and without a terminal it removed nothing. A second run found nothing. It has not been run against a production server.
