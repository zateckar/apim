#!/usr/bin/env bash
# Sourced after initializing the disposable secure 1,000-API estate.
set -euo pipefail
tools="$src/tools/production-validation"
export APIM_INGRESS_HTTP2_NODE="${APIM_INGRESS_HTTP2_NODE:-/opt/apim-validation/state/node-h2}"
export APIM_INGRESS_HTTP2_CA="$dir/pki/server-ca.pem" APIM_FIXED_PEER_PORTS="$strict_port"
export APIM_FIXED_INGRESS=https://127.0.0.1:19084
vm_cpus=0,2,4,6
# The front proxy shares the gateway's four vCPUs unless given cores of its own: in production it
# is sized separately, and on the shared cores its TLS alone took 1.1 vCPU from the gateway.
proxy_cpus=${APIM_FOUR_VCPU_PROXY_CPUS:-$vm_cpus}
out="$src/reports"
proxy="$prefix-nginx"
cfg="$dir/four-vcpu.conf"
label_prefix=${APIM_FOUR_VCPU_LABEL:-matrix}
nginx_image=${APIM_FOUR_VCPU_NGINX_IMAGE:-nginx@sha256:8eb04fe3b385090e9aa02961f77398ad09b6bf33ab07f6669a5bb7acce22c0d3}
gateway_upstream="127.0.0.1:$strict_port"
socket_mount=()
if [[ ${APIM_FOUR_VCPU_UNIX:-0} == 1 ]]; then
  docker rm -f "$prefix-strict" >/dev/null
  APIM_PARITY_LOCAL_UNIX=1 start_gateway strict "$strict_port" 1 "$vm_cpus"
  socket="$dir/ingress-socket/gateway.sock"
  curl -fsS --retry 20 --retry-all-errors --retry-delay 1 --unix-socket "$socket" \
    "http://localhost/readyz" >"$dir/unix-ready.json"
  [[ $(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:$strict_port/api-check") == 404 ]]
  gateway_upstream='unix:/run/apim-ingress/gateway.sock'
  socket_mount=(-v "$dir/ingress-socket:/run/apim-ingress:ro")
fi
guest_ip=
guest_listener=
if [[ ${APIM_FOUR_VCPU_WINDOWS_DIRECT:-0} == 1 ]]; then
  guest_ip=$(ip -4 -o addr show dev eth0 scope global | awk 'NR == 1 {split($4, a, "/"); print a[1]}')
  [[ $guest_ip =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
  guest_listener="listen $guest_ip:19084 ssl;"
fi

openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj '/CN=127.0.0.1' \
  -keyout "$dir/pki/ingress.key" -out "$dir/pki/ingress.csr" >"$dir/ingress-pki.log" 2>&1
printf 'subjectAltName=IP:127.0.0.1%s\nextendedKeyUsage=serverAuth\n' "${guest_ip:+,IP:$guest_ip}" >"$dir/pki/ingress.ext"
openssl x509 -req -days 2 -in "$dir/pki/ingress.csr" -CA "$APIM_INGRESS_HTTP2_CA" -CAkey "$dir/pki/server-ca.key" \
  -CAcreateserial -extfile "$dir/pki/ingress.ext" -out "$dir/pki/ingress.pem" >>"$dir/ingress-pki.log" 2>&1

start_proxy() {
  local cpus=$1 workers=$2
  local rate_limit=${APIM_FOUR_VCPU_INGRESS_LIMIT_RPS:-2000}
  local body_buffer= proxy_buffer= h2_buffer= tls_options= upstream_protocol=1.1
  local request_buffering=${APIM_FOUR_VCPU_REQUEST_BUFFERING:-off}
  local selective=${APIM_FOUR_VCPU_REQUEST_BUFFERING_SELECTIVE:-0}
  local selective_locations= route
  local -a request_temp=()
  [[ $request_buffering == on || $request_buffering == off ]] || return 2
  [[ $selective == 0 || $selective == 1 ]] || return 2
  [[ $selective == 0 || $request_buffering == off ]] || return 2
  if [[ $request_buffering == on || $selective == 1 ]]; then
    request_temp=(--tmpfs /var/cache/nginx/client_temp:rw,size=1073741824,mode=0700,uid=101,gid=101)
  fi
  case ${3:-default} in
    default) ;;
    larger-io)
      body_buffer='client_body_buffer_size 64k;'
      proxy_buffer='proxy_buffer_size 32k; proxy_buffers 8 32k;'
      ;;
    larger-h2)
      body_buffer='client_body_buffer_size 128k;'
      proxy_buffer='proxy_buffer_size 64k; proxy_buffers 8 64k;'
      h2_buffer='http2_chunk_size 16k; http2_body_preread_size 128k;'
      ;;
    *) return 2 ;;
  esac
  if [[ -n ${APIM_FOUR_VCPU_H2_PREREAD_BYTES:-} ]]; then
    [[ -z $h2_buffer && ${APIM_FOUR_VCPU_H2_PREREAD_BYTES} =~ ^[0-9]+$ ]] || return 2
    (( APIM_FOUR_VCPU_H2_PREREAD_BYTES >= 65536 && APIM_FOUR_VCPU_H2_PREREAD_BYTES <= 4194304 )) || return 2
    h2_buffer="http2_body_preread_size ${APIM_FOUR_VCPU_H2_PREREAD_BYTES};"
  fi
  # NGINX streams an unbuffered HTTP/2 request body through one client_body_buffer_size buffer and
  # reopens the client's stream window only as that buffer drains upstream, so the buffer is the
  # per-stream window. At 64 KiB a 40 MiB upload took 5-16 s to reach the gateway on four shared
  # vCPUs and held blocking-validation memory all that time.
  if [[ -n ${APIM_FOUR_VCPU_CLIENT_BODY_BUFFER:-} ]]; then
    [[ ${APIM_FOUR_VCPU_CLIENT_BODY_BUFFER} =~ ^[0-9]+[km]$ ]] || return 2
    body_buffer="client_body_buffer_size ${APIM_FOUR_VCPU_CLIENT_BODY_BUFFER};"
  fi
  # With proxy_buffering off NGINX relays a response through one proxy_buffer_size buffer, so a
  # 20 MiB validated response drained into it at the client's pace and held the gateway's blocking
  # budget all that time. Buffered, NGINX takes a complete validated response at loopback speed;
  # the gateway marks every streamed response "X-Accel-Buffering: no", so SSE and streaming
  # downloads are still relayed as they arrive.
  local response_buffering='proxy_buffering off;'
  case ${APIM_FOUR_VCPU_PROXY_BUFFERING:-off} in
    off) ;;
    on)
      response_buffering='proxy_buffering on; proxy_buffer_size 64k; proxy_buffers 32 64k; proxy_busy_buffers_size 256k; proxy_max_temp_file_size 64m; proxy_temp_file_write_size 256k;'
      proxy_buffer=
      request_temp+=(--tmpfs /var/cache/nginx/proxy_temp:rw,size=2147483648,mode=0700,uid=101,gid=101)
      ;;
    *) return 2 ;;
  esac
  if [[ ${4:-0} == 1 ]]; then tls_options='ssl_conf_command Options KTLS;'; fi
  if [[ ${APIM_RUST_PROXY_HTTP2:-0} == 1 ]]; then upstream_protocol=2; fi
  [[ $rate_limit =~ ^[1-9][0-9]*$ ]]
  local common_proxy="
            limit_req zone=vm burst=1000 nodelay;
            proxy_http_version $upstream_protocol;
            proxy_set_header Connection \"\";
            proxy_set_header Host \$http_host;
            proxy_set_header X-Forwarded-Proto https;
            proxy_set_header X-Forwarded-For \$remote_addr;
            proxy_set_header X-Client-Cert-Subject-DN \"\";
            proxy_set_header X-Client-Cert-Issuer-DN \"\";
            proxy_set_header X-Client-Cert-Verify \"\";
            proxy_set_header X-Client-Cert-San \"\";
            proxy_set_header X-Client-Cert-Fingerprint \"\";
            $response_buffering
            $proxy_buffer
            proxy_next_upstream off;
            proxy_read_timeout 175s;
            proxy_send_timeout 175s;
            proxy_pass http://gateway;"
  if [[ $selective == 1 ]]; then
    while IFS= read -r route; do
      [[ $route =~ ^/[a-zA-Z0-9/_-]+$ ]] || return 2
      selective_locations+="location = $route { $common_proxy proxy_request_buffering on; }"$'\n'
    done < <("$runtime" -e 'const s=await Bun.stdin.json(); if(s.oversizedPaths.length < 2) process.exit(1); for(const p of s.oversizedPaths) console.log(p)' < "$state/soap.json")
    [[ -n $selective_locations ]] || return 2
    printf 'Buffered explicit oversized SOAP paths:\n%s' "$selective_locations" > "$dir/selective-buffering.conf"
  fi
  if [[ ${APIM_FOUR_VCPU_NGINX_MODE:-http} == stream ]]; then
    # TLS termination only, the NGINX counterpart of HAProxy "mode tcp": the decrypted HTTP/2
    # connection reaches the gateway's trusted clear listener unchanged, preceded by a PROXY v1
    # line with the client address. v1 carries no certificate.
    [[ ${APIM_RUST_PROXY_HTTP2:-0} == 1 && ${APIM_RUST_PROXY_PROTOCOL:-0} == 1 ]] || return 2
    cat >"$cfg" <<EOF
worker_processes $workers;
error_log /dev/stderr warn;
events { worker_connections 4096; }
stream {
    server {
        listen 127.0.0.1:19084 ssl;
        ssl_certificate /pki/ingress.pem;
        ssl_certificate_key /pki/ingress.key;
        ssl_protocols TLSv1.3;
        ssl_alpn h2 http/1.1;
        ssl_session_cache shared:TLS:10m;
        proxy_pass $gateway_upstream;
        proxy_protocol on;
        proxy_buffer_size 64k;
        proxy_connect_timeout 2s;
        proxy_timeout 300s;
    }
}
EOF
  else
  cat >"$cfg" <<EOF
worker_processes $workers;
error_log /dev/stderr warn;
events { worker_connections 4096; }
http {
    access_log off;
    keepalive_requests ${APIM_FOUR_VCPU_NGINX_KEEPALIVE_REQUESTS:-25000};
    limit_req_zone \$server_name zone=vm:1m rate=${rate_limit}r/s;
    upstream gateway {
        server $gateway_upstream;
        keepalive 128;
        keepalive_timeout 5s;
    }
    server {
        listen 127.0.0.1:19084 ssl;
        $guest_listener
        http2 on;
        $h2_buffer
        ssl_certificate /pki/ingress.pem;
        ssl_certificate_key /pki/ingress.key;
        ssl_protocols TLSv1.3;
        $tls_options
        ssl_session_cache shared:TLS:10m;
        client_max_body_size 48m;
        client_body_timeout 180s;
        $body_buffer
        limit_req_status 429;
        $selective_locations
        location / {
            $common_proxy
            proxy_request_buffering $request_buffering;
        }
    }
}
EOF
  fi
  # CFS weight for the proxy when it shares cores with the gateway: its event loop serves every
  # stream on a connection, so a descheduled worker stalls all of them at once.
  local -a proxy_shares=()
  if [[ -n ${APIM_FOUR_VCPU_PROXY_CPU_SHARES:-} ]]; then proxy_shares=(--cpu-shares "$APIM_FOUR_VCPU_PROXY_CPU_SHARES"); fi
  docker run -d --name "$proxy" --network host --cpuset-cpus "$cpus" "${proxy_shares[@]}" \
    -v "$cfg:/etc/nginx/nginx.conf:ro" -v "$dir/pki:/pki:ro" \
    "${socket_mount[@]}" "${request_temp[@]}" "$nginx_image" >/dev/null
  if [[ $(curl -fsS --retry 5 --retry-all-errors --retry-delay 1 --cacert "$APIM_INGRESS_HTTP2_CA" --http2 \
    -o /dev/null -w '%{http_version} %{ssl_verify_result}' "$APIM_FIXED_INGRESS/readyz") != '2 0' ]]; then
    docker logs "$proxy" >&2
    return 1
  fi
  if [[ ${APIM_FOUR_VCPU_H2_PREREAD_COMPARE:-0} == 1 ]]; then
    "$APIM_INGRESS_HTTP2_NODE" "$tools/estate-http2-preread.mjs" "$APIM_FIXED_INGRESS" \
      "$APIM_INGRESS_HTTP2_CA" "${APIM_FOUR_VCPU_H2_PREREAD_BYTES:-65536}"
  fi
  if [[ $upstream_protocol == 2 ]]; then
    local health="http://127.0.0.1:$strict_port/healthz"
    [[ $(curl -fsS --http2-prior-knowledge -o /dev/null -w '%{http_version}' "$health") == '2' ]]
    [[ $(curl -fsS --http1.1 -o /dev/null -w '%{http_version}' "$health") == '1.1' ]]
    printf 'Verified clear HTTP/2 and HTTP/1.1 on the gateway loopback listener.\n'
  fi
}

start_haproxy() {
  local rate_limit=${APIM_FOUR_VCPU_INGRESS_LIMIT_RPS:-2000}
  local config="$dir/four-vcpu-haproxy.cfg"
  [[ $rate_limit =~ ^[1-9][0-9]*$ ]]
  (umask 077; cat "$dir/pki/ingress.pem" "$dir/pki/ingress.key" > "$dir/pki/combined.pem")
  if [[ ${APIM_FOUR_VCPU_HAPROXY_MODE:-http} == tcp ]]; then
    # TLS termination only. The decrypted HTTP/2 connection reaches the gateway's trusted clear
    # listener unchanged, so the client's flow control, multiplexing and buffering are the
    # gateway's own, as with direct TLS; the proxy parses no HTTP and holds no body. The PROXY
    # protocol header carries the client address and the verified client certificate.
    [[ ${APIM_RUST_PROXY_HTTP2:-0} == 1 ]] || return 2
    # send-proxy-v2-ssl adds the SSL TLV (client used TLS, presented a certificate, verify
    # result); the custom TLVs 0xE0-0xE2 carry the subject, issuer and SHA-1 fingerprint the
    # gateway's certificate checks read (APIM_RUST_PROXY_PROTOCOL in openspec/project.md).
    local proxy_header='send-proxy-v2 send-proxy-v2-ssl set-proxy-v2-tlv-fmt(0xE0) %[ssl_c_s_dn] set-proxy-v2-tlv-fmt(0xE1) %[ssl_c_i_dn] set-proxy-v2-tlv-fmt(0xE2) %[ssl_c_sha1,hex]'
    if [[ ${APIM_FOUR_VCPU_PROXY_PROTOCOL:-1} == 0 ]]; then proxy_header=; fi
    cat >"$config" <<EOF
global
  nbthread ${APIM_FOUR_VCPU_HAPROXY_THREADS:-2}
  tune.bufsize 65536
defaults
  mode tcp
  timeout connect 400ms
  timeout client 180s
  timeout server 180s
frontend ingress
  bind 127.0.0.1:19084 ssl crt /pki/combined.pem alpn h2,http/1.1 ssl-min-ver TLSv1.3
  default_backend gateway
backend gateway
  server gateway 127.0.0.1:$strict_port $proxy_header
EOF
  else
  cat >"$config" <<EOF
global
  nbthread 2
  tune.bufsize 65536
  tune.h2.fe.rxbuf 8m
  tune.h2.fe.max-frames-at-once 32
defaults
  mode http
  timeout connect 400ms
  timeout client 180s
  timeout server 175s
  timeout http-request 30s
  retries 0
frontend ingress
  bind 127.0.0.1:19084 ssl crt /pki/combined.pem alpn h2 ssl-min-ver TLSv1.3
  stick-table type ip size 1k expire 10s store http_req_rate(1s)
  http-request track-sc0 src
  http-request deny deny_status 429 if { sc_http_req_rate(0) gt $rate_limit }
  http-request set-header X-Forwarded-For %[src]
  http-request set-header X-Forwarded-Proto https
  http-request del-header X-Client-Cert-Subject-DN
  http-request del-header X-Client-Cert-Issuer-DN
  http-request del-header X-Client-Cert-Verify
  http-request del-header X-Client-Cert-Fingerprint
  http-request del-header X-Client-Cert-San
  default_backend gateway
backend gateway
  http-reuse safe
  server gateway 127.0.0.1:$strict_port pool-purge-delay 5s
EOF
  fi
  local -a proxy_shares=()
  if [[ -n ${APIM_FOUR_VCPU_PROXY_CPU_SHARES:-} ]]; then proxy_shares=(--cpu-shares "$APIM_FOUR_VCPU_PROXY_CPU_SHARES"); fi
  docker run -d --name "$proxy" --network host --cpuset-cpus "$proxy_cpus" --user 0:0 "${proxy_shares[@]}" \
    -v "$config:/usr/local/etc/haproxy/haproxy.cfg:ro" -v "$dir/pki:/pki:ro" \
    haproxy@sha256:6e68cf7542cc9e23f052ce6bf95af9d3373685fe1f766caa58a6620188f34099 >/dev/null
  if [[ $(curl -fsS --retry 5 --retry-all-errors --retry-delay 1 --cacert "$APIM_INGRESS_HTTP2_CA" --http2 \
    -o /dev/null -w '%{http_version} %{ssl_verify_result}' "$APIM_FIXED_INGRESS/readyz") != '2 0' ]]; then
    docker logs "$proxy" >&2
    return 1
  fi
  cp "$config" "$out/gateway-four-vcpu-$label_prefix-haproxy.cfg"
  docker exec "$proxy" haproxy -v
}

declare -A step_runs=()
snapshot_cpu() {
  local stage=$1 container pid group file
  for container in "$prefix-strict" "$prefix-secure-origin" "$proxy"; do
    pid=$(docker inspect --format '{{.State.Pid}}' "$container" 2>/dev/null) || continue
    group=$(cut -d: -f3 "/proc/$pid/cgroup")
    printf '%s %s\n' "$stage" "$container"
    for file in cpu.stat cpu.pressure cpu.max cpuset.cpus.effective memory.current memory.peak; do
      cat "/sys/fs/cgroup$group/$file"
    done
    awk '$1 == "pgfault" || $1 == "pgmajfault"' "/sys/fs/cgroup$group/memory.stat"
  done
  printf '%s guest\n' "$stage"
  awk '/^cpu[0-9]+ / || /^ctxt / || /^softirq /' /proc/stat
  cat /proc/pressure/cpu
  printf 'loopback_rx_bytes %s\n' "$(cat /sys/class/net/lo/statistics/rx_bytes)"
  local network counter
  for network in /sys/class/net/*; do
    for counter in rx_bytes tx_bytes rx_dropped tx_dropped; do
      printf 'net_%s_%s %s\n' "${network##*/}" "$counter" "$(cat "$network/statistics/$counter")"
    done
  done
}

sample_validation_residency() {
  local url="http://127.0.0.1:$strict_port/healthz" health
  local -a options=(-fsS --max-time 3)
  if [[ ${APIM_FIXED_PEER_TLS:-0} == 1 ]]; then
    url="https://127.0.0.1:$strict_port/healthz"
    options+=(--cacert "$APIM_INGRESS_HTTP2_CA")
  fi
  while health=$(curl "${options[@]}" "$url"); do
    [[ "$health" == *'"validationBufferResidency":'* ]] || return 1
    printf '%s\t%s\n' "$(date +%s%3N)" "$health"
    sleep 1
  done
}

run_step() {
  local label=$1 rate=$2 seconds=$3 mode=${4:-mixed} first last occurrence stable=1
  local test_manifest="$dir/secure-paths.json" fixtures="$state/fixtures"
  local client_runtime="$APIM_INGRESS_HTTP2_NODE" client_ca="$APIM_INGRESS_HTTP2_CA" windows=0
  local test_ingress="$APIM_FIXED_INGRESS" windows_path=${APIM_FOUR_VCPU_RUN_WINDOWS_STEP:-0}
  if [[ "$mode" == smoke ]]; then stable=0; fi
  if [[ "$windows_path" != 0 ]]; then
    local stage="$src/.data/estate-host-client"
    test_manifest="$stage/$label-paths.json"
    fixtures="$stage/fixtures"
    client_ca="$stage/$label-ca.pem"
    mkdir -p "$fixtures"
    cp "$dir/secure-paths.json" "$test_manifest"
    cp "$APIM_INGRESS_HTTP2_CA" "$client_ca"
    cp "$state/fixtures/"{index.json,soap-500k.request.xml,soap-upload-40.request.xml,soap-gzip-20.request.xml} "$fixtures/"
    client_runtime="${APIM_FOUR_VCPU_WINDOWS_NODE:?Windows Node path is required}"
    windows=1
    if [[ "$windows_path" == 2 ]]; then test_ingress="https://$guest_ip:19084"; fi
  fi
  occurrence=$(( ${step_runs[$label]:-0} + 1 ))
  step_runs[$label]=$occurrence
  if (( occurrence > 1 )); then
    label="$label-repeat-$occurrence"
  fi
  first=0
  if [[ ${APIM_FIXED_PEER_TLS:-0} == 0 ]]; then
    first=$(docker exec "$proxy" awk '$1 == "usage_usec" {print $2}' /sys/fs/cgroup/cpu.stat)
  fi
  local metrics="$out/gateway-four-vcpu-$label.cpu.txt" sockets_pid= residency_pid= driver_status=0
  if [[ ${APIM_FOUR_VCPU_CPU_DIAGNOSTICS:-0} == 1 ]]; then
    {
      printf 'driver cpus %s\n' "$driver_cpu"
      snapshot_cpu before
    } >"$metrics"
  fi
  if [[ ${APIM_FOUR_VCPU_SOCKET_DIAGNOSTICS:-0} == 1 && $mode != smoke ]]; then
    (
      sleep "$((seconds / 2))"
      sysctl net.ipv4.tcp_rmem net.ipv4.tcp_wmem
      cat /proc/net/sockstat
      ss -Htinm state established "( sport = :19084 or dport = :19084 or sport = :$strict_port or dport = :$strict_port )"
    ) >"$out/gateway-four-vcpu-$label.sockets.txt" &
    sockets_pid=$!
    cat /proc/net/netstat >"$out/gateway-four-vcpu-$label.tcp-before.txt"
  fi
  if [[ ${APIM_RUST_VALIDATION_RESIDENCY:-0} == 1 && $mode != smoke ]]; then
    sample_validation_residency >"$out/gateway-four-vcpu-$label.residency.tsv" &
    residency_pid=$!
  fi
  APIM_ESTATE_REQUIRE_STABLE_SNAPSHOT="$stable" APIM_ESTATE_MIXED_RPS="$rate" APIM_ESTATE_WINDOWS_WORKERS="$windows" \
    APIM_INGRESS_HTTP2_NODE="$client_runtime" APIM_INGRESS_HTTP2_CA="$client_ca" APIM_FIXED_INGRESS="$test_ingress" \
    taskset -c "$driver_cpu" "$runtime" "$tools/estate-secure-mixed.ts" \
    "$test_manifest" "$fixtures" "$dir/audit/secure.sqlite" "$label-$prefix" "$seconds" \
    "$out/gateway-four-vcpu-$label.json" "$mode" || driver_status=$?
  if [[ -n $residency_pid ]]; then
    kill "$residency_pid" 2>/dev/null || true
    wait "$residency_pid" 2>/dev/null || true
    [[ -s "$out/gateway-four-vcpu-$label.residency.tsv" ]]
  fi
  if ((driver_status != 0)); then return "$driver_status"; fi
  last=0
  if [[ ${APIM_FIXED_PEER_TLS:-0} == 0 ]]; then
    last=$(docker exec "$proxy" awk '$1 == "usage_usec" {print $2}' /sys/fs/cgroup/cpu.stat)
  fi
  if [[ ${APIM_FOUR_VCPU_CPU_DIAGNOSTICS:-0} == 1 ]]; then
    snapshot_cpu after >>"$metrics"
  fi
  if [[ -n $sockets_pid ]]; then
    wait "$sockets_pid"
    cat /proc/net/netstat >"$out/gateway-four-vcpu-$label.tcp-after.txt"
  fi
  printf '%s ingress_cpu_usec=%s\n' "$label" "$((last-first))"
}

verify_blocking_bodies() {
  local json_route soap_route reply="$dir/blocking-probe-result" code
  read -r json_route soap_route < <("$runtime" -e 'const routes = await Bun.stdin.json(); console.log(routes.json[0].path, routes.soap[0].path)' < "$dir/secure-paths.json")
  local -a client=(curl -sS --max-time 10 --http2 --cacert "$APIM_INGRESS_HTTP2_CA" -o "$reply" -w '%{http_code}')
  code=$("${client[@]}" -H 'content-type: application/json' \
    --data-binary '{"id":1,"title":"issue","rows":[{"id":"invalid","message":"ok"}]}' \
    "$APIM_FIXED_INGRESS$json_route/write?result=bulk")
  [[ $code == 400 ]] || { cat "$reply" >&2; return 1; }
  code=$("${client[@]}" -H 'content-type: application/json' \
    --data-binary '{"id":1,"title":"issue","rows":[{"id":1,"message":"ok"}]}' \
    "$APIM_FIXED_INGRESS$json_route/write?result=invalid")
  [[ $code == 502 ]] || { cat "$reply" >&2; return 1; }
  code=$("${client[@]}" -H 'content-type: text/xml' -H 'soapaction: "urn:lab:enterprise:Read"' \
    --data-binary '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="urn:lab:enterprise"><s:Body><m:ReadRequest><m:wrong>ok</m:wrong></m:ReadRequest></s:Body></s:Envelope>' \
    "$APIM_FIXED_INGRESS$soap_route?result=soap-500k")
  [[ $code == 400 ]] || { cat "$reply" >&2; return 1; }
  code=$("${client[@]}" -H 'content-type: text/xml' -H 'soapaction: "urn:lab:enterprise:Read"' \
    --data-binary "@$state/fixtures/soap-500k.request.xml" \
    "$APIM_FIXED_INGRESS$soap_route?result=soap-500k&invalid-response=1")
  [[ $code == 502 ]] || { cat "$reply" >&2; return 1; }
  printf 'Blocking probes rejected schema-invalid JSON and SOAP requests and responses.\n'
}

if [[ ${APIM_FOUR_VCPU_TRANSPORT_MATRIX:-0} == 1 ]]; then
  matrix_rate=${APIM_FOUR_VCPU_MATRIX_RATE:-550}
  seconds=${APIM_FOUR_VCPU_SECONDS:-60}
  refresh_policy() {
    local mode=$1 applied expected after
    applied=$(APIM_ESTATE_GATEWAY_NAME=rust-primary-strict APIM_ESTATE_CONTROL_URL="$control_url" \
      "$runtime" "$tools/estate-secure-routes.ts" "$mode" \
      /opt/apim-validation/state/apim-estate-hour-manifest.json "$state/soap.json" "$dir/secure-state.json" "$dir/secure-paths.json")
    printf '%s\n' "$applied"
    expected=$(printf '%s\n' "$applied" | "$runtime" -e 'const value = (await Bun.stdin.json()).expectedDigest; if (!value) process.exit(1); console.log(value)')
    for _ in {1..200}; do
      after=$(curl -fsS "http://127.0.0.1:$strict_port/readyz" || true)
      if [[ "$after" == *'"fullySupportedRoutes":1000'* && "$after" == *"\"configDigest\":\"$expected\""* ]]; then return; fi
      sleep .2
    done
    return 1
  }
  refresh_budget() {
    local mib=$1
    APIM_ESTATE_CONTROL_URL="$control_url" "$runtime" "$tools/estate-buffer-budget.ts" "$mib" "$strict_port"
  }
  compare_ingress_io() (
    local original_send original_receive
    original_send=$(sysctl -n net.ipv4.tcp_wmem)
    original_receive=$(sysctl -n net.ipv4.tcp_rmem)
    restore_tcp_buffers() {
      local result=$?
      trap - EXIT
      sysctl -qw "net.ipv4.tcp_wmem=$original_send" "net.ipv4.tcp_rmem=$original_receive" || exit 1
      [[ $(sysctl -n net.ipv4.tcp_wmem) == "$original_send" &&
         $(sysctl -n net.ipv4.tcp_rmem) == "$original_receive" ]] || exit 1
      exit "$result"
    }

    refresh_policy blocking
    docker rm -f "$proxy" >/dev/null
    start_proxy "$proxy_cpus" 2
    run_step "$label_prefix-nginx-default-a-$matrix_rate" "$matrix_rate" "$seconds"
    docker rm -f "$proxy" >/dev/null
    (
      trap restore_tcp_buffers EXIT
      trap 'exit 130' INT
      trap 'exit 143' TERM
      sysctl -qw 'net.ipv4.tcp_wmem=4096 131072 16777216' 'net.ipv4.tcp_rmem=4096 262144 33554432'
      start_proxy "$proxy_cpus" 2
      run_step "$label_prefix-nginx-tcp-larger-$matrix_rate" "$matrix_rate" "$seconds"
    )
    docker rm -f "$proxy" >/dev/null
    start_proxy "$proxy_cpus" 2
    run_step "$label_prefix-nginx-default-b-$matrix_rate" "$matrix_rate" "$seconds"
    refresh_policy disabled
    run_step "$label_prefix-nginx-validation-disabled-$matrix_rate" "$matrix_rate" "$seconds"
    refresh_policy blocking
  )
  if [[ ${APIM_FOUR_VCPU_DIRECT_ONLY:-0} == 0 ]]; then
    start_proxy "$proxy_cpus" "${APIM_FOUR_VCPU_NGINX_WORKERS:-2}" "${APIM_FOUR_VCPU_PROXY_IO:-default}"
    if [[ -n ${APIM_FOUR_VCPU_NGINX_BUFFER_BUDGET_MIB:-} ]]; then
      refresh_budget "$APIM_FOUR_VCPU_NGINX_BUFFER_BUDGET_MIB"
    fi
    run_step "${APIM_FOUR_VCPU_LABEL:-matrix}-nginx-smoke" 24 3 smoke
    if [[ -n ${APIM_FOUR_VCPU_BUFFER_BUDGETS_MIB:-} ]]; then
      APIM_ESTATE_CONTROL_URL="$control_url" "$runtime" "$tools/estate-buffer-budget.ts" 256 "$strict_port" read
    fi
    for mode in ${APIM_FOUR_VCPU_VALIDATION_MODES-warning disabled blocking}; do
      refresh_policy "$mode"
      if [[ $mode == blocking && ${APIM_FOUR_VCPU_VERIFY_BLOCKING:-0} == 1 ]]; then
        verify_blocking_bodies
      fi
      run_step "${APIM_FOUR_VCPU_LABEL:-matrix}-nginx-$mode-$matrix_rate" "$matrix_rate" "$seconds"
    done
    for rate in ${APIM_FOUR_VCPU_NGINX_RATES-438}; do
      run_step "${APIM_FOUR_VCPU_LABEL:-matrix}-nginx-blocking-$rate" "$rate" "$seconds"
    done
    if [[ ${APIM_FOUR_VCPU_REQUEST_BUFFERING_COMPARE:-0} == 1 ]]; then
      docker rm -f "$proxy" >/dev/null
      APIM_FOUR_VCPU_REQUEST_BUFFERING=on start_proxy "$proxy_cpus" 2 "${APIM_FOUR_VCPU_PROXY_IO:-default}"
      verify_blocking_bodies
      run_step "$label_prefix-nginx-request-buffered-$matrix_rate" "$matrix_rate" "$seconds"
      docker rm -f "$proxy" >/dev/null
      APIM_FOUR_VCPU_REQUEST_BUFFERING=off start_proxy "$proxy_cpus" 2 "${APIM_FOUR_VCPU_PROXY_IO:-default}"
      verify_blocking_bodies
      run_step "$label_prefix-nginx-request-streamed-repeat-$matrix_rate" "$matrix_rate" "$seconds"
    fi
    if [[ ${APIM_FOUR_VCPU_SELECTIVE_BUFFERING_COMPARE:-0} == 1 ]]; then
      docker rm -f "$proxy" >/dev/null
      APIM_FOUR_VCPU_REQUEST_BUFFERING_SELECTIVE=1 start_proxy "$proxy_cpus" 2 "${APIM_FOUR_VCPU_PROXY_IO:-default}"
      cat "$dir/selective-buffering.conf"
      verify_blocking_bodies
      run_step "$label_prefix-nginx-soap-buffered-$matrix_rate" "$matrix_rate" "$seconds"
      docker rm -f "$proxy" >/dev/null
      APIM_FOUR_VCPU_REQUEST_BUFFERING_SELECTIVE=0 start_proxy "$proxy_cpus" 2 "${APIM_FOUR_VCPU_PROXY_IO:-default}"
      verify_blocking_bodies
      run_step "$label_prefix-nginx-soap-streamed-repeat-$matrix_rate" "$matrix_rate" "$seconds"
    fi
    if [[ ${APIM_FOUR_VCPU_H2_PREREAD_COMPARE:-0} == 1 ]]; then
      docker rm -f "$proxy" >/dev/null
      APIM_FOUR_VCPU_H2_PREREAD_BYTES=1048576 start_proxy "$proxy_cpus" 2 "${APIM_FOUR_VCPU_PROXY_IO:-default}"
      verify_blocking_bodies
      run_step "$label_prefix-nginx-preread-1m-$matrix_rate" "$matrix_rate" "$seconds"
      docker rm -f "$proxy" >/dev/null
      APIM_FOUR_VCPU_H2_PREREAD_BYTES=65536 start_proxy "$proxy_cpus" 2 "${APIM_FOUR_VCPU_PROXY_IO:-default}"
      verify_blocking_bodies
      run_step "$label_prefix-nginx-preread-64k-repeat-$matrix_rate" "$matrix_rate" "$seconds"
    fi
    if [[ ${APIM_FOUR_VCPU_INGRESS_IO_MATRIX:-0} == 1 ]]; then
      compare_ingress_io
    fi
    if [[ ${APIM_FOUR_VCPU_BODY_PATH_MATRIX:-0} == 1 ]]; then
      refresh_policy blocking
      run_step "$label_prefix-nginx-body-path-default-a-$matrix_rate" "$matrix_rate" "$seconds"
      docker rm -f "$proxy" >/dev/null
      start_proxy "$proxy_cpus" 2 larger-io
      run_step "$label_prefix-nginx-larger-io-$matrix_rate" "$matrix_rate" "$seconds"
      docker rm -f "$proxy" >/dev/null
      start_proxy "$proxy_cpus" 2
      APIM_ESTATE_MIXED_STANDARD_SOAP=1 \
        run_step "$label_prefix-nginx-standard-soap-$matrix_rate" "$matrix_rate" "$seconds"
      run_step "$label_prefix-nginx-body-path-default-b-$matrix_rate" "$matrix_rate" "$seconds"
    fi
    if [[ -n ${APIM_FOUR_VCPU_WINDOWS_RATES:-} ]]; then
      if [[ ${APIM_FOUR_VCPU_WINDOWS_FORWARDING:-1} == 1 ]]; then
        APIM_FOUR_VCPU_RUN_WINDOWS_STEP=1 run_step "$label_prefix-windows-smoke" 24 3 smoke
      fi
      for rate in $APIM_FOUR_VCPU_WINDOWS_RATES; do
        if [[ ${APIM_FOUR_VCPU_WINDOWS_FORWARDING:-1} == 1 ]]; then
          APIM_FOUR_VCPU_RUN_WINDOWS_STEP=1 run_step "$label_prefix-windows-blocking-$rate" "$rate" "$seconds"
        fi
        if [[ -n "$guest_ip" ]]; then
          APIM_FOUR_VCPU_RUN_WINDOWS_STEP=2 run_step "$label_prefix-windows-eth0-$rate" "$rate" "$seconds"
        fi
        run_step "$label_prefix-nginx-replay-$rate" "$rate" "$seconds"
      done
    fi
    for budget in ${APIM_FOUR_VCPU_BUFFER_BUDGETS_MIB:-}; do
      refresh_budget "$budget"
      for rate in ${APIM_FOUR_VCPU_BUDGET_RATES:-850}; do
        run_step "$label_prefix-nginx-buffer-${budget}mib-$rate" "$rate" "$seconds"
      done
    done
    if [[ -n ${APIM_FOUR_VCPU_SOAK_RATE:-} ]]; then
      run_step "${APIM_FOUR_VCPU_LABEL:-matrix}-nginx-soak-$APIM_FOUR_VCPU_SOAK_RATE" \
        "$APIM_FOUR_VCPU_SOAK_RATE" "${APIM_FOUR_VCPU_SOAK_SECONDS:-300}"
    fi
    docker rm -f "$proxy" >/dev/null
    if [[ ${APIM_FOUR_VCPU_NGINX_KTLS_COMPARISON:-0} == 1 ]]; then
      current_tls_tx() { awk '$1 == "TlsTxSw" {print $2}' /proc/net/tls_stat; }
      baseline_tls_tx=$(current_tls_tx)
      start_proxy "$proxy_cpus" 2 "${APIM_FOUR_VCPU_PROXY_IO:-default}" 1
      run_step "$label_prefix-nginx-ktls-smoke" 24 3 smoke
      smoke_tls_tx=$(current_tls_tx)
      if ((smoke_tls_tx <= baseline_tls_tx)); then
        printf 'The NGINX smoke test did not activate kernel TLS transmission.\n' >&2
        return 1
      fi
      verify_blocking_bodies
      cat /proc/net/tls_stat > "$out/gateway-four-vcpu-$label_prefix-ktls-before.txt"
      run_step "$label_prefix-nginx-ktls-blocking-$matrix_rate" "$matrix_rate" "$seconds"
      cat /proc/net/tls_stat > "$out/gateway-four-vcpu-$label_prefix-ktls-after.txt"
      docker rm -f "$proxy" >/dev/null
    fi
    if [[ -n ${APIM_FOUR_VCPU_HAPROXY_RATES:-} ]]; then
      refresh_policy blocking
      start_haproxy
      run_step "$label_prefix-haproxy-smoke" 24 3 smoke
      if [[ ${APIM_FOUR_VCPU_VERIFY_BLOCKING:-0} == 1 ]]; then verify_blocking_bodies; fi
      for rate in $APIM_FOUR_VCPU_HAPROXY_RATES; do
        run_step "$label_prefix-haproxy-blocking-$rate" "$rate" "$seconds"
      done
      docker rm -f "$proxy" >/dev/null
    fi
    if [[ ${APIM_FOUR_VCPU_NGINX_ONLY:-0} == 1 ]]; then return; fi
  else
    refresh_policy blocking
    if [[ -n ${APIM_FOUR_VCPU_DIRECT_BUFFER_BUDGET_MIB:-} ]]; then
      refresh_budget "$APIM_FOUR_VCPU_DIRECT_BUFFER_BUDGET_MIB"
    fi
  fi
  docker rm -f "$prefix-strict" >/dev/null

  # Rust runs as uid 1000 in the comparison container. Mount only the frontend files.
  install -d -m 755 "$dir/frontend"
  install -m 644 "$dir/pki/ingress.pem" "$dir/frontend/cert.pem"
  install -m 600 -o 1000 -g 1000 "$dir/pki/ingress.key" "$dir/frontend/key.pem"
  install -m 644 "$dir/pki/client-ca.pem" "$dir/frontend/client-ca.pem"
  start_direct() {
    docker run -d --name "$prefix-strict" --network host --cpuset-cpus "$vm_cpus" \
      --log-opt max-size=16m --log-opt max-file=2 \
      -e "TOKIO_WORKER_THREADS=${APIM_FOUR_VCPU_RUST_WORKERS:-3}" -e "DP_PORT=$strict_port" -e DP_BIND_IP=127.0.0.1 \
      -e DP_NAME=rust-primary-strict -e POLL_INTERVAL_SEC=1 -e "GATEWAY_CP_URL=$control_url" \
      -e "APIM_RUST_BODY_BUFFER_REUSE=${APIM_RUST_BODY_BUFFER_REUSE:-0}" \
      -e "APIM_RUST_GZIP_DIRECT_OUTPUT=${APIM_RUST_GZIP_DIRECT_OUTPUT:-0}" \
      -e "APIM_RUST_VALIDATION_WAIT_MS=${APIM_RUST_VALIDATION_WAIT_MS:-0}" \
      -e "APIM_RUST_VALIDATION_RESIDENCY=${APIM_RUST_VALIDATION_RESIDENCY:-0}" \
      -e "APIM_RUST_HTTP2_CONN_WINDOW_MIB=${APIM_RUST_HTTP2_CONN_WINDOW_MIB:-16}" \
      -e "APIM_RUST_HTTP2_STREAM_WINDOW_KIB=${APIM_RUST_HTTP2_STREAM_WINDOW_KIB:-512}" \
      -e "APIM_RUST_REQUIRE_FULL_COVERAGE=${APIM_FOUR_VCPU_DIRECT_STRICT:-1}" \
      -e GATEWAY_TOKEN_FILE=/run/secrets/token -v "$dir/strict.token:/run/secrets/token:ro" \
      -e DP_TLS_CERT_FILE=/frontend/cert.pem -e DP_TLS_KEY_FILE=/frontend/key.pem \
      -v "$dir/frontend:/frontend:ro" "$@" "$image" >/dev/null
  }
  export APIM_FIXED_PEER_TLS=1 APIM_FIXED_INGRESS="https://127.0.0.1:$strict_port"
  start_direct
  curl -fsS --retry 120 --retry-all-errors --retry-delay 1 --cacert "$APIM_INGRESS_HTTP2_CA" --http2 \
    -o /dev/null "$APIM_FIXED_INGRESS/readyz" || { docker logs "$prefix-strict"; return 1; }
  [[ $(curl -fsS --cacert "$APIM_INGRESS_HTTP2_CA" --http2 \
    -o /dev/null -w '%{http_version} %{ssl_verify_result}' "$APIM_FIXED_INGRESS/readyz") == '2 0' ]]
  if [[ -n ${APIM_RUST_HTTP2_CONN_WINDOW_MIB:-} ]]; then
    "$APIM_INGRESS_HTTP2_NODE" "$tools/estate-http2-window.mjs" "$APIM_FIXED_INGRESS" \
      "$APIM_INGRESS_HTTP2_CA" "$APIM_RUST_HTTP2_CONN_WINDOW_MIB" "${APIM_RUST_HTTP2_STREAM_WINDOW_KIB:-1024}"
  fi
  curl -fsS --cacert "$APIM_INGRESS_HTTP2_CA" --http2 "$APIM_FIXED_INGRESS/healthz" \
    > "$out/gateway-four-vcpu-direct-coverage.json"
  curl -fsS --cacert "$APIM_INGRESS_HTTP2_CA" --http1.1 "$APIM_FIXED_INGRESS/readyz" >/dev/null
  run_step "$label_prefix-direct-smoke" 24 3 smoke
  if [[ ${APIM_FOUR_VCPU_VERIFY_BLOCKING:-0} == 1 ]]; then verify_blocking_bodies; fi
  for rate in ${APIM_FOUR_VCPU_DIRECT_RATES:-438 550 650}; do
    run_step "$label_prefix-direct-blocking-$rate" "$rate" "$seconds"
  done
  docker rm -f "$prefix-strict" >/dev/null
  start_direct -e DP_TLS_CLIENT_CA_FILE=/frontend/client-ca.pem
  pair=(--cert "$dir/pki/client.pem" --key "$dir/pki/client.key")
  curl -fsS --retry 120 --retry-all-errors --retry-delay 1 --cacert "$APIM_INGRESS_HTTP2_CA" --http2 \
    "${pair[@]}" "$APIM_FIXED_INGRESS/readyz" >/dev/null
  if curl -fsS --cacert "$APIM_INGRESS_HTTP2_CA" --http2 "$APIM_FIXED_INGRESS/readyz" >/dev/null 2>&1; then return 1; fi
  if curl -fsS --cacert "$APIM_INGRESS_HTTP2_CA" --http2 --cert "$dir/pki/wrong-client.pem" \
    --key "$dir/pki/wrong-client.key" "$APIM_FIXED_INGRESS/readyz" >/dev/null 2>&1; then return 1; fi
  printf '{"verifiedClient":true,"missingClientRejected":true,"untrustedClientRejected":true}\n' \
    > "$out/gateway-four-vcpu-direct-mtls.json"
  return
fi

for allocation in ${APIM_FOUR_VCPU_ALLOCATIONS:-shared split13 split22}; do
  case "$allocation" in
    shared) gateway_cpus=$vm_cpus; nginx_cpus=$vm_cpus; nginx_workers=2 ;;
    split13) gateway_cpus=2,4,6; nginx_cpus=0; nginx_workers=1 ;;
    split22) gateway_cpus=4,6; nginx_cpus=0,2; nginx_workers=2 ;;
    *) exit 2 ;;
  esac
  docker update --cpuset-cpus "$gateway_cpus" "$prefix-strict" >/dev/null
  start_proxy "$nginx_cpus" "$nginx_workers"
  cp "$cfg" "$out/gateway-four-vcpu-$allocation.conf"
  printf '%s gateway_cpus=%s nginx_cpus=%s\n' "$allocation" "$gateway_cpus" "$nginx_cpus"
  run_step "$allocation-smoke" 24 3 smoke
  for rate in ${APIM_FOUR_VCPU_RATES:-220 330 438}; do
    run_step "$allocation-blocking-$rate" "$rate" "${APIM_FOUR_VCPU_SECONDS:-60}"
  done
  docker rm -f "$proxy" >/dev/null
done
