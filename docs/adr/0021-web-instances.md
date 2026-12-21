# Several instances of a web backend on one server

## Context

A Node.js process runs JavaScript on one CPU core. `.instances(n)` exists so a backend can use more of a server, but under PM2 it never worked for the web process: PM2 starts `n` copies in fork mode with the same `PORT`, the first one binds it and the others crash in a restart loop. Measured on PM2 7.1.4: two instances on port 5000, one online, one errored after 15 restarts. Workers were fine, since they bind nothing.

PM2's cluster mode would share the port, but it only works when PM2 runs a Node script directly. ShipNode starts apps through the package manager and, with an env file, through a wrapper, so cluster mode is not available.

The owner wants ShipNode to get closer to an orchestrator: several copies of an app on one machine first, then adding machines.

## Decision

Each instance of the web process gets its own port, and the server's Caddy balances across them.

- **Ports.** With `.instances(n)` and web port `p`, the instances listen on `p`, `p+1`, … `p+n-1`. PM2 does the numbering (`increment_var: 'PORT'`), so all instances keep one PM2 name and `restart`, `stop`, `logs` and `status` work unchanged. Measured: this works in fork mode, directly and through a `bash -c` wrapper.
- **Env file wrapper.** The wrapper used to force the configured `PORT` over the process environment. It now keeps the `PORT` PM2 assigned, including over a `PORT` in the env file.
- **Blue-green.** The idle colour takes the same number of ports from the alternate port up: `altPort` … `altPort+n-1`. The two ranges must not overlap.
- **Reserved ports.** Composition reserves the whole range on each server the app runs on, for explicit and for automatic ports, and reports a clash with another app's range.
- **Caddy.** The site proxies to every instance port with `lb_policy least_conn`, retries another instance when one refuses a connection, and skips a failed instance for 10 seconds. With one instance the site is byte-for-byte what it was.
- **Deploy health check.** Every instance port must answer, and PM2 must report `n` processes online.
- **Fewer instances than before.** A deploy that lowers `n` must not leave the extra processes running.
- **Not changed.** The `watt` runtime keeps its meaning (`instances` is the worker-thread count on one port). OpenOrange and non-web processes are unchanged.

## Consequences

`n` instances use `n` consecutive ports, twice that during a blue-green switch. An app that ignores `PORT` and binds a fixed port cannot run more than one instance.

## Verified

The PM2 config and Caddy site ShipNode generates for `backend('api').port(3000).instances(3)` were run on PM2 and Caddy 2 in a container, through the env-file wrapper with a conflicting `PORT=9999` in the env file: three processes online on 3000, 3001 and 3002, requests spread over all three, and 12 of 12 requests answered after one process was stopped. Both deploy paths delete the old PM2 processes before starting, so lowering `n` leaves no extra process. Not yet run through a full `shipnode deploy` on a server.

## Next, decided with the owner

- The servers are on **Hetzner**. The next step is `shipnode scale`, which creates and removes servers through the Hetzner API, sets them up, deploys and updates the balancer. That reverses the "no provider APIs" stance of ADR 0007 and gets its own ADR.
- **Autoscaling** will be built after that, on top of `scale`.
