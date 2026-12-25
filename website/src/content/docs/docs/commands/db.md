---
title: shipnode db
description: Status and failover for a database with a replica.
---

For a database declared with a replica:

```ts
const db = postgres().on(db1).replica(db2);
```

## status

```bash
npx shipnode db status
```

Shows which node is the primary and how far the replica is behind.

## promote

```bash
npx shipnode db promote
npx shipnode db promote --force
```

Failover. Run it when the primary is lost:

1. The old primary is stopped and marked as shut out.
2. The replica becomes the primary.
3. Every app server is pointed at it. Apps reconnect by themselves.

If the old primary's server cannot be reached, ShipNode cannot shut it out and refuses. Use `--force` only when you know that server is down. Two databases accepting writes at once is worse than a longer outage.

## rejoin

```bash
npx shipnode db rejoin
```

Deletes the data of the node that is not the primary and copies the primary onto it, so you have a replica again. Run it after a failover, once the old server is back or replaced.

## What to expect

Measured at 200 writes per second: a failover made the app fail for 4 to 11 seconds and lost no acknowledged write. Replication is asynchronous, so the last moment of writes can be lost when the primary dies. Failover is not automatic.

Give your app a connection timeout and a query timeout. Without them, a request sent to a server that lost power waits for minutes.
