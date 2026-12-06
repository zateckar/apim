#!/usr/bin/env bash
set -euo pipefail
here=$(cd -- "$(dirname -- "$0")" && pwd)
state=${APIM_LAB_STATE:-/opt/apim-validation/state}
artifacts="$state/runtime-compare"
prefix=${APIM_LAB_PREFIX:-apim-estate-hour}
gateway_cpu=${APIM_COMPARE_SERVER_CPU:-8}
driver_cpus=${APIM_COMPARE_DRIVER_CPUS:-0,2,4,6}
origin_cpus=${APIM_COMPARE_ORIGIN_CPUS:-12,13}
seconds=${APIM_COMPARE_SECONDS:-6}
bun="$state/bun"
manifest="$state/$prefix-manifest.json"
wsl=/mnt/c/Windows/System32/wsl.exe
gateway=APIM-Gateway-A
candidate="$prefix-gateway-a-optimized"
old="$prefix-gateway-a"
candidate_started=0
old_stopped=0
timing=0
proc=
dotnet_container="$prefix-dotnet-proxy"
dotnet_started=0
results=${1:?output path required}
stage=${2:-all}
origin=http://127.0.0.2:19083
proxy=http://127.0.0.1:19085
gateway_url=http://127.0.0.1:19181
online_cpus=$(cat /sys/devices/system/cpu/online)

remote() { "$wsl" -d "$gateway" -u root --cd / -- "$@"; }
stop_proxy() {
  if [[ -n $proc ]]; then
    kill "$proc" 2>/dev/null || true
    wait "$proc" 2>/dev/null || true
    proc=
  fi
  if (( dotnet_started )); then
    docker stop "$dotnet_container" >/dev/null
    dotnet_started=0
  fi
}
cleanup() {
  stop_proxy
  if (( candidate_started )); then remote docker stop "$candidate" >/dev/null || true; fi
  if (( old_stopped )); then remote docker start "$old" >/dev/null || true; fi
  if [[ $stage == all || $stage == gateway ]]; then remote docker update --cpuset-cpus "$online_cpus" "$old" >/dev/null 2>&1 || true; fi
  if [[ $stage != preflight ]]; then docker update --cpuset-cpus "$online_cpus" "$prefix-origin" >/dev/null 2>&1 || true; fi
  if (( timing )); then "$bun" "$here/gateway-timing.ts" off || true; fi
}
trap cleanup EXIT
ready() {
  for _ in {1..120}; do
    if curl --silent --fail --max-time 1 "$1" >/dev/null; then return; fi
    sleep .25
  done
  echo "Readiness timeout: $1" >&2
  return 1
}
run() {
  taskset -c "$driver_cpus" "$bun" "$here/measure.ts" "$1" "$2" "$3" "$results" "$manifest" "$seconds"
}
proxy_run() {
  local runtime=$1
  shift
  taskset -c "$gateway_cpu" "$@" &
  proc=$!
  ready "$proxy/fast/read"
  run transport "$runtime" "$proxy"
  stop_proxy
}

if [[ $stage != preflight ]]; then
  docker update --cpuset-cpus "$origin_cpus" "$prefix-origin" >/dev/null
fi
if [[ $stage == all || $stage == transport || $stage == preflight ]]; then
  run transport direct "$origin"
  proxy_run bun "$bun" "$here/bun-proxy.ts"
  proxy_run go env GOMAXPROCS=1 "$artifacts/go-proxy"
  docker run --rm -d --name "$dotnet_container" --network host --cpuset-cpus "$gateway_cpu" -e DOTNET_PROCESSOR_COUNT=1 \
    -v "$artifacts/dotnet:/proxy:ro" mcr.microsoft.com/dotnet/sdk:10.0 dotnet /proxy/Proxy.dll >/dev/null
  dotnet_started=1
  ready "$proxy/fast/read"
  run transport dotnet "$proxy"
  stop_proxy
  proxy_run rust "$artifacts/rust-proxy"
fi
if [[ $stage == all || $stage == gateway ]]; then
  timing=1
  "$bun" "$here/gateway-timing.ts" on
  remote docker update --cpuset-cpus "$gateway_cpu" "$old" >/dev/null
  run gateway direct "$origin"
  run saturation direct "$origin"
  run gateway baseline "$gateway_url"
  run saturation baseline "$gateway_url"
  remote docker stop "$old" >/dev/null
  old_stopped=1
  remote docker run --rm -d --name "$candidate" --network host --cpuset-cpus "$gateway_cpu" --log-opt max-size=32m \
    -e DP_NAME=gateway-a -e DP_PORT=19181 -e GATEWAY_CP_URL=http://127.0.0.1:19081 \
    -e GATEWAY_TOKEN_FILE=/lab-token -e POLL_INTERVAL_SEC=1 -e TRUSTED_PROXY_CIDRS=127.0.0.1/32 \
    -v "$state/gateway-a.token:/lab-token:ro" -v "$old-cache:/var/lib/apim" apim-lab-gateway:estate-optimized >/dev/null
  candidate_started=1
  ready "$gateway_url/readyz"
  "$bun" "$here/gateway-timing.ts" on
  run gateway optimized "$gateway_url"
  run saturation optimized "$gateway_url"
fi
