#!/usr/bin/env bash
set -euo pipefail
dir=/mnt/d/DEV/apim/.data
tools=/mnt/d/DEV/apim/tools/production-validation
case "$1" in
  certificates)
    bash "$tools/estate-secure-measure.sh" reset-probe rust
    bash "$dir/estate-go-lab.sh" rust
    bash "$tools/estate-secure-measure.sh" probe rust
    bash "$tools/estate-secure-measure.sh" reset-probe rust
    bash "$dir/estate-go-lab.sh" go127
    bash "$tools/estate-secure-measure.sh" reset-probe go
    bash "$tools/estate-secure-measure.sh" probe go
    bash "$tools/estate-secure-measure.sh" setup-routes
    ;;
  compare)
    mount=/mnt/d/DEV/apim
    wsl=/mnt/c/Windows/System32/wsl.exe
    masks="$mount/reports/gateway-secure-cpu-allocation.txt"
    : > "$masks"
    for pair in rust-secure:rust-a go127:go-a go127:go-b rust-secure:rust-b; do
      runtime=${pair%:*} label=${pair#*:}
      bash "$dir/estate-go-lab.sh" "$runtime"
      for group in A:aceg B:bdfh; do
        host=${group%:*} replicas=${group#*:}
        for ((i=0;i<${#replicas};i++)); do
          replica=${replicas:i:1}
          name=apim-go-qualification-$runtime-$replica
          threads=GOMAXPROCS
          if [[ $runtime == rust-secure ]]; then threads=TOKIO_WORKER_THREADS; fi
          configured=$("$wsl" -d "APIM-Gateway-$host" -u root --cd / -- docker inspect \
            --format '{{.HostConfig.CpusetCpus}}' "$name" | tr -d '\r\000')
          workers=$("$wsl" -d "APIM-Gateway-$host" -u root --cd / -- docker exec "$name" printenv "$threads" | tr -d '\r\000')
          mask=$("$wsl" -d "APIM-Gateway-$host" -u root --cd / -- docker exec "$name" cat /proc/1/status | \
            tr -d '\r\000' | awk '$1 == "Cpus_allowed_list:" { print $2 }')
          if [[ $configured != 0,2,4,6,8,10,12,14 || $mask != "$configured" || $workers != 2 ]]; then
            printf 'Unexpected affinity for %s: cpuset=%s actual=%s %s=%s\n' "$name" "$configured" "$mask" "$threads" "$workers" >&2
            exit 1
          fi
          printf '%s %s %s cpuset=%s %s=%s actual=%s\n' "$label" "$host" "$replica" "$configured" "$threads" "$workers" "$mask" >> "$masks"
        done
      done
      bash "$tools/estate-secure-measure.sh" smoke "$label-smoke" 4
      bash "$tools/estate-secure-measure.sh" mixed "$label" "${2:-120}"
    done
    ;;
  compare-and-failover)
    bash "$0" compare "${2:-120}"
    bash "$tools/estate-secure-failover.sh" go127
    ;;
  *) exit 2 ;;
esac
