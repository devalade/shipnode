#!/usr/bin/env bash
# A steady load for many minutes, reported minute by minute (one JSON line each).
#   timeline.sh <url> <requests per second> <minutes> <output file>
# Run it on the load generator, next to load.sh.
set -euo pipefail
url=$1; rate=$2; minutes=$3; out=$4
: > "$out"
for minute in $(seq 1 "$minutes"); do
  at=$(date -u +%H:%M:%S)
  "$(dirname "$0")/load.sh" "$url" -z 60s -q "$rate" -c 256 \
    | jq -c --arg at "$at" --argjson minute "$minute" '{minute: $minute, at: $at} + .' >> "$out"
done
