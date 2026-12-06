#!/usr/bin/env bash
set -euo pipefail
state=${APIM_LAB_STATE:-/opt/apim-validation/state}
prefix="$state/${1:-apim-estate-hour}"
for path in "$prefix".worker-*.json.progress; do
  if [ -f "$path" ]; then tail -n 1 -- "$path"; fi
done
if [ -f "$prefix.summary.json" ]; then ls -l -- "$prefix.summary.json"; fi
for container in "${1:-apim-estate-hour}-control" "${1:-apim-estate-hour}-origin"; do
  docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}' "$container"
done
