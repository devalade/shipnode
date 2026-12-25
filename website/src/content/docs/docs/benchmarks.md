---
title: Benchmarks
description: What one small server, a balanced fleet and autoscale did under load on real Hetzner servers, with the scripts to run it again.
---

Measured on 23 December 2026 on real Hetzner Cloud servers that ShipNode set up, deployed to and deleted. The app, the configs, the scripts and the raw output are in [`bench/`](https://github.com/devalade/shipnode/tree/v3/bench).

## The setup

| | |
|---|---|
| App servers | Hetzner CPX22: 2 shared vCPU, 4 GB, Ubuntu 24.04, Nuremberg |
| App | Plain `node:http` on Node.js 24, `.instances('max')`, one process per core |
| In front | Caddy with HTTPS, set up by ShipNode |
| Load | [oha](https://github.com/hatoo/oha) on a CPX32 in the same location, HTTPS with keep-alive |

The app has three routes:

| Route | Work |
|---|---|
| `/` | A small JSON answer |
| `/db` | One indexed read from a 100,000 row PostgreSQL table |
| `/work` | About 8 ms of CPU (2,000 rounds of SHA-256) |

## One server

App, PostgreSQL and Caddy on the same 2 vCPU server.

| Requests | Route | Time | Per second | p50 | p99 | Errors |
|---|---|---|---|---|---|---|
| 1,000 | `/` | 0.23 s | 4,288 | 5 ms | 134 ms | 0 |
| 10,000 | `/` | 1.5 s | 6,519 | 13 ms | 116 ms | 0 |
| 100,000 | `/` | 16 s | 6,210 | 30 ms | 68 ms | 0 |
| 1,000,000 | `/` | 151 s | 6,620 | 29 ms | 64 ms | 0 |
| 100,000 | `/db` | 24 s | 4,169 | 23 ms | 56 ms | 0 |
| 20,000 | `/work` | 81 s | 246 | 111 ms | 267 ms | 0 |

The short runs have a high p99 because they include the TLS handshake of each new connection. `/work` is limited by the CPU: 8 ms on two cores is about 250 requests per second, whatever sits in front.

## A fleet behind the balancer

`shipnode scale` on an empty fleet created two servers, set them up, turned on their firewall, deployed the app and put both behind a Caddy balancer with HTTPS.

| | |
|---|---|
| From nothing to two servers answering over HTTPS | 3 min 53 s |
| 20,000 requests to `/work`, two servers | 474 per second (one server: 246) |
| 100,000 requests to `/`, two servers | 5,172 per second, 0 errors |

A second server almost doubles what a CPU-bound route can do. It does not help a route that costs nearly nothing: `/` is slower through the fleet than on one server, because every request now takes one more hop through the balancer. Add servers for work, not for hops.

## Autoscale under a steady load

```ts
backend('api').on(web).instances(2).autoscale({ min: 2, max: 3, load: 60 })
```

A steady 400 requests per second to `/work` for 24 minutes, starting on two servers. One `shipnode autoscale` pass ran every minute, as a scheduler would run it.

| Time after the load began | What happened |
|---|---|
| 0:00 | Two servers. p99 between 64 and 136 ms |
| 1:00 | The pass measures 88% load against a 60% target and creates a third server |
| 4:03 | The third server is set up, deployed and in the balancer |
| 4:03 to 24:00 | Three servers. p99 between 26 and 41 ms |
| 24:00 | The load stops |
| 29:04 | The pass measures 37% load and deletes the third server |

In those 24 minutes 575,919 requests were answered, all with status 200. Three more were lost on a connection that the balancer closed while it reloaded to add the third server. That was before servers could join and leave without a reload. In a later run, a server was added and removed under 100 POST requests per second: 53,999 and 19,999 requests answered, none lost.

Before this release, `autoscale` read only the 5-minute load. The same run then decided after 4 minutes, and the third server took traffic after 6 min 27 s.

The limit of 3 servers came from our Hetzner account, not from ShipNode.

## Deploying under load

`shipnode deploy` of a new release while requests keep coming.

| Setup | Load during the deploy | Answered | Lost |
|---|---|---|---|
| One server, app and PostgreSQL | 500 POST per second to `/db` for 60 s | 30,000 | 0 |
| The same, during `shipnode rollback` | 500 POST per second for 45 s | 22,500 | 0 |
| Two servers behind the balancer | 200 POST per second to `/work` for 110 s | 21,999 | 0 |
| One server, deploy that changes the instance count (1, 2, 4, 1) | 500 POST per second for 75 s each | 149,999 | 0 |

A deploy moves traffic to the new release without reloading Caddy, so no connection is closed and no request is dropped. The load ran over HTTP/1.1 keep-alive. The deploys were run several times with the same result, the rollback once. The few requests still in flight when a test ended are not counted. Before this change every deploy lost 2 requests in the same test. The database was not restarted by the deploy.

A change of instance count does not reload Caddy either: the site holds a block for every count up to 8 and picks one by a marker file. A change of domain or Caddy snippets does reload Caddy. ShipNode then drains connections first and holds new ones back for about half a second with a firewall rule; they connect about one second later instead of failing. In 18 such reloads under the same load no request was lost, and the slowest took 1.2 seconds. A plain reload lost about 3 requests each time. The first deploy after upgrading ShipNode reloads the old way once and lost 5 and 2 requests in two runs.

## PostgreSQL

`postgres()` on the same 2 vCPU, 4 GB server as the app. pgbench at scale 100 (10 million rows, 1.5 GB), 16 clients, median of three 60 second runs.

| Workload | ShipNode's settings | PostgreSQL defaults |
|---|---|---|
| Read and write (TPC-B) | 4,631 transactions per second | 4,539 |
| Read only | 39,523 | 39,124 |

At this size the settings make no difference you can measure: all the data fits in memory either way.

On a larger server they do. A Hetzner CCX33 (8 dedicated vCPU, 32 GB, local NVMe) with nothing but PostgreSQL 17, pgbench with 150 million rows (22 GB), 64 clients, mean of two or three 5 minute runs:

| Settings | Read and write (TPC-B) | Read only |
|---|---|---|
| ShipNode's settings | 13,225 transactions per second | 79,146 |
| PostgreSQL defaults | 11,477 | 73,576 |

That is 15% more writes and 8% more reads. The settings are sized to the server ([how](/docs/composition/#database-settings-and-restarts)), and they include query tracking, which costs about 4% of that. `fsync` and `synchronous_commit` stay on. We have not compared with any managed database service.

### PostgreSQL 18 and 19

The same comparison on the two newest versions, with the tools PlanetScale uses for its published benchmarks: sysbench `oltp_read_only` (50 connections) and Percona's TPCC-like test (32 connections). A Hetzner CCX23 (4 dedicated vCPU, 16 GB, local NVMe) runs PostgreSQL alone, with 49 GB and 31 GB of data, both larger than memory. A second server sends the load. Mean of two 5 minute runs, in queries per second:

| Version | Workload | ShipNode's settings | PostgreSQL defaults |
|---|---|---|---|
| 18.7 | Read only | 40,961 | 41,720 |
| 18.7 | TPCC-like (reads and writes) | 23,229 | 21,910 |
| 19.0 | Read only | 45,960 | 49,516 |
| 19.0 | TPCC-like (reads and writes) | 26,099 | 23,937 |

The settings give 6% to 9% more on the mixed workload and cost 2% to 7% on pure reads. Part of that cost is query tracking, measured at about 4% above. A `SELECT 1` from the other server took 0.2 to 0.3 ms.

Each version ran on its own server, so do not read the gap between 18 and 19 as exact. These numbers are not comparable with PlanetScale's: their test uses 32 GB of memory and six to ten times more data.

### Connection pooling

On a server deployed with ShipNode, 300 clients through [`DATABASE_POOL_URL`](/docs/composition/#connection-pooling) ran 101,022 transactions in 10 seconds with none failed, over 20 database connections. The same 300 clients on `DATABASE_URL` were refused: PostgreSQL allows 100 connections.

## How long things take

| Step | Time |
|---|---|
| `shipnode setup` on a fresh server | 58 s |
| `shipnode deploy`, one server, blue-green | 41 s |
| `shipnode deploy`, rolling over two servers | 78 s |
| `shipnode scale`, empty fleet to two balanced servers | 3 min 53 s |
| `autoscale` adds a server: create, set up, deploy, join | about 3 min |

## Read these numbers with care

- One load generator, one data centre, small shared-CPU servers. Shared vCPUs vary from hour to hour; expect 10% either way.
- Each number is one run, unless it says median.
- The app is tiny. Your app does more work per request, so it will do fewer requests per second. The shape should hold: what one server can do, what a second one adds, and how fast a fleet follows the load.

To run them yourself, follow [`bench/README.md`](https://github.com/devalade/shipnode/tree/v3/bench).
