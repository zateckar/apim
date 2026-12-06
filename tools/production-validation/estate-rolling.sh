#!/usr/bin/env bash
set -euo pipefail
here=$(cd -- "$(dirname -- "$0")" && pwd)
wsl=/mnt/c/Windows/System32/wsl.exe
export APIM_LAB_PREFIX=${APIM_LAB_PREFIX:-apim-estate-hour}
export APIM_LAB_GATEWAY_IMAGE=${APIM_LAB_GATEWAY_IMAGE:-apim-lab-gateway:estate-optimized}
export APIM_LAB_TRUSTED_PROXIES=127.0.0.1/32
for replica in a b; do
  if [[ $replica == a ]]; then host=APIM-Gateway-A; port=19181; else host=APIM-Gateway-B; port=19182; fi
  container="$APIM_LAB_PREFIX-gateway-$replica"
  remote() { "$wsl" -d "$host" -u root --cd / -- "$@"; }
  previous="$container-baseline"
  if ! remote docker inspect "$previous" >/dev/null 2>&1; then
    remote docker stop "$container" >/dev/null
    remote docker rename "$container" "$previous"
    if ! bash "$here/lab.sh" "gateway-$replica-start"; then
      remote docker rename "$previous" "$container"
      remote docker start "$container" >/dev/null
      exit 1
    fi
  fi
  for _ in {1..120}; do
    if curl --silent --fail --max-time 1 "http://127.0.0.1:$port/readyz" >/dev/null; then break; fi
    sleep .25
  done
  curl --silent --show-error --fail --max-time 2 "http://127.0.0.1:$port/readyz" >/dev/null
  remote docker inspect --format '{{.Name}} {{.Image}}' "$container"
done
