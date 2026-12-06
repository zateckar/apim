#!/usr/bin/env bash
set -euo pipefail
here=$(cd -- "$(dirname -- "$0")" && pwd)
export APIM_LAB_ORIGIN_SCRIPT="$here/estate-origin.ts"
export APIM_LAB_HAPROXY_CONFIG="$here/estate-haproxy.cfg"
export APIM_LAB_INTEGRATIONS_FILE="$here/estate-integrations.json"
export APIM_LAB_TRUSTED_PROXIES=127.0.0.1/32
export APIM_LAB_PREFIX="${2:?use a fresh lab prefix}"
state=${APIM_LAB_STATE:-/opt/apim-validation/state}
case "$1" in
  seed)
    bash "$here/lab.sh" start
    "$state/bun" "$here/estate.ts" "$state/$APIM_LAB_PREFIX-manifest.json" "${3:-1000}" "$here/lab.sh" ;;
  run)
    manifest="$state/${APIM_LAB_MANIFEST_PREFIX:-$APIM_LAB_PREFIX}-manifest.json"
    if [ "${APIM_LAB_ACTIVATE_SUBSCRIPTION:-0}" = 1 ]; then
      "$state/bun" "$here/estate-subscribe.ts" "$manifest"
    fi
    "$state/bun" "$here/estate-soak.ts" "$manifest" "$state/$APIM_LAB_PREFIX" "${3:-3600}" "${4:-96}" ;;
  hour)
    bash "$0" seed "$APIM_LAB_PREFIX" 1000
    "$state/bun" "$here/estate-subscribe.ts" "$state/$APIM_LAB_PREFIX-manifest.json"
    bash "$0" run "$APIM_LAB_PREFIX" "${3:-3600}" "${4:-96}" ;;
  ingress-reload) bash "$here/lab.sh" ingress-reload ;;
  stop) bash "$here/lab.sh" stop ;;
  *) exit 2 ;;
esac
