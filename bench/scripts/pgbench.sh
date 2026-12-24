#!/usr/bin/env bash
# Runs pgbench inside the ShipNode database container and prints TPS.
#   pgbench.sh <label> [scale] [seconds] [clients]
# A 30 second warm-up, then three runs of each workload; read the median. The data set (scale 100, about
# 1.5 GB) is larger than PostgreSQL's default 128 MB of shared buffers.
set -euo pipefail
label=${1:?label}; scale=${2:-100}; secs=${3:-60}; clients=${4:-16}
pg() { sudo docker exec -u postgres shipnode-database "$@"; }

echo "== $label =="
pg psql -Atc "select name || '=' || current_setting(name) from pg_settings where name in ('shared_buffers','effective_cache_size','work_mem','maintenance_work_mem','random_page_cost','max_wal_size','max_parallel_workers_per_gather')" | tr '\n' ' '; echo

pg psql -qAtc "drop database if exists pgb" -c "create database pgb"
start=$(date +%s)
pg pgbench -i -q -s "$scale" pgb >/dev/null 2>&1
echo "load+index scale $scale: $(( $(date +%s) - start ))s, $(pg psql -d pgb -Atc "select count(*) from pgbench_accounts") rows, $(pg psql -d pgb -Atc "select pg_size_pretty(pg_database_size('pgb'))")"
# Warm the caches, so the first measured run is not slower than the others.
pg pgbench -S -c "$clients" -j 2 -T 30 pgb >/dev/null 2>&1

for kind in "read-write:" "read-only:-S"; do
  name=${kind%%:*}; flag=${kind#*:}
  for run in 1 2 3; do
    tps=$(pg pgbench $flag -c "$clients" -j 2 -T "$secs" pgb 2>/dev/null | awk '/^tps/ {print int($3)}')
    echo "$name run $run: $tps tps"
  done
done

# One analytic query: a full scan with an aggregate, where parallel workers and work_mem matter.
pg psql -d pgb -Atc "\timing on" -c "select count(*), sum(abalance), avg(bid) from pgbench_accounts where aid % 7 = 3" | tail -1
pg psql -qAtc "drop database pgb"
