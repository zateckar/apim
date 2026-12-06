#!/usr/bin/env bash
# Run inside the lab's control-plane WSL distribution. APIM_LAB_MODE=single co-locates the replicas.
set -euo pipefail

here=$(cd -- "$(dirname -- "$0")" && pwd)
source_dir=$(cd -- "$here/../.." && pwd)
state=${APIM_LAB_STATE:-/opt/apim-validation/state}
prefix=${APIM_LAB_PREFIX:-apim-validation}
mode=${APIM_LAB_MODE:-wsl}
mounted_lab=${APIM_LAB_MOUNTED_SCRIPT:-/mnt/d/DEV/apim/tools/production-validation/lab.sh}
wsl=/mnt/c/Windows/System32/wsl.exe
replica_a=APIM-Gateway-A
replica_b=APIM-Gateway-B
gateway_image=${APIM_LAB_GATEWAY_IMAGE:-apim-lab-gateway:validation}
control_image=apim-lab-control:validation
base_image=oven/bun:1.4.5-alpine
driver_image=oven/bun:1.4.5
origin_script=${APIM_LAB_ORIGIN_SCRIPT:-$here/origin.ts}
haproxy_config=${APIM_LAB_HAPROXY_CONFIG:-$here/haproxy.cfg}
integrations_file=${APIM_LAB_INTEGRATIONS_FILE:-}

engine() {
  if docker info >/dev/null 2>&1; then return; fi
  nohup dockerd --bridge=none --iptables=false --ip6tables=false --ip-masq=false \
    </dev/null >/var/log/apim-validation-docker.log 2>&1 &
  for _ in {1..120}; do
    if docker info >/dev/null 2>&1; then return; fi
    sleep .25
  done
  tail -n 40 /var/log/apim-validation-docker.log >&2
  return 1
}

remote() {
  local host=$1
  shift
  if [[ $mode == single ]]; then "$@"; else "$wsl" -d "$host" -u root --cd / -- "$@"; fi
}

replica_engine() {
  if [[ $mode == single ]]; then engine; return; fi
  remote "$1" bash "$mounted_lab" engine
}

ready() {
  for _ in {1..120}; do
    if curl --silent --fail --max-time 1 "$1" >/dev/null; then return; fi
    sleep .25
  done
  echo "Readiness timeout: $1" >&2
  return 1
}

start_replica() {
  local replica=$1 port=$2 host=$3
  remote "$host" docker run -d --name "$prefix-$replica" --network host --log-opt max-size=32m --log-opt max-file=2 \
    -e "DP_NAME=$replica" -e "DP_PORT=$port" -e GATEWAY_CP_URL=http://127.0.0.1:19081 \
    -e GATEWAY_TOKEN_FILE=/lab-token -e POLL_INTERVAL_SEC=1 \
    -e "TRUSTED_PROXY_CIDRS=${APIM_LAB_TRUSTED_PROXIES:-}" \
    -v "$state/$replica.token:/lab-token:ro" -v "$prefix-$replica-cache:/var/lib/apim" "$gateway_image"
}

case ${1:-} in
  engine) engine ;;
  install-token)
    umask 077
    cat > "$2"
    chown 1000:1000 "$2" ;;
  build)
    engine
    cd -- "$source_dir"
    DOCKER_BUILDKIT=0 docker build --network host --tag "$gateway_image" -f docker/data-plane.Dockerfile .
    DOCKER_BUILDKIT=0 docker build --network host --tag "$control_image" -f docker/control-plane.Dockerfile .
    install -d -m 700 -- "$state"
    docker run --rm --network none "$driver_image" cat /usr/local/bin/bun >"$state/bun"
    chmod 700 "$state/bun"
    "$state/bun" --version
    docker image inspect --format '{{.Id}} {{.RepoTags}}' "$base_image" "$gateway_image" "$control_image"
    if [[ $mode == wsl ]]; then
      for host in "$replica_a" "$replica_b"; do
        replica_engine "$host"
        if [[ $(readlink /proc/self/ns/net) != "$(remote "$host" readlink /proc/self/ns/net | tr -d '\r')" ]]; then
          echo "The WSL distributions must share their Linux loopback network for this lab." >&2
          exit 1
        fi
        docker save "$gateway_image" | remote "$host" docker load
      done
    fi ;;
  start)
    engine
    install -d -m 700 -- "$state"
    integrations_args=(-e INTEGRATIONS_FILE=/app/config.sample/integrations.json)
    if [[ -n $integrations_file ]]; then
      integrations_args=(-e INTEGRATIONS_FILE=/lab-integrations.json -v "$integrations_file:/lab-integrations.json:ro")
    fi
    docker run -d --name "$prefix-control" --network host --log-opt max-size=8m --log-opt max-file=2 \
      -e PORT=19081 -e AUTH_PROVIDERS=dev -e PUBLIC_URL=http://127.0.0.1:19081 \
      -e TARGETS_FILE=/app/config.sample/targets.json "${integrations_args[@]}" \
      --health-cmd 'curl -fsS http://127.0.0.1:19081/readyz' \
      -v "$prefix-db:/data" "$control_image"
    ready http://127.0.0.1:19081/readyz
    curl --silent --fail --http1.0 -H 'Host:' http://127.0.0.1:19081/readyz >/dev/null
    docker run -d --name "$prefix-origin" --network host --log-opt max-size=8m --log-opt max-file=2 \
      -e "APIM_ESTATE_ORIGIN_WORKERS=${APIM_ESTATE_ORIGIN_WORKERS:-1}" \
      -v "$origin_script:/lab/origin.ts:ro" "$base_image" bun run /lab/origin.ts
    ready http://127.0.0.2:19083/small
    for replica in gateway-a gateway-b; do
      if [[ $replica == gateway-a ]]; then host=$replica_a; else host=$replica_b; fi
      replica_engine "$host"
      remote "$host" install -d -m 700 "$state"
      docker exec "$prefix-control" bun run scripts/mint-instance.ts dev "$replica" \
        | remote "$host" bash "$mounted_lab" install-token "$state/$replica.token"
    done
    haproxy -c -f "$haproxy_config"
    haproxy -D -p "$state/haproxy.pid" -f "$haproxy_config" ;;
  gateway-start)
    start_replica gateway-a 19181 "$replica_a"
    start_replica gateway-b 19182 "$replica_b" ;;
  gateway-a-start) start_replica gateway-a 19181 "$replica_a" ;;
  gateway-b-start) start_replica gateway-b 19182 "$replica_b" ;;
  gateway-cut)
    if [[ $mode == wsl ]]; then "$wsl" --terminate "$replica_a" >/dev/null; else docker kill "$prefix-gateway-a"; fi
    if curl --silent --fail --max-time 1 http://127.0.0.1:19181/readyz >/dev/null; then
      echo "Gateway A is still ready after the cut" >&2; exit 1
    fi ;;
  gateway-restore)
    replica_engine "$replica_a"
    remote "$replica_a" docker start "$prefix-gateway-a" ;;
  control-cut)
    docker kill "$prefix-control"
    if curl --silent --fail --max-time 1 http://127.0.0.1:19081/readyz >/dev/null; then
      echo "The control plane is still ready after the cut" >&2; exit 1
    fi ;;
  control-restore)
    docker start "$prefix-control"
    ready http://127.0.0.1:19081/readyz ;;
  ingress-reload)
    pid=$(cat "$state/haproxy.pid")
    [[ $(ps -p "$pid" -o comm=) == haproxy ]]
    haproxy -c -f "$haproxy_config"
    haproxy -D -p "$state/haproxy.pid" -f "$haproxy_config" -sf "$pid"
    ready http://127.0.0.1:19080/readyz ;;
  stop)
    if [[ -s $state/haproxy.pid ]]; then
      pid=$(cat "$state/haproxy.pid")
      if [[ $(ps -p "$pid" -o comm=) == haproxy ]]; then kill "$pid"; fi
      rm -- "$state/haproxy.pid"
    fi
    for pair in "$replica_a:gateway-a" "$replica_b:gateway-b"; do
      host=${pair%:*} replica=${pair#*:}
      remote "$host" docker stop "$prefix-$replica" >/dev/null || true
    done
    docker stop "$prefix-origin" "$prefix-control" >/dev/null || true ;;
  *) echo "Usage: $0 build|start|stop" >&2; exit 2 ;;
esac
