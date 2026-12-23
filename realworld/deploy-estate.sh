#!/usr/bin/env bash
# The real-world estate on one host: control plane, six gateway replicas across three
# environments and two gateways, NGINX TLS on :443, the edge gateway's own TLS on :8443, and three
# origins. Host networking throughout — the test VMs' podman uses CNI without a DNS plugin, so
# names would not resolve between containers, and loopback ports are what a single-host lab is.
#
#   sudo bash /opt/rw/repo/realworld/deploy-estate.sh up        # everything, idempotent
#   sudo bash /opt/rw/repo/realworld/deploy-estate.sh gateways [name]  # recreate the replicas, or one
#   sudo bash /opt/rw/repo/realworld/deploy-estate.sh status
#   sudo bash /opt/rw/repo/realworld/deploy-estate.sh down      # containers; state volumes kept
#   sudo bash /opt/rw/repo/realworld/deploy-estate.sh wipe      # and the state
#   sudo bash /opt/rw/repo/realworld/deploy-estate.sh run <bun args…>   # the harness, beside it
#
# Expects /opt/rw/repo/{realworld,shared} (the harness and what it imports) and /opt/rw/pki (from
# realworld/pki.sh). CP_IMAGE / GW_IMAGE override the images, e.g. a locally built candidate.
# RW_ORIGIN_REMOTE (with RW_ORIGIN_REMOTE_NAME, the origin's RW_ORIGIN_NAME) points the remote
# profiles at an origin on another host, e.g. https://alpha.northeurope.cloudapp.azure.com:8443.
# EDGE_CLIENT_CA=1 verifies client certificates on the edge listener (EDGE_CLIENT_CERT=optional by
# default, so key-only callers still connect). The edge's TLS groups are the `tlsKeyExchange`
# gateway setting, set through the management API: `run realworld/gw.ts kx <policy>`.
#
# A full round, after `up`:
#   run realworld/estate.ts setup | publish | subscribe   (RW_FEATURES=mcp-from-rest where supported)
#   run realworld/gw.ts verify                            gateway management, TLS, mTLS, telemetry
#   run realworld/combos.ts                               every pair of policy units; limits; a global rule
#   bash realworld/tls-check.sh (on the host, not `run`)  key exchange incl. X25519MLKEM768, per policy
#   RW_RPS=100 RW_DURATION_SEC=300 run realworld/load.ts [--churn]
#   run realworld/tidy.ts                                 what a failed publish left behind
set -euo pipefail
RW=/opt/rw
HOST=${RW_HOST:-epsilon.northeurope.cloudapp.azure.com}
CP_IMAGE=${CP_IMAGE:-ghcr.io/zateckar/apim/control-plane:main}
GW_IMAGE=${GW_IMAGE:-ghcr.io/zateckar/apim/data-plane:main}
BUN_IMAGE=docker.io/oven/bun:1.5.0
NGINX_IMAGE=${NGINX_IMAGE:-docker.io/library/nginx:1.30.9-alpine}
# name environment port tls
REPLICAS=("dev-1 dev 18101 0" "dev-2 dev 18102 0" "dev-3 dev 18103 0" "edge-1 dev 8443 1" "test-1 test 18111 0" "prod-1 prod 18121 0")

mkdir -p "$RW/config" "$RW/secrets" "$RW/state"
chmod 700 "$RW/secrets"

# podman run with conmon in its own scope: see the alpha autodeploy note on cgroups.
run() { local name=$1; shift; podman rm -f "$name" >/dev/null 2>&1 || true; podman run -d --name "$name" --network host --restart unless-stopped "$@" >/dev/null; }

wait_ok() {
  local url=$1 what=$2
  for _ in $(seq 1 120); do
    curl -fsk -o /dev/null "$url" && return 0
    sleep 1
  done
  echo "!! $what did not answer $url" >&2
  return 1
}

config() {
  [[ -f $RW/secrets/admin-password ]] || head -c 24 /dev/urandom | base64 | tr -d '/+=' | head -c 28 > "$RW/secrets/admin-password"
  cat > "$RW/config/cp.env" <<EOF
AUTH_PROVIDERS=local
PUBLIC_URL=https://$HOST
PORT=18080
BOOTSTRAP_ADMIN_USERNAME=rwadmin
BOOTSTRAP_ADMIN_PASSWORD=$(cat "$RW/secrets/admin-password")
INTEGRATIONS_FILE=/etc/apim/integrations.json
TARGETS_FILE=/etc/apim/targets.json
DB_PATH=/data/apim.sqlite
KEK_PATH=/data/kek.key
LOGS_PROVIDER=mock
SESSION_IDLE_MIN=480
SESSION_LIFETIME_HOURS=24
EOF
  chmod 600 "$RW/config/cp.env"
  cat > "$RW/config/integrations.json" <<'EOF'
{
  "_comment": "The real-world estate's integrations. Loopback stays reachable because every origin is on this host's loopback; nothing here is a real secret.",
  "denyCidrs": ["169.254.0.0/16"],
  "issuers": {
    "rw": {
      "issuer": "https://rw-issuer.example/",
      "jwksUrl": "http://127.0.0.1:19083/jwks",
      "algorithms": ["ES256"],
      "audienceDefault": ["api://rw"],
      "introspectionUrl": "http://127.0.0.1:19083/introspect",
      "credentialRef": "rw-introspection"
    }
  },
  "sharedSecrets": { "rw-introspection": { "value": "rw-gateway:introspection-secret" } },
  "clientCaBundle": { "description": "The real-world estate CA", "issuers": ["CN=apim realworld CA"] }
}
EOF
  cat > "$RW/config/targets.json" <<EOF
{
  "targets": [
    { "environment": "dev", "adapter": "standalone", "name": "managed", "enforce": true, "paused": false, "publicUrl": "https://$HOST/dev", "label": "NGINX :443",
      "config": { "gatewayUrls": [ { "label": "dev-1", "url": "http://127.0.0.1:18101" }, { "label": "dev-2", "url": "http://127.0.0.1:18102" }, { "label": "dev-3", "url": "http://127.0.0.1:18103" } ] } },
    { "environment": "test", "adapter": "standalone", "name": "managed", "enforce": true, "paused": false, "publicUrl": "https://$HOST/test", "label": "NGINX :443",
      "config": { "gatewayUrls": [ { "label": "test-1", "url": "http://127.0.0.1:18111" } ] } },
    { "environment": "prod", "adapter": "standalone", "name": "managed", "enforce": true, "paused": false, "publicUrl": "https://$HOST/prod", "label": "NGINX :443",
      "config": { "gatewayUrls": [ { "label": "prod-1", "url": "http://127.0.0.1:18121" } ] } }
  ]
}
EOF
  sed -e 's/__TLS_PORT__/18443/' -e 's/__FRONT_PORT__/19085/' "$RW/repo/realworld/origin-nginx.conf" > "$RW/config/origin-nginx.conf"
  cp "$RW/repo/realworld/edge-nginx.conf" "$RW/config/edge-nginx.conf"
}

origins() {
  run rw-origin-a -v "$RW/repo:/repo:ro" -v "$RW/pki:/pki:ro" -w /repo \
    -e RW_HTTP_PORT=19083 -e RW_FRONT_PORT=19085 -e RW_BIND=127.0.0.1 -e RW_ORIGIN_NAME=rw-origin-a -e RW_TLS_DIR=/pki \
    "$BUN_IMAGE" bun realworld/origin.ts
  run rw-origin-b -v "$RW/repo:/repo:ro" -v "$RW/pki:/pki:ro" -w /repo \
    -e RW_HTTP_PORT=19084 -e RW_BIND=127.0.0.1 -e RW_ORIGIN_NAME=rw-origin-b -e RW_TLS_DIR=/pki \
    "$BUN_IMAGE" bun realworld/origin.ts
  run rw-origin-a-tls -v "$RW/config/origin-nginx.conf:/etc/nginx/nginx.conf:ro" -v "$RW/pki:/pki:ro" "$NGINX_IMAGE"
  wait_ok http://127.0.0.1:19083/healthz "origin a"
  wait_ok http://127.0.0.1:19084/healthz "origin b"
  wait_ok https://127.0.0.1:18443/healthz "origin a TLS"
}

# A candidate image was built elsewhere and `podman load`ed here; there is no registry to pull from.
pull() {
  if podman image exists "$1" && [[ $1 != ghcr.io/* ]]; then return; fi
  podman pull -q "$1" >/dev/null
}

control_plane() {
  pull "$CP_IMAGE"
  # The image default checks :8080. This host-network estate uses :18080.
  run rw-cp --env-file "$RW/config/cp.env" -v rw-cp-data:/data -v "$RW/config:/etc/apim:ro" \
    --health-cmd "curl -fsS -o /dev/null http://127.0.0.1:18080/readyz" \
    --health-interval 15s --health-timeout 3s --health-start-period 20s "$CP_IMAGE"
  wait_ok http://127.0.0.1:18080/readyz "control plane"
}

harness() {
  podman run --rm --network host -v "$RW/repo:/repo" -v "$RW/state:/state" -v "$RW/pki:/pki:ro" -v "$RW/secrets:/secrets" -w /repo \
    -e RW_STATE=/state/rw-state.json -e RW_PKI=/pki -e RW_CA_FILE=/pki/ca.pem -e RW_SECRETS=/secrets \
    -e RW_ADMIN_PASSWORD_FILE=/secrets/admin-password -e RW_PUBLIC_URL="https://$HOST" -e RW_CP_URL=https://localhost \
    -e RW_GATEWAY_URL=https://localhost/dev -e RW_EDGE_URL=https://localhost:8443 -e RW_EDGE_PUBLIC_URL="https://$HOST:8443" \
    -e RW_ORIGIN_A=http://127.0.0.1:19083 -e RW_ORIGIN_B=http://127.0.0.1:19084 -e RW_ORIGIN_A_TLS=https://127.0.0.1:18443 \
    -e RW_ORIGIN_DEAD=http://127.0.0.1:19099 -e RW_ORIGIN_AUDIT_URL=http://127.0.0.1:19083 \
    -e RW_ORIGIN_REMOTE="${RW_ORIGIN_REMOTE:-https://127.0.0.1:18443}" -e RW_ORIGIN_REMOTE_NAME="${RW_ORIGIN_REMOTE_NAME:-rw-origin-a}" \
    $(env | grep -E '^RW_(RPS|DURATION_SEC|MAX_IN_FLIGHT|COUNT|WORKERS|CHURN_[A-Z_]+|COMBOS_[A-Z_]+|KEEP|RUN_ID|REPORT|LOAD_ENV|FEATURES|GATEWAY_URL|REPLICA_URL)=' | sed 's/^/-e /') \
    "$BUN_IMAGE" bun "$@"
}

# Wait until the active NGINX workers have loaded this membership.
wait_membership() {
  local port=$1 state=$2
  for _ in $(seq 1 45); do
    if podman exec rw-edge-nginx grep -Fq "server 127.0.0.1:$port$state;" /tmp/apim-edge/observed 2>/dev/null; then return 0; fi
    sleep 1
  done
  echo "!! edge did not confirm membership for $port" >&2
  return 1
}

gateways() {
  local only=${1:-}
  pull "$GW_IMAGE"
  for spec in "${REPLICAS[@]}"; do
    read -r name environment port tls <<<"$spec"
    [[ -n $only && $name != "$only" ]] && continue
    if [[ ! -s $RW/secrets/$name ]]; then echo "!! no token for $name; run provision" >&2; return 1; fi
    # The image runs as an unprivileged user and the harness wrote the token as root. A lab
    # shortcut: the directory above is 0700, so the file being world-readable exposes nothing.
    chmod 644 "$RW/secrets/$name"
    local extra=()
    if [[ $tls == 1 ]]; then
      extra=(-v "$RW/pki:/pki:ro" -e DP_TLS_CERT_FILE=/pki/gateway.pem -e DP_TLS_KEY_FILE=/pki/gateway.key -e DP_BIND_IP=0.0.0.0)
      # The image probe speaks HTTP. The edge listens for TLS and the lab certificate covers localhost.
      extra+=(--health-cmd "curl -fsS --cacert /pki/ca.pem -o /dev/null https://localhost:$port/readyz"
        --health-interval 15s --health-timeout 3s --health-start-period 15s)
      # optional: the handshake asks for a certificate and lets a caller without one through, so
      # one listener serves both the mTLS route and the key-only ones (data-plane direct TLS).
      [[ -n ${EDGE_CLIENT_CA:-} ]] && extra+=(-e DP_TLS_CLIENT_CA_FILE=/pki/ca.pem -e DP_TLS_CLIENT_CERT="${EDGE_CLIENT_CERT:-optional}")
    else
      extra=(-e DP_BIND_IP=127.0.0.1 -e TRUSTED_PROXY_CIDRS=127.0.0.1/32)
    fi
    local marker="$RW/state/drain/$port" owned=0
    if podman container exists "rw-gw-$name"; then
      if [[ $tls == 0 ]]; then
        mkdir -p "$RW/state/drain"
        if (set -o noclobber; echo "$" > "$marker") 2>/dev/null; then owned=1; fi
        wait_membership "$port" " down" || return 1
        # Removing the upstream stops new admissions. SIGTERM also closes established
        # streams and stops the poller, so wait for work and reports before sending it.
        local running
        running=$(podman inspect --format '{{.State.Running}}' "rw-gw-$name") || return 1
        if [[ $running == true ]]; then
          harness realworld/wait-drained.ts "$environment" "$name" "$port" || return 1
        fi
      fi
      podman stop -t 255 "rw-gw-$name" >/dev/null
      podman rm "rw-gw-$name" >/dev/null
    fi
    podman run -d --name "rw-gw-$name" --network host --restart unless-stopped --ulimit nofile=65536:65536 \
      -v "$RW/secrets/$name:/run/secrets/gateway-token:ro" -v "rw-gw-$name:/var/lib/apim" \
      -e GATEWAY_MAX_UNCONFIRMED_SEC=120 -e GATEWAY_CP_URL=http://127.0.0.1:18080 -e GATEWAY_TOKEN_FILE=/run/secrets/gateway-token \
      -e GATEWAY_CONFIG_CACHE=/var/lib/apim/gateway-config.json -e GATEWAY_ARTIFACT_CACHE=/var/lib/apim/artifacts \
      -e DP_NAME="$name" -e DP_PORT="$port" -e TOKIO_WORKER_THREADS=1 -e APIM_RUST_REQUIRE_FULL_COVERAGE=1 \
      -e DP_ACCESS_LOG_PATH=/var/lib/apim/access.log \
      "${extra[@]}" "$GW_IMAGE" >/dev/null
    if [[ $tls == 1 ]]; then
      wait_ok "https://127.0.0.1:$port/readyz" "$name"
    else
      wait_ok "http://127.0.0.1:$port/readyz" "$name"
      if [[ $owned == 1 && -f $marker && $(cat "$marker") == "$" ]]; then
        rm -f "$marker"
        wait_membership "$port" "" || return 1
      fi
    fi
  done
}

# Before provisioning: the harness reaches the portal the way its people do, through :443.
front() {
  mkdir -p "$RW/state/drain"
  run rw-edge-nginx -v "$RW/config/edge-nginx.conf:/etc/nginx/edge-template.conf:ro" \
    -v "$RW/repo/config/ingress/server-header.js:/etc/nginx/njs/server-header.js:ro" \
    -v "$RW/repo/realworld/edge-readiness.sh:/edge-readiness.sh:ro" \
    -v "$RW/state/drain:/drain:ro" -v "$RW/pki:/pki:ro" "$NGINX_IMAGE" sh /edge-readiness.sh
  wait_ok https://127.0.0.1/readyz "the portal through NGINX"
}

status() {
  podman ps -a --filter name=rw- --format '{{.Names}}\t{{.Status}}\t{{.Image}}' | sort
  for spec in "${REPLICAS[@]}"; do
    read -r name _ port tls <<<"$spec"
    scheme=http; [[ $tls == 1 ]] && scheme=https
    printf '%-8s readyz %s\n' "$name" "$(curl -sk -o /dev/null -w '%{http_code}' "$scheme://127.0.0.1:$port/readyz")"
  done
  printf 'portal via :443 %s\n' "$(curl -sk -o /dev/null -w '%{http_code}' https://127.0.0.1/readyz)"
}

case ${1:-status} in
  up)
    config; origins; control_plane; front
    harness realworld/gw.ts provision
    gateways; sleep 5; status ;;
  gateways) gateways "${2:-}"; sleep 5; status ;;
  cp) control_plane ;;
  origins) config; origins ;;
  status) status ;;
  run) shift; harness "$@" ;;
  down) podman ps -a --filter name=rw- --format '{{.Names}}' | xargs -r podman rm -f >/dev/null ;;
  wipe)
    podman ps -a --filter name=rw- --format '{{.Names}}' | xargs -r podman rm -f >/dev/null
    podman volume ls --format '{{.Name}}' | grep '^rw-' | xargs -r podman volume rm >/dev/null
    # `.current` is the password the old database's admin changed to; a new database starts again
    # from the bootstrap one.
    rm -f "$RW"/secrets/{dev,edge,test,prod}-* "$RW/secrets/admin-password.current" "$RW/state/rw-state.json" ;;
  *) echo "usage: $0 up|gateways|cp|origins|status|run|down|wipe" >&2; exit 2 ;;
esac
