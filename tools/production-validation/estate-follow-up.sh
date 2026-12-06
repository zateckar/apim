#!/usr/bin/env bash
set -euo pipefail
workspace=${1:?Windows workspace mount required}
stage=${2:-all}
duration=${3:-3600}
if [[ $stage != all && $stage != after-roll ]]; then exit 2; fi
state=${APIM_LAB_STATE:-/opt/apim-validation/state}
source_dir=${APIM_LAB_SOURCE:-/opt/apim-validation/source}
here=$source_dir/tools/production-validation
prefix=apim-estate-hour
optimized=apim-estate-optimized
reports="$workspace/reports"
manifest="$state/$prefix-manifest.json"
bun="$state/bun"
base="$state/$prefix"
export APIM_LAB_PREFIX=$prefix
cp -a -- "$workspace/tools/production-validation/." "$here/"
if [[ $stage == all ]]; then
  until [[ -s $base.summary.json ]]; do sleep 8; done
  "$bun" -e 'const p=await Bun.file(process.argv[1]).json(); if (p.seconds<3600 || p.covered!==1000 || p.errors!==0) throw new Error("soak acceptance failed")' "$base.summary.json"
  "$bun" "$here/estate-evidence.ts" "$state" "$reports" "$prefix" gateway-estate
  for evidence in "$base-live.json" "$base-control-build.json" "$state/estate-kernels.json"; do
    if [[ -s $evidence ]]; then cp -- "$evidence" "$reports/"; fi
  done
  printf '%s\n' '[follow-up] running runtime and validation comparisons'
  bash "$here/runtime-compare/compare.sh" "$reports/gateway-estate-comparison.ndjson"

  docker restart "$prefix-origin" >/dev/null
  for _ in {1..120}; do
    if curl --silent --fail --max-time 1 http://127.0.0.2:19083/small >/dev/null; then break; fi
    sleep .25
  done
  curl --silent --show-error --fail --max-time 2 http://127.0.0.2:19083/small >/dev/null
  bash "$here/estate-rolling.sh" | tee "$reports/gateway-estate-optimized-images.txt"
  "$bun" "$here/estate-operations.ts" "$manifest" "$reports/gateway-estate-operations.json"
  bash "$here/estate-mtls.sh" /it/solution/estate-0010-mtls | tee "$reports/gateway-estate-mtls.json"
fi

"$bun" "$here/estate-faults.ts" "$manifest" "$reports/gateway-estate-faults.json" "$here/lab.sh"
if [[ -f $reports/estate-reference-jira.json && -f $reports/estate-reference-confluence.json ]]; then
  "$bun" "$here/estate-reference.ts" "$reports" "$reports/gateway-estate-reference-live.json" ||
    printf '%s\n' '[follow-up] reference contract check failed' >&2
fi
bash "$here/runtime-compare/gateway-diagnostics.sh" "$reports/gateway-estate-diagnostics.ndjson" ||
  printf '%s\n' '[follow-up] access log and CPU diagnostics failed' >&2

printf '%s\n' '[follow-up] running mixed load on the optimized gateways'
APIM_LAB_MANIFEST_PREFIX=$prefix bash "$here/estate-lab.sh" run "$optimized" "$duration" 96 &
soak_pid=$!
sleep 25
status=0
"$bun" "$here/estate-live.ts" "$manifest" "$reports/gateway-estate-optimized-live.json" nested || status=1
"$bun" "$here/estate-streaming.ts" "$reports/gateway-estate-streaming.json" || status=1
wait "$soak_pid" || status=1
"$bun" "$here/estate-evidence.ts" "$state" "$reports" "$optimized" gateway-estate-optimized "$manifest"
exit "$status"
