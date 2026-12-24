#!/usr/bin/env bash
# Runs `shipnode autoscale` once a minute, as a scheduler would, and logs each pass.
#   autoscale-loop.sh <minutes> <log file>      (run inside bench/app, HCLOUD_TOKEN set)
set -uo pipefail
minutes=$1; log=$2
shipnode=${SHIPNODE:-npx shipnode}
: > "$log"
end=$(( $(date +%s) + minutes * 60 ))
while [ "$(date +%s)" -lt "$end" ]; do
  started=$(date +%s)
  echo "=== pass at $(date -u +%H:%M:%S)" >> "$log"
  $shipnode autoscale --config fleet.config.ts 2>&1 | grep -v 'remote:' >> "$log"
  echo "=== took $(( $(date +%s) - started ))s, servers: $(grep -c '"name"' .shipnode/servers.json)" >> "$log"
  rest=$(( 60 - ($(date +%s) - started) ))
  [ "$rest" -gt 0 ] && sleep "$rest"
done
