#!/usr/bin/env bash
# The real-world estate on the published compose deployment (README.md, "Compose, on a clean machine"): this
# writes the .env, the certificates and the two mounted files a deployment needs, adds the origins to the same
# network, and starts everything. Run from a clone, as root. Docker, or podman through its API socket
# (DOCKER_HOST=unix:///run/podman/podman.sock).
#
#   bash realworld/compose-estate.sh portal            the control plane, gateway dev-1, the ingress, the origins
#   bash realworld/compose-estate.sh gateways          this host's gateways and origins beside a portal elsewhere:
#                                                      GATEWAY_CP_URL, RW_GATEWAYS="dev-2 test-1 prod-1", and
#                                                      .secrets/rw/pki and .secrets/<gateway> copied from there
#   bash realworld/compose-estate.sh run <bun args…>   the harness, on the deployment's network
#   bash realworld/compose-estate.sh compose <args…>   docker compose with the portal project's files
#
# On a host of gateways one NGINX on RW_PORT answers /<gateway name without its number>/ for test and prod, /dev-2/ as
# is, and /origins/a|b/ for the driver's audits and outages: RW_GATEWAY_URL=<alpha>,<epsilon>/dev-2,
# RW_GATEWAY_BASE=<epsilon>, RW_ORIGIN_PEERS=<epsilon>/origins.
#
# PORTAL_HOST, API_HOST  the two names of the ingress; RW_PORT the port it is published on
# INGRESS_BIND_ADDRESS   the host's own address where podman's netavark is older than 1.5: it takes 0.0.0.0 literally
# RW_EDGE_HOST           the name of the second host, for the certificate
# RW_CPUS                the CPUs the ingress and gateway share; everything else is kept off them (RW_REST_CPUS)
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
PORTAL_HOST=${PORTAL_HOST:-portal.rw.test}
API_HOST=${API_HOST:-api.rw.test}
RW_PORT=${RW_PORT:-443}
lab=$PWD/.secrets/rw
mkdir -p "$lab/config" "$lab/pki" "$lab/tls"
chmod 700 .secrets
port=$([[ $RW_PORT == 443 ]] || echo ":$RW_PORT")
files=(-f docker-compose.control-plane.yml -f docker-compose.data-plane.yml -f docker-compose.ingress.yml -f "$lab/estate.yml")

secret() { [[ -s $lab/$1 ]] || head -c 24 /dev/urandom | base64 | tr -d '/+=' | head -c 28 >"$lab/$1"; cat "$lab/$1"; }
cpus() { [[ -z ${1:-} ]] || echo "    cpuset: \"$1\""; }

bundle() { cat /etc/ssl/certs/ca-certificates.crt "$lab/pki/ca.pem" >"$lab/ca-bundle.crt"; chmod 644 "$lab/ca-bundle.crt"; }

settings() {
  [[ -f $lab/pki/gateway.pem ]] || CA_DAYS=${CA_DAYS:-365} DAYS=${DAYS:-364} \
    bash realworld/pki.sh "$lab/pki" rw-origin-a "$API_HOST,DNS:$PORTAL_HOST${RW_EDGE_HOST:+,DNS:$RW_EDGE_HOST}" >/dev/null
  cat "$lab/pki/gateway.pem" "$lab/pki/ca.pem" >"$lab/tls/tls.crt"
  cp "$lab/pki/gateway.key" "$lab/tls/tls.key"
  bundle
  cat >"$lab/config/integrations.json" <<'EOF'
{
  "denyCidrs": ["0.0.0.0/8", "127.0.0.0/8", "169.254.0.0/16"],
  "issuers": { "rw": {
    "issuer": "https://rw-issuer.example/", "jwksUrl": "https://rw-origin-a:8443/jwks", "algorithms": ["ES256"],
    "audienceDefault": ["api://rw"], "introspectionUrl": "https://rw-origin-a:8443/introspect", "credentialRef": "rw-introspection" } },
  "sharedSecrets": { "rw-introspection": { "value": "rw-gateway:introspection-secret" } },
  "clientCaBundle": { "description": "The real-world estate CA", "issuers": ["CN=apim realworld CA"] }
}
EOF
  local target='{ "environment": "%s", "adapter": "standalone", "name": "managed", "enforce": true, "paused": false, "publicUrl": "%s", "config": { "gatewayUrls": [%s] } }'
  printf "{ \"targets\": [ $target, $target, $target ] }\n" dev "https://$API_HOST$port" '{ "label": "dev-1", "url": "http://gateway:8081" }' \
    test "https://test.$API_HOST" '' prod "https://prod.$API_HOST" '' >"$lab/config/targets.json"
  cat >.env <<EOF
APIM_VERSION=${APIM_VERSION:-main}
APIM_CONFIG_DIR=$lab/config
AUTH_PROVIDERS=local
BOOTSTRAP_ADMIN_USERNAME=rwadmin
BOOTSTRAP_ADMIN_PASSWORD=$(secret admin-password)
PUBLIC_URL=https://$PORTAL_HOST$port
INGRESS_PORTAL_HOST=$PORTAL_HOST
INGRESS_GATEWAY_HOST=$API_HOST
INGRESS_PORT=$RW_PORT
INGRESS_BIND_ADDRESS=${INGRESS_BIND_ADDRESS:-0.0.0.0}
INGRESS_TLS_DIR=$lab/tls
TRUSTED_PROXY_CIDRS=172.30.250.2/32
GATEWAY_CP_URL=http://control-plane:8080
CP_PORT=${CP_PORT:-8080}
DP_PORT=${DP_PORT:-8081}
DP_NAME=dev-1
GATEWAY_TOKEN_PATH=$PWD/.secrets/dev-1
TOKIO_WORKER_THREADS=${TOKIO_WORKER_THREADS:-}
SESSION_IDLE_MIN=480
SESSION_LIFETIME_HOURS=24
BACKUP_DIR=${BACKUP_DIR:-}
BACKUP_INTERVAL_SEC=${BACKUP_INTERVAL_SEC:-3600}
BACKUP_KEEP=${BACKUP_KEEP:-4}
EOF
  chmod 600 .env
  overlay
}

origins() {
  sed -e 's/__TLS_PORT__/8443/' -e 's/__FRONT_PORT__/19085/' realworld/origin-nginx.conf >"$lab/origin-nginx.conf"
  local origin="    image: docker.io/oven/bun:1.5.0
    restart: unless-stopped
    working_dir: /repo
    command: bun realworld/origin.ts
    volumes: [\"$PWD:/repo:ro\", \"$lab/pki:/pki:ro\"]
    networks: [apim]"
  cat <<EOF
  rw-origin-a:
$origin
$(cpus "${RW_REST_CPUS:-}")
    environment: { RW_HTTP_PORT: "19083", RW_FRONT_PORT: "19085", RW_ORIGIN_NAME: rw-origin-a, RW_TLS_DIR: /pki }
  rw-origin-a-tls:
    image: docker.io/library/nginx:1.30.9-alpine
    restart: unless-stopped
    network_mode: service:rw-origin-a
    volumes: ["$lab/origin-nginx.conf:/etc/nginx/nginx.conf:ro", "$lab/pki:/pki:ro"]
$(cpus "${RW_REST_CPUS:-}")
  rw-origin-bulk:
${origin/origin.ts/bulk.ts}
$(cpus "${RW_REST_CPUS:-}")
    environment: { RW_BULK_PROCESSES: "${RW_BULK_PROCESSES:-4}" }
  rw-origin-b:
$origin
$(cpus "${RW_REST_CPUS:-}")
    environment: { RW_HTTP_PORT: "19083", RW_ORIGIN_NAME: rw-origin-b, RW_TLS_DIR: /pki }
EOF
}

# The CA for both planes, the ingress's names inside the network, and the origins.
overlay() {
  cat >"$lab/estate.yml" <<EOF
services:
  control-plane:
    volumes: ["$lab/ca-bundle.crt:/etc/ssl/certs/ca-certificates.crt:ro"]
$(cpus "${RW_REST_CPUS:-}")
  gateway:
    volumes: ["$lab/ca-bundle.crt:/etc/ssl/certs/ca-certificates.crt:ro"]
    logging: { driver: json-file, options: { max-size: 20m, max-file: "3" } }
$(cpus "${RW_CPUS:-}")
  ingress:
    networks: { apim: { aliases: ["$PORTAL_HOST", "$API_HOST"] } }
$(cpus "${RW_CPUS:-}")
$(origins)
EOF
}

# The gateways of a second host, in one project, from the deployment's own compose file.
gateways() {
  bundle
  cat "$lab/pki/gateway.pem" "$lab/pki/ca.pem" >"$lab/tls/tls.crt"
  cp "$lab/pki/gateway.key" "$lab/tls/tls.key"
  local name locations="" services="" volumes=""
  for name in $RW_GATEWAYS; do
    chown 1000 ".secrets/$name"; chmod 600 ".secrets/$name"
    volumes+="  state-$name:"$'\n'
    services+="  $name:
    extends: { file: $PWD/docker-compose.data-plane.yml, service: gateway }
    ports: !override []
    environment: { DP_NAME: $name }
    volumes:
      - state-$name:/var/lib/apim
      - $PWD/.secrets/$name:/run/secrets/gateway-token:ro
      - $lab/ca-bundle.crt:/etc/ssl/certs/ca-certificates.crt:ro
    logging: { driver: json-file, options: { max-size: 10m, max-file: \"2\" } }"$'\n'
    local path=$name; [[ $name == dev-* ]] || path=${name%%-*}
    locations+="    location /$path/ { js_header_filter server_header.name; set \$to http://$name:8081; rewrite ^/$path(/.*)\$ \$1 break; proxy_pass \$to; }"$'\n'
  done
  cat >"$lab/edge.conf" <<EOF
load_module modules/ngx_http_js_module.so;
worker_processes 2;
events { worker_connections 4096; }
http {
  access_log off;
  # "Server: APIM", as config/ingress/nginx.conf.template has it.
  server_tokens off;
  js_path /etc/nginx/njs/;
  js_import server_header from server-header.js;
  resolver \${NGINX_LOCAL_RESOLVERS} valid=5s ipv6=off;
  map \$http_upgrade \$connection_upgrade { default upgrade; '' ''; }
  server {
    listen 443 ssl;
    http2 on;
    ssl_certificate /tls/tls.crt;
    ssl_certificate_key /tls/tls.key;
    client_max_body_size 128m;
    proxy_http_version 1.1;
    proxy_set_header Host \$http_host;
    proxy_set_header Upgrade \$http_upgrade;
    proxy_set_header Connection \$connection_upgrade;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_next_upstream off;
    proxy_read_timeout 300s;
    error_page 400 404 405 413 414 494 497 500 501 502 503 504 505 /.ingress-refusal;
    location = /.ingress-refusal { internal; client_max_body_size 0; js_header_filter server_header.name; default_type application/problem+json; return 400 '{"type":"about:blank","title":"Request Refused","status":\$status}'; }
$locations    location /origins/a/ { js_header_filter server_header.name; set \$to http://rw-origin-a:19083; rewrite ^/origins/a(/.*)\$ \$1 break; proxy_pass \$to; }
    location /origins/b/ { js_header_filter server_header.name; set \$to http://rw-origin-b:19083; rewrite ^/origins/b(/.*)\$ \$1 break; proxy_pass \$to; }
  }
}
EOF
  cat >"$lab/gateways.yml" <<EOF
name: apim
services:
$services  edge:
    image: docker.io/library/nginx:1.30.9-alpine
    restart: unless-stopped
    ports: ["${INGRESS_BIND_ADDRESS:-0.0.0.0}:$RW_PORT:443"]
    environment: { NGINX_ENTRYPOINT_LOCAL_RESOLVERS: "1", NGINX_ENVSUBST_OUTPUT_DIR: /etc/nginx, NGINX_ENVSUBST_FILTER: "^NGINX_LOCAL_RESOLVERS\$\$" }
    volumes: ["$lab/edge.conf:/etc/nginx/templates/nginx.conf.template:ro", "$PWD/config/ingress/server-header.js:/etc/nginx/njs/server-header.js:ro", "$lab/tls:/tls:ro"]
    networks: [apim]
$(origins)
networks: { apim: {} }
volumes:
$volumes
EOF
}

# A token is minted once: the file is what the container reads, as UID 1000.
mint() { # environment name
  [[ -s .secrets/$2 ]] && return
  docker compose "${files[@]}" run --rm --no-deps -T control-plane \
    bun run scripts/mint-instance.ts "$1" "$2" </dev/null >".secrets/$2"
  chown 1000 ".secrets/$2"; chmod 600 ".secrets/$2"
}

# Podman does not replace a container whose network another one shares: the origin's TLS front goes first then.
up() { # compose arguments
  docker compose "$@" up -d --wait && return
  docker compose "$@" rm -sf rw-origin-a-tls
  docker compose "$@" up -d --wait
}

case ${1:-} in
portal)
  settings
  docker compose "${files[@]}" pull -q
  docker compose "${files[@]}" up -d --wait control-plane
  for name in dev-1 ${RW_MINT:-}; do mint "${name%%-*}" "$name"; done
  up "${files[@]}"
  docker compose "${files[@]}" ps --format '{{.Service}} {{.Image}} {{.Status}}' ;;
gateways)
  : "${GATEWAY_CP_URL:?the address of the portal}" "${RW_GATEWAYS:?the gateways of this host}"
  printf 'APIM_VERSION=%s\nGATEWAY_CP_URL=%s\nTOKIO_WORKER_THREADS=%s\n' "${APIM_VERSION:-main}" "$GATEWAY_CP_URL" "${TOKIO_WORKER_THREADS:-}" >.env
  gateways
  docker compose -f "$lab/gateways.yml" --project-directory . pull -q
  up -f "$lab/gateways.yml" --project-directory .
  docker compose -f "$lab/gateways.yml" --project-directory . ps --format '{{.Service}} {{.Image}} {{.Status}}' ;;
compose) shift; docker compose "${files[@]}" "$@" ;;
run)
  shift
  # shellcheck disable=SC2046
  docker run --rm ${RW_RUN_ARGS:-} --network apim_apim -v "$PWD:/repo:ro" -v "$lab:/rw" -w /repo \
    -e RW_STATE=/rw/state.json -e RW_REPORT=/rw/load-report.json -e RW_PKI=/rw/pki -e RW_CA_FILE=/rw/pki/ca.pem -e RW_ADMIN_PASSWORD_FILE=/rw/admin-password \
    -e RW_PUBLIC_URL="https://$PORTAL_HOST$port" -e RW_CP_URL="https://$PORTAL_HOST" \
    $(env | grep -E '^RW_[A-Z_]+=' | grep -vE '^RW_(RUN_ARGS|CPUS|REST_CPUS|PORT|MINT|GATEWAYS)=' | sed 's/^/-e /') \
    -e RW_GATEWAY_URL="${RW_GATEWAY_URL:-https://$API_HOST}" docker.io/oven/bun:1.5.0 bun "$@" ;;
*) sed -n '2,25p' "$0"; exit 2 ;;
esac
