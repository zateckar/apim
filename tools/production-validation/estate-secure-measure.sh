#!/usr/bin/env bash
set -euo pipefail
mount=/mnt/d/DEV/apim
source_dir=$mount/tools/production-validation
state=/opt/apim-validation/state
out=$state/go-qualification
work=$out/secure
bun=$state/bun-1.4.5
command=$1
case "$command" in
  setup-routes)
    "$bun" "$source_dir/estate-secure-routes.ts" configure "$state/apim-estate-hour-manifest.json" \
      "$out/soap.json" "$work/go-probe.json" "$work/routes.json"
    ;;
  restore-routes)
    "$bun" "$source_dir/estate-secure-routes.ts" restore "$state/apim-estate-hour-manifest.json" \
      "$out/soap.json" "$work/go-probe.json" "$work/routes.json"
    ;;
  probe)
    runtime=$2
    "$bun" "$source_dir/estate-backend-tls.ts" "$command" "$state/apim-estate-hour-manifest.json" \
      "$work/pki" "$work/$runtime-probe.json" | tee "$mount/reports/gateway-secure-$runtime-$command.json"
    ;;
  reset-probe)
    "$bun" "$source_dir/estate-backend-tls.ts" "$command" "$state/apim-estate-hour-manifest.json" \
      "$work/pki" "$work/$2-probe.json"
    ;;
  mixed|smoke|failover)
    label=$2
    duration=$3
    suffix=$(date -u +%H%M%S)
    run="$work/$label.json"
    taskset -c 1,3,5,7,9,11,13,15,16,17 "$bun" "$source_dir/estate-secure-mixed.ts" \
      "$work/routes.json" "$out/fixtures" "$work/audit/exchanges.sqlite" "$label-$suffix" "$duration" "$run" "$command"
    cp "$run" "$mount/reports/gateway-secure-$label.json"
    if [[ $command == smoke ]]; then
      "$bun" -e 'const r=await Bun.file(process.argv[1]).json(); if (r.verified!==r.offered || r.origin.attempts!==r.offered) process.exit(1)' "$run"
    fi
    ;;
  *) exit 2 ;;
esac
