#!/usr/bin/env bash
# Compares PostgreSQL setting sets on one server, on the same data volume. Run as root on a server with Docker.
# Results: bench/results/postgres-32gb.txt (the V3 run there added pg_stat_statements and track_io_timing to V2).
set -uo pipefail
SCALE=${SCALE:-1500}; CLIENTS=${CLIENTS:-64}; RW=${RW:-300}; RO=${RO:-120}
run_pg() { # name, extra docker args..., -- server args
  docker rm -f pg >/dev/null 2>&1
  docker run -d --name pg --network host -e POSTGRES_PASSWORD=x -v pgdata:/var/lib/postgresql/data "$@" >/dev/null
  until docker exec pg pg_isready -U postgres >/dev/null 2>&1; do sleep 1; done; sleep 2
}
pgb() { docker exec -u postgres pg pgbench "$@"; }
DEFAULTS=(postgres:17)
V1=(--shm-size 4g postgres:17 -c shared_buffers=8GB -c effective_cache_size=24GB -c maintenance_work_mem=2GB -c work_mem=64MB -c random_page_cost=1.1 -c effective_io_concurrency=200 -c min_wal_size=512MB -c max_wal_size=2GB -c max_worker_processes=8 -c max_parallel_workers=8 -c max_parallel_workers_per_gather=4 -c max_parallel_maintenance_workers=4)
V2=("${V1[@]}" -c max_wal_size=16GB -c min_wal_size=2GB -c checkpoint_timeout=15min -c wal_compression=lz4 -c wal_buffers=64MB -c jit=off -c bgwriter_lru_maxpages=400 -c bgwriter_delay=50ms -c autovacuum_vacuum_scale_factor=0.05 -c autovacuum_analyze_scale_factor=0.02 -c autovacuum_vacuum_cost_limit=2000 -c autovacuum_max_workers=4)

if ! docker volume inspect pgdata >/dev/null 2>&1; then
  run_pg "${V2[@]}"
  docker exec -u postgres pg psql -qAtc "create database pgb"
  s=$(date +%s); pgb -i -q -s "$SCALE" pgb >/dev/null 2>&1
  echo "load scale $SCALE: $(( $(date +%s) - s ))s, $(docker exec -u postgres pg psql -d pgb -Atc "select pg_size_pretty(pg_database_size('pgb'))")"
fi
for round in 1 2; do
for name in DEFAULTS V1 V2; do
  declare -n args=$name
  run_pg "${args[@]}"
  pgb -S -c "$CLIENTS" -j 8 -T 60 pgb >/dev/null 2>&1
  rw=$(pgb -c "$CLIENTS" -j 8 -T "$RW" -P 30 pgb 2>&1)
  ro=$(pgb -S -c "$CLIENTS" -j 8 -T "$RO" pgb 2>&1)
  echo "round $round $name rw: $(echo "$rw" | awk '/^tps/ {print int($3)}') tps, latency avg $(echo "$rw" | awk '/latency average/ {print $4}') ms, worst 30s window $(echo "$rw" | awk '/^progress/ {print int($4)}' | sort -n | head -1) tps | ro: $(echo "$ro" | awk '/^tps/ {print int($3)}') tps"
done
done
echo DONE
