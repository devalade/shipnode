# ShipNode benchmarks

Everything behind the numbers on https://shipnode.dev/docs/benchmarks/: the app, the configs, the scripts and the raw output. The servers are created, measured and deleted with ShipNode itself.

| Folder | What is in it |
|---|---|
| `app/` | A small Node.js app with three routes, and the two ShipNode configs |
| `scripts/` | The load, timeline, autoscale-loop and pgbench scripts |
| `results/` | Raw output of the runs the published numbers come from |

## The app

`app/src/index.js`, plain `node:http`:

| Route | Work |
|---|---|
| `/` | A small JSON answer |
| `/work` | 2,000 rounds of SHA-256 over 4 KB, about 8 ms of one cloud vCPU |
| `/db` | One indexed read from a 100,000 row PostgreSQL table |

## What you need

- A Hetzner Cloud token (`HCLOUD_TOKEN`) and an SSH key uploaded to that project. The runs cost a few euros.
- Room for 4 servers and 4 IPv4 addresses in the project.
- A domain you can point at a server, for HTTPS.
- A load generator: any server in the same location with [oha](https://github.com/hatoo/oha), `jq` and `scripts/load.sh`. We used a CPX32.

All commands run inside `bench/app`.

## 1. One server

Create a CPX22 with Ubuntu 24.04, point a domain at it, then:

```bash
export BENCH_HOST=<address> BENCH_DOMAIN=<domain>
BENCH_USER=root npx shipnode setup --config single.config.ts
npx shipnode deploy --config single.config.ts
```

On the load generator:

```bash
./load.sh https://<domain>/    -n 100000 -c 200
./load.sh https://<domain>/db  -n 100000 -c 100
./load.sh https://<domain>/work -n 20000 -c 32
```

PostgreSQL, on the server (three 60 second runs per workload; read the median):

```bash
bash pgbench.sh "tuned"
```

Deploy again with `BENCH_PG_TUNE=off` and run it once more to compare with PostgreSQL's defaults.

## 2. A fleet that follows the load

```bash
export HCLOUD_TOKEN=... BENCH_DOMAIN=<domain> BENCH_SSH_KEY=<key name at Hetzner> BENCH_MAX=3
npx shipnode scale --config fleet.config.ts --no-deploy   # creates 2 servers
# point the domain at the first server in .shipnode/servers.json
npx shipnode scale --config fleet.config.ts               # sets them up and deploys
```

Then start both of these at the same time:

```bash
# on the load generator: 400 requests per second for 24 minutes
./timeline.sh https://<domain>/work 400 24 timeline.jsonl

# on your machine: one autoscale pass per minute, as a scheduler would run it
../scripts/autoscale-loop.sh 42 autoscale.log
```

## Clean up

```bash
BENCH_REPLICAS=0 npx shipnode scale --config fleet.config.ts --yes   # or delete the servers in the Hetzner console
```

Delete the single server, the load generator and the DNS records by hand.

## How to read the numbers

- One load generator, one location, the public network between servers of the same data centre. No CDN.
- Requests are HTTPS with keep-alive. `-c` is the number of connections.
- Each number is one run unless it says median. Shared vCPUs vary from hour to hour; expect 10% either way.
- The servers are small on purpose. A larger server does more.
