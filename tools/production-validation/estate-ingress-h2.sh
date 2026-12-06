#!/usr/bin/env bash
# Sourced by the disposable eight-replica WSL estate after it installs the secure overlays.
set -euo pipefail
tools=$src/tools/production-validation
manifest=$dir/secure-paths.json
audit=$dir/audit/secure.sqlite
ca=$dir/pki/server-ca.pem
proxy=$prefix-nginx
ports=$(IFS=,; printf '%s' "${peer_ports[*]}")
event_log=$dir/events
outputs=$src/reports
artifact=gateway-h2
h2_node=${APIM_INGRESS_HTTP2_NODE:-/opt/apim-validation/state/node-h2}
export APIM_INGRESS_HTTP2_NODE="$h2_node"
test -x "$h2_node"
export APIM_FIXED_PEER_PORTS="$ports" APIM_INGRESS_HTTP2_CA="$ca"

openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj '/CN=127.0.0.1' \
  -keyout "$dir/pki/ingress.key" -out "$dir/pki/ingress.csr" > "$dir/ingress-pki.log" 2>&1
printf 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' > "$dir/pki/ingress.ext"
openssl x509 -req -days 2 -in "$dir/pki/ingress.csr" -CA "$ca" -CAkey "$dir/pki/server-ca.key" -CAcreateserial \
  -extfile "$dir/pki/ingress.ext" -out "$dir/pki/ingress.pem" >> "$dir/ingress-pki.log" 2>&1
cat "$dir/pki/ingress.pem" "$dir/pki/ingress.key" > "$dir/pki/combined.pem"
chmod 0600 "$dir/pki/combined.pem"

affected=()
for n in "${!replicas[@]}"; do if [[ "${replica_hosts[$n]}" == A ]]; then affected+=("${replicas[$n]}"); fi; done
[[ ${#affected[@]} == 4 ]]

ready() {
  for _ in {1..100}; do
    digests=()
    for port in "${peer_ports[@]}"; do
      last=$(curl -fsS -m2 "http://127.0.0.1:$port/readyz" 2>/dev/null || true)
      if [[ "$last" != *'"fullySupportedRoutes":1000'* ]]; then break; fi
      if [[ ${APIM_INGRESS_H2_ACCESS_LOG:-0} == 1 && "$last" != *'"enabled":true'* ]]; then break; fi
      digests+=("${last#*\"configDigest\":}")
    done
    if [[ ${#digests[@]} == 8 ]] && [[ $(printf '%s\n' "${digests[@]}" | cut -d, -f1 | sort -u | wc -l) == 1 ]]; then return; fi
    sleep .25
  done
  return 1
}
note() { printf '%s %s\n' "$(date -u +%FT%T.%3NZ)" "$*" | tee -a "$event_log"; }
proxy_cpu_us() {
  docker exec "$proxy" cat /sys/fs/cgroup/cpu.stat 2>/dev/null | awk '$1 == "usage_usec" { print $2 }'
}

gateway_health() {
  local port
  for port in "${peer_ports[@]}"; do curl -fsS -m2 "http://127.0.0.1:$port/healthz"; printf '\n'; done
}

measure() {
  local kind=$1 phase=$2 duration=$3 port=$4 first last
  local output=$outputs/$artifact-$kind-$phase
  if [[ ${APIM_INGRESS_H2_ACCESS_LOG:-0} == 1 ]]; then gateway_health > "$output-before.jsonl"; fi
  first=$(proxy_cpu_us || true)
  APIM_FIXED_INGRESS="https://127.0.0.1:$port" taskset -c "$driver_cpu" "$runtime" \
    "$tools/estate-secure-mixed.ts" "$manifest" "$state/fixtures" "$audit" \
    "$kind-$phase-$prefix" "$duration" "$output.json" "$phase"
  last=$(proxy_cpu_us || true)
  if [[ $first =~ ^[0-9]+$ && $last =~ ^[0-9]+$ ]]; then
    note "$kind $phase ingress CPU microseconds across setup, measurement and drain: $((last-first))"
  fi
  if [[ ${APIM_INGRESS_H2_ACCESS_LOG:-0} == 1 ]]; then gateway_health > "$output-after.jsonl"; fi
}

if [[ ${APIM_INGRESS_H2_BREADTH:-0} == 1 ]]; then
  origin_image=$(docker inspect -f '{{.Image}}' apim-go-qualification-origin)
  mkdir "$dir/catalog-origin"
  cp "$tools/"{estate-origin.ts,estate-soap-fixtures.ts} "$dir/catalog-origin/"
  docker run -d --name "$prefix-origin" --network host --cpuset-cpus "$origins_cpu" \
    -e APIM_ESTATE_ORIGIN_WORKERS=4 -v "$dir/catalog-origin:/lab:ro" \
    "$origin_image" bun run /lab/estate-origin.ts >/dev/null
  for _ in {1..80}; do
    if curl -fsS http://127.0.0.2:19083/fast/read >/dev/null 2>&1; then break; fi
    sleep .25
  done
  curl -fsS http://127.0.0.2:19083/fast/read >/dev/null
fi

if [[ ${APIM_INGRESS_H2_ACCESS_LOG:-0} == 1 ]]; then
  artifact=gateway-h2-logged
  APIM_ESTATE_CONTROL_URL="$control_url" "$runtime" -e '
    import {Control} from "./tools/production-validation/estate.ts";
    const admin=new Control();
    await admin.login("alice");
    await admin.request("PATCH", "/api/gateway-settings", {scope:"fleet", values:{accessLog:true, telemetry:true}});
  '
fi

ready
for kind in ${APIM_INGRESS_H2_ORDER:-nginx haproxy}; do
  : > "$event_log"
  cfg=$dir/$kind.conf
  "$runtime" "$tools/estate-ingress-h2-config.ts" "$kind" "$manifest" "$ports" "$ingress_cpu" > "$cfg"
  if [[ $kind == nginx ]]; then
    docker run -d --name "$proxy" --network host --cpuset-cpus "$ingress_cpu" \
      -v "$cfg:/etc/nginx/nginx.conf:ro" -v "$dir/pki:/pki:ro" \
      nginx@sha256:8eb04fe3b385090e9aa02961f77398ad09b6bf33ab07f6669a5bb7acce22c0d3 >/dev/null
  else
    docker run -d --name "$proxy" --network host --cpuset-cpus "$ingress_cpu" --user 0:0 \
      -v "$cfg:/usr/local/etc/haproxy/haproxy.cfg:ro" -v "$dir/pki:/pki:ro" \
      haproxy@sha256:6e68cf7542cc9e23f052ce6bf95af9d3373685fe1f766caa58a6620188f34099 >/dev/null
  fi
  note "$kind starting on CPUs $ingress_cpu"
  if ! protocol=$(curl -fsS --retry 5 --retry-all-errors --retry-delay 1 --cacert "$ca" --http2 \
    -o /dev/null -w '%{http_version} %{ssl_verify_result}' https://127.0.0.1:19084/readyz); then
    docker logs --tail 200 "$proxy" > "$outputs/$artifact-$kind-smoke-debug.log" 2>&1
    cat "$outputs/$artifact-$kind-smoke-debug.log"
    return 1
  fi
  [[ "$protocol" == '2 0' ]]
  printf 'HTTP/%s\n' "$protocol" > "$outputs/$artifact-$kind-protocol.txt"
  measure "$kind" smoke 3 19084
  if ! "$runtime" -e 'const r=await Bun.file(process.argv[1]).json(); if (r.verified!==r.offered || r.origin.attempts!==r.offered) process.exit(1)' \
    "$outputs/$artifact-$kind-smoke.json"; then
    docker logs --tail 200 "$proxy" > "$outputs/$artifact-$kind-smoke-debug.log" 2>&1
    if [[ $kind == nginx ]]; then docker exec "$proxy" tail -100 /tmp/apim-ingress-access.log >> "$outputs/$artifact-$kind-smoke-debug.log"; fi
    stream_path=$("$runtime" -e 'console.log((await Bun.file(process.argv[1]).json()).streams[0].path)' "$manifest")
    curl -sv --http2 --cacert "$ca" -m 5 "https://127.0.0.1:19084${stream_path}/events" \
      >> "$outputs/$artifact-$kind-smoke-debug.log" 2>&1 || true
    note "$kind smoke recorded failures"
    if [[ ${APIM_INGRESS_H2_DIAGNOSTIC:-0} == 1 ]]; then
      docker rm -f "$proxy" >/dev/null
      continue
    fi
    return 1
  fi
  if [[ ${APIM_INGRESS_H2_DIAGNOSTIC:-0} == 1 ]]; then
    docker rm -f "$proxy" >/dev/null
    continue
  fi
  if [[ $kind == haproxy-stream ]]; then
    measure "$kind" mixed "${APIM_INGRESS_H2_STREAM_SECONDS:-60}" 19084
    cp "$cfg" "$outputs/$artifact-$kind.conf"
    cp "$event_log" "$outputs/$artifact-$kind-events.log"
    docker rm -f "$proxy" >/dev/null
    continue
  fi
  "$h2_node" "$tools/estate-replay-probe.ts" guard "$manifest" "$outputs/$artifact-$kind-guard.json" "$audit"
  note "$kind smoke and replay guard passed"
  if [[ ${APIM_INGRESS_H2_BREADTH:-0} == 1 ]]; then
    taskset -c "$driver_cpu" "$h2_node" "$tools/estate-ingress-h2-breadth.ts" \
      /opt/apim-validation/state/apim-estate-hour-manifest.json "$outputs/$artifact-$kind-catalog.json" \
      https://127.0.0.1:19084 "$ca"
  fi
  if [[ ${APIM_INGRESS_H2_STEADY_SECONDS:-0} -gt 0 ]]; then
    measure "$kind" steady "$APIM_INGRESS_H2_STEADY_SECONDS" 19084
    note "$kind steady complete"
  fi
  if [[ ${APIM_INGRESS_H2_STEADY_ONLY:-0} == 1 ]]; then
    docker rm -f "$proxy" >/dev/null
    continue
  fi
  measure "$kind" mixed "${APIM_INGRESS_H2_MIXED_SECONDS:-120}" 19084
  note "$kind mixed complete, starting replay load"
  measure "$kind" failover "${APIM_INGRESS_H2_FAILOVER_SECONDS:-90}" 19088 &
  load=$!
  sleep 23
  probes=()
  for port in 19089 19090 19091; do
    marker="$dir/$kind-$port.ready"
    "$h2_node" "$tools/estate-replay-probe.ts" hold "$manifest" "$outputs/$artifact-$kind-held-$port.json" \
      "$audit" "$port" "$marker" &
    probes+=("$!")
  done
  for _ in {1..175}; do
    if [[ -s $dir/$kind-19089.ready && -s $dir/$kind-19090.ready && -s $dir/$kind-19091.ready ]]; then break; fi
    sleep .02
  done
  test -s "$dir/$kind-19089.ready" && test -s "$dir/$kind-19090.ready" && test -s "$dir/$kind-19091.ready"
  note 'Held writes reached the origin and held SSE delivered its first event'
  run_at A docker kill --signal KILL "${affected[@]}" >/dev/null
  note 'SIGKILL sent to all four gateway processes in WSL A'
  for pid in "${probes[@]}"; do wait "$pid" || note "held probe failed to report ($pid)"; done
  sleep 26
  run_at A docker start "${affected[@]}" >/dev/null
  ready
  note 'All eight replicas ready again'
  wait "$load"
  docker logs --tail 200 "$proxy" > "$outputs/$artifact-$kind-ingress.log" 2>&1
  cp "$cfg" "$outputs/$artifact-$kind.conf"
  cp "$event_log" "$outputs/$artifact-$kind-events.log"
  docker rm -f "$proxy" >/dev/null
done
