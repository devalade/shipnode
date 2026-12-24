# 0036. Deploys switch traffic without reloading Caddy

Date: 2026-12-24

## Context

A blue-green deploy moved traffic by rewriting the app's Caddy site with the new colour's port and reloading Caddy. A reload closes every client's idle connection. A client that sends a request on such a connection at that instant gets a connection error, and the request is never handled. Our own benchmark lost 2 requests per deploy this way.

The maintainer's verdict: "Imagine a finetech where both user are moving money. That's not a reliable solution for us."

## Decision

The site of a blue-green backend names both colours, and picks one per request by whether a marker file exists:

```
api.example.com {
    @green file {
        root /etc/caddy/shipnode-live
        try_files /api.green
    }
    handle @green {
        reverse_proxy localhost:13000
    }
    handle {
        reverse_proxy localhost:3000
    }
}
```

- A deploy or rollback moves traffic by creating or removing `/etc/caddy/shipnode-live/<app>.green`. Caddy is not reloaded, so no connection is closed.
- The site file is the same on every deploy. It is rewritten, and Caddy reloaded, only when something else about it changes.
- When the file does change, the marker is first set to the colour serving now, so the reload itself moves no traffic.
- Fleet replicas use the same site. A deploy does not touch the balancer.

Found and fixed while testing this, all with several instances per app:

- Stopping the old colour deleted only one of its PM2 processes. One stale copy stayed up after every deploy.
- `rollback` then took that one copy for a running colour and switched to it without starting the rest.
- `rollback` on a single server wrote the site with one upstream when the app used `instances('max')`.

## Measured

Hetzner CPX22, 500 POST requests per second over HTTP/1.1 keep-alive for 60 s, one deploy in the middle.

| | Caddy reloads | Answered | Lost |
|---|---|---|---|
| Before, 2 deploys | 1 each | 29,998 each | 2 each |
| First deploy after upgrading (site rewritten once) | 1 | 29,998 | 2 |
| After, 5 deploys | 0 | 30,000 each | 0 |
| After, rollback (starts the previous colour again) | 0 | 22,500 of 22,500 | 0 |
| After, 2 deploys to a 2-server fleet (200 per second, 110 s) | 0 on both | all | 0 |

## Still open

A reload still loses a request or two when it happens under load. It happens on the first deploy after upgrading, when a server is added to or removed from a balancer (fixed in ADR 0037), and when the domain, the instance count or the Caddy snippets change. Three forced reloads of the balancer under 200 requests per second lost 2 requests and returned one 502 over HTTP/1.1, and failed requests over HTTP/2 as well.

The marker lives in `/etc/caddy/shipnode-live`. `prune` does not remove it; a stale one is overwritten by the app's next first deploy.
