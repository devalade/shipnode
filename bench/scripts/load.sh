#!/usr/bin/env bash
# One load run with oha (https://github.com/hatoo/oha), printed as one JSON line.
#   load.sh <url> <oha arguments...>      e.g. load.sh https://app.example.com/ -n 100000 -c 200
set -euo pipefail
ulimit -n 65535
url=$1; shift
oha --no-tui --output-format json "$@" "$url" | jq -c '{
  requests: (.statusCodeDistribution | to_entries | map(.value) | add),
  status: .statusCodeDistribution,
  errors: .errorDistribution,
  seconds: (.summary.total * 100 | floor / 100),
  per_second: (.summary.requestsPerSec | floor),
  p50_ms: (.latencyPercentiles.p50 * 100000 | floor / 100),
  p95_ms: (.latencyPercentiles.p95 * 100000 | floor / 100),
  p99_ms: (.latencyPercentiles.p99 * 100000 | floor / 100),
  max_ms: (.summary.slowest * 1000 | floor)
}'
