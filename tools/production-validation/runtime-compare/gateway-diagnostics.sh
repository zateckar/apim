#!/usr/bin/env bash
set -euo pipefail
here=$(cd -- "$(dirname -- "$0")" && pwd)
state=${APIM_LAB_STATE:-/opt/apim-validation/state}
prefix=${APIM_LAB_PREFIX:-apim-estate-hour}
gateway_cpu=${APIM_COMPARE_SERVER_CPU:-8}
driver_cpus=${APIM_COMPARE_DRIVER_CPUS:-0,2,4,6}
origin_cpus=${APIM_COMPARE_ORIGIN_CPUS:-12,13}
bun="$state/bun"
gateway="$prefix-gateway-a"
origin="$prefix-origin"
manifest="$state/$prefix-manifest.json"
results=${1:?output path required}
online_cpus=$(cat /sys/devices/system/cpu/online)

remote() {
  /mnt/c/Windows/System32/wsl.exe -d APIM-Gateway-A -u root --cd / -- "$@"
}
access_log() {
  "$bun" "$here/gateway-timing.ts" "$1" accessLog
}
cleanup() {
  access_log on || true
  remote docker update --cpuset-cpus "$online_cpus" "$gateway" >/dev/null || true
  docker update --cpuset-cpus "$online_cpus" "$origin" >/dev/null || true
}
run() {
  taskset -c "$driver_cpus" "$bun" "$here/measure.ts" fast "$1" http://127.0.0.1:19181 "$results" "$manifest" 20
}
trap cleanup EXIT

docker update --cpuset-cpus "$origin_cpus" "$origin" >/dev/null
remote docker update --cpuset-cpus "$gateway_cpu" "$gateway" >/dev/null
access_log on
run single-cpu-access-on
access_log off
run single-cpu-access-off
access_log on
run single-cpu-access-restored
remote docker update --cpuset-cpus "$online_cpus" "$gateway" >/dev/null
run unrestricted-access-on
