#!/usr/bin/env bash
set -euo pipefail

ref="${1:-v3}"

if ! git fetch origin "$ref"; then
  echo "Error: could not fetch origin/$ref" >&2
  exit 1
fi

local_sha="$(git rev-parse --verify "$ref" 2>/dev/null || true)"
remote_sha="$(git rev-parse --verify "origin/$ref")"

if [ -z "$local_sha" ]; then
  echo "Error: ref '$ref' does not exist locally (origin/$ref is $remote_sha)." >&2
  exit 1
fi

if [ "$local_sha" != "$remote_sha" ]; then
  echo "Error: local $ref ($local_sha) differs from origin/$ref ($remote_sha). Push or pull first." >&2
  exit 1
fi

previous_id="$(gh run list --workflow=website.yml --branch "$ref" --limit 1 --json databaseId -q '.[0].databaseId')"
gh workflow run website.yml --ref "$ref"

deadline=$((SECONDS + 60))
run_id=""
while [ "$SECONDS" -lt "$deadline" ]; do
  current_id="$(gh run list --workflow=website.yml --branch "$ref" --limit 1 --json databaseId -q '.[0].databaseId')"
  if [ -n "$current_id" ] && [ "$current_id" != "$previous_id" ]; then
    run_id="$current_id"
    break
  fi
  sleep 2
done

if [ -z "$run_id" ]; then
  echo "Error: timed out waiting for the website workflow run to start." >&2
  exit 1
fi

gh run watch "$run_id" --exit-status
echo "Live: https://shipnode.dev/"
