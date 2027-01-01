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
#   bash realworld/compose-estate.sh edge              writes that host's files again and has its NGINX read them: no container is
#                                                      replaced, as podman replaces every one of them at each `gateways`
#   bash realworld/compose-estate.sh console           replaces the console's container and no other
#   bash realworld/compose-estate.sh servers           replaces the backends of realworld/servers.ts and no other container
#   bash realworld/compose-estate.sh browser           the browser the driver works the portal's screens with (screens.ts), on the
#                                                      deployment's network; one that runs the version package.json names is left alone
#   bash realworld/compose-estate.sh run <bun args…>   the harness, on the deployment's network; with RW_BROWSER=ws://rw-browser:3000/,
#                                                      RW_PLAYWRIGHT=/rw/browser/node_modules/playwright-core and RW_PICTURES=/rw/pictures
#                                                      its churn also makes its changes by hand, at the portal's screens
#   bash realworld/compose-estate.sh compose <args…>   docker compose with the portal project's files
#
# On a host of gateways one NGINX on RW_PORT answers /<gateway name without its number>/ for test and prod, /dev-2/ as
# is, and /origins/a|b|bulk/ for the gateways of the other hosts and the driver's audits and outages: RW_GATEWAY_URL=<alpha>,<epsilon>/dev-2,
# RW_GATEWAY_BASE=<epsilon>, RW_ORIGIN_PEERS=<epsilon>/origins.
#
# That NGINX also asks for client certificates and refuses revoked ones, as data-plane/README.md describes. With
# RW_TLS_GATEWAY=dev-3 one more dev gateway answers on RW_TLS_PORT with its own TLS 1.3 listener, no proxy before it;
# the driver is then given RW_TLS_URL=https://<epsilon>:<that port>. Its token is minted by the portal's host too.
#
# PORTAL_HOST, API_HOST  the two names of the ingress; RW_PORT the port it is published on
# INGRESS_BIND_ADDRESS   the host's own address where podman's netavark is older than 1.5: it takes 0.0.0.0 literally
# RW_EDGE_HOST           the name of the second host, for the certificate
# RW_PROJECT, RW_HOSTS   where both halves run on one machine: the second project's name, and "<portal>:host-gateway"
# RW_GUEST=1             a host that belongs to another application: the second half's containers get about half a CPU and
#                        1 GB between them, yield the CPU to anything else, and are the first to go when memory is short.
#                        RW_GUEST=wide: they still yield and go first, but take what CPU is free and four times the memory
# RW_CONSOLE=1           this host of gateways also shows the soak, at /console/ (console/server.ts): .secrets/rw/console/console.json
#                        names the machines; the user is "soak", the password in .secrets/rw/console-password
# RW_SERVERS             which backends of realworld/servers.ts this host has, each on a port of its own from 20001: "speakers" is NGINX,
#                        "speakers misfits" also those that hang and break; the certificates are pki-servers.sh's, in .secrets/rw/pki/servers
# RW_ORIGIN_PORT         the portal's host has backends for the others too: its origins answer on this port at /origins/. The portal takes no
#                        backend at its own name, and inside its network that name is the ingress, so RW_ORIGIN_PEERS has the host's address,
#                        and RW_ORIGIN_AUDIT_URL the same peer's /a. RW_ORIGIN_OWN says how many peers, from the first, are no guests; one there twice takes twice as much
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

# What one container may take on a host that is somebody else's: CPUs, and megabytes with no swap on top. Each has
# what it was seen to need at its peak, and some: rw-origin-a takes the large bodies, and 128 MB killed it (2026-12-27).
cap() {
  [[ -n ${RW_GUEST:-} ]] || return 0
  local mb=$2
  if [[ $RW_GUEST == wide ]]; then mb=$((mb * 4)); else printf '    cpus: %s\n' "$1"; fi
  printf '    cpu_shares: 64\n    mem_limit: %sm\n    memswap_limit: %sm\n    oom_score_adj: 900\n' "$mb" "$mb"
}
# How many calls an origin remembers for the exactly-once check, twice over (origin.ts): 250,000 take 300 MB, and a guest's was killed for it
# every three hours (2026-12-28). A driver asks within its window of five minutes, so this is enough for 50 calls a second, wide for 200.
seen() { [[ -z ${RW_GUEST:-} ]] || if [[ $RW_GUEST == wide ]]; then echo ', RW_SEEN: "80000"'; else echo ', RW_SEEN: "20000"'; fi; }
quiet() { [[ -z ${RW_GUEST:-} ]] || echo '    logging: { driver: json-file, options: { max-size: 5m, max-file: "2" } }'; }

# The certificates of the edge cases, and the CRL: where the CA's key is; elsewhere they are copied with the rest.
extra_pki() { [[ -f $lab/pki/clients-crl.conf ]] || bash realworld/pki-extra.sh "$lab/pki"; }
bundle() { cat /etc/ssl/certs/ca-certificates.crt "$lab/pki/ca.pem" >"$lab/ca-bundle.crt"; chmod 644 "$lab/ca-bundle.crt"; }

settings() {
  [[ -f $lab/pki/gateway.pem ]] || CA_DAYS=${CA_DAYS:-365} DAYS=${DAYS:-364} \
    bash realworld/pki.sh "$lab/pki" rw-origin-a "$API_HOST,DNS:$PORTAL_HOST${RW_EDGE_HOST:+,DNS:$RW_EDGE_HOST}" >/dev/null
  cat "$lab/pki/gateway.pem" "$lab/pki/ca.pem" >"$lab/tls/tls.crt"
  cp "$lab/pki/gateway.key" "$lab/tls/tls.key"
  extra_pki
  bundle
  cat >"$lab/config/integrations.json" <<'EOF'
{
  "denyCidrs": ["0.0.0.0/8", "127.0.0.0/8", "169.254.0.0/16"],
  "issuers": { "rw": {
    "issuer": "https://rw-issuer.example/", "jwksUrl": "https://rw-origin-a:8443/jwks", "algorithms": ["ES256"],
    "audienceDefault": ["api://rw"], "introspectionUrl": "https://rw-origin-a:8443/introspect", "credentialRef": "rw-introspection" } },
  "tokenProviders": { "rw-backend": { "tokenUrl": "https://rw-origin-a:8443/oauth-token", "credentialRef": "rw-token-client", "grant": "client_credentials", "skewSec": 10 } },
  "hmacSchemes": { "rw-hmac": { "appIdRef": "rw-hmac-app", "appKeyRef": "rw-hmac-key" } },
  "sharedSecrets": { "rw-introspection": { "value": "rw-gateway:introspection-secret" }, "rw-token-client": { "value": "rw-client:rw-client-secret" },
    "rw-hmac-app": { "value": "rwapp" }, "rw-hmac-key": { "value": "cmVhbC13b3JsZC1zaWduaW5nLWtleQ==" } },
  "clientCaBundle": { "description": "The real-world estate CA", "issuers": ["CN=apim realworld CA"] }
}
EOF
  local target='{ "environment": "%s", "adapter": "standalone", "name": "managed", "enforce": true, "paused": false, "publicUrl": "%s", "config": { "gatewayUrls": [%s] } }'
  # Of test and prod where their gateways are, if that is known: the portal refuses a Kafka proxy at a name that does not resolve.
  printf "{ \"targets\": [ $target, $target, $target ] }\n" dev "https://$API_HOST$port" '{ "label": "dev-1", "url": "http://gateway:8081" }' \
    test "${RW_GATEWAY_BASE:-https://test.$API_HOST}${RW_GATEWAY_BASE:+/test}" '' prod "${RW_GATEWAY_BASE:-https://prod.$API_HOST}${RW_GATEWAY_BASE:+/prod}" '' >"$lab/config/targets.json"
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
  cp realworld/origin-tls-nginx.conf "$lab/origin-tls-nginx.conf"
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
$(cap 0.08 256)
$(quiet)
    environment: { RW_HTTP_PORT: "19083", RW_FRONT_PORT: "19085", RW_MORE: "1", RW_ORIGIN_NAME: rw-origin-a, RW_TLS_DIR: /pki$(seen) }
  rw-origin-a-tls:
    image: docker.io/library/nginx:1.30.9-alpine
    restart: unless-stopped
    network_mode: service:rw-origin-a
    # An origin that ends by itself comes back with a new network, and this one stays in the dead one: every TLS backend and every token
    # check of that host failed for fourteen hours (2026-12-28). So it ends as well when its origin has not answered for ten seconds.
    command: ["sh", "-c", "nginx -g 'daemon off;' & trap 'nginx -s quit; exit 0' TERM QUIT INT; n=0; while [ \$\$n -lt 5 ]; do sleep 2; if nc -z -w 1 127.0.0.1 19083; then n=0; else n=\$\$((n+1)); fi; done; exit 1"]
    volumes: ["$lab/origin-nginx.conf:/etc/nginx/nginx.conf:ro", "$lab/origin-tls-nginx.conf:/etc/nginx/extra/tls.conf:ro", "$lab/pki:/pki:ro"]
$(cpus "${RW_REST_CPUS:-}")
$(cap 0.04 32)
$(quiet)
  rw-origin-bulk:
${origin/origin.ts/bulk.ts}
$(cpus "${RW_REST_CPUS:-}")
$(cap 0.05 128)
$(quiet)
    environment: { RW_BULK_PROCESSES: "${RW_BULK_PROCESSES:-4}" }
  rw-origin-b:
$origin
$(cpus "${RW_REST_CPUS:-}")
$(cap 0.05 96)
$(quiet)
    environment: { RW_HTTP_PORT: "19083", RW_ORIGIN_NAME: rw-origin-b, RW_TLS_DIR: /pki$(seen) }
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
$(servers_service)
$(front_service)
EOF
}

refused_without() { echo "if (\$ssl_client_verify != SUCCESS) { return 403 '{\"type\":\"about:blank\",\"title\":\"Forbidden\",\"status\":403,\"detail\":\"a certificate of the estate is needed\"}'; }"; }
# The console: a page behind a password, and one address for the report of the host whose ingress has no /live.json.
console_locations() {
  [[ -n ${RW_CONSOLE:-} ]] || return 0
  printf 'soak:%s\n' "$(secret console-password | openssl passwd -apr1 -stdin)" >"$lab/tls/console.htpasswd"
  chmod 600 "$lab/console-password"
  cat <<EOF
    location = /console { return 308 \$scheme://\$http_host/console/; }
    location = /console/report { js_header_filter server_header.name; $(refused_without) set \$to http://rw-console:8090; proxy_pass \$to; }
    location /console/ { js_header_filter server_header.name; auth_basic "Soak test"; auth_basic_user_file /tls/console.htpasswd; set \$to http://rw-console:8090; proxy_pass \$to; }
EOF
}
console_service() {
  [[ -n ${RW_CONSOLE:-} ]] || return 0
  cat <<EOF
  rw-console:
    image: docker.io/oven/bun:1.5.0
    restart: unless-stopped
    working_dir: /repo
    command: bun realworld/console/server.ts
    volumes: ["$PWD/realworld:/repo/realworld:ro", "$PWD/shared:/repo/shared:ro", "$lab/console:/console", "$lab/watch:/watch:ro", "$lab/pki:/pki:ro"]
    environment: { RW_CONSOLE_SETTINGS: /console/console.json, RW_CONSOLE_DB: /console/console.db, RW_CONSOLE_PKI: /pki }
    networks: [apim]
    cpus: 0.3
    mem_limit: 256m
    memswap_limit: 256m
    logging: { driver: json-file, options: { max-size: 5m, max-file: "2" } }
EOF
}

servers_service() {
  [[ -n ${RW_SERVERS:-} ]] || return 0
  docker run --rm -v "$PWD:/repo:ro" -w /repo docker.io/oven/bun:1.5.0 bun realworld/servers.ts nginx >"$lab/servers.conf"
  cat <<EOF
  rw-servers:
    image: docker.io/library/nginx:1.30.9-alpine
    restart: unless-stopped
    ports: ["${INGRESS_BIND_ADDRESS:-0.0.0.0}:20001-20039:20001-20039"]
    volumes: ["$lab/servers.conf:/etc/nginx/nginx.conf:ro", "$lab/pki:/pki:ro"]
    networks: [apim]
$(cap 0.04 32)
$(quiet)
EOF
  [[ $RW_SERVERS == *misfits* ]] || return 0
  cat <<EOF
  rw-misfits:
    image: docker.io/oven/bun:1.5.0
    restart: unless-stopped
    working_dir: /repo
    command: bun realworld/servers.ts misfits
    ports: ["${INGRESS_BIND_ADDRESS:-0.0.0.0}:20101-20115:20101-20115"]
    volumes: ["$PWD:/repo:ro"]
    networks: [apim]
    mem_limit: 128m
    memswap_limit: 128m
    logging: { driver: json-file, options: { max-size: 5m, max-file: "2" } }
EOF
}

# Connections to one container, kept and used again: with a new one for each call a host runs out of ports at 470 calls a
# second, and the NGINX answers 502 (2026-12-27). As config/ingress/nginx.conf.template has it for the gateway.
upstream() { # name port seconds
  echo "  upstream $1 { zone $1 128k; server $1:$2 resolve; keepalive 128; keepalive_timeout ${3}s; }"
}

# The NGINX before a host's gateways and origins, or on the portal's host before its origins alone.
front() { # certificate key locations upstreams
  local one path origins="" upstreams=${4:-}
  for one in a:19083 b:19083 bulk:19084; do
    path=/origins/${one%:*}
    # Bun ends a connection nobody has used for ten seconds.
    upstreams+=$(upstream "rw-origin-${one%:*}" "${one#*:}" 4)$'\n'
    origins+="    location $path/ { js_header_filter server_header.name; rewrite ^$path(/.*)\$ \$1 break; proxy_pass http://rw-origin-${one%:*}; }"$'\n'
  done
  cat <<EOF
load_module modules/ngx_http_js_module.so;
worker_processes 2;
worker_rlimit_nofile 32768;
worker_shutdown_timeout 300s;
events { worker_connections 8192; }
http {
  # "Server: APIM", as config/ingress/nginx.conf.template has it.
  server_tokens off;
  js_path /etc/nginx/njs/;
  js_import server_header from server-header.js;
  # Before any map: it sets the size of their tables.
  include /pki/clients-crl.conf;
  # As config/ingress/nginx.conf.template: a line for what this NGINX answers itself, and no query in any log.
  error_log /dev/null emerg;
  map \$request_uri \$target { default ''; ~^(?<before_query>[^?]*) \$before_query; }
  map "\$status:\$upstream_header_time" \$answered_here { default ''; ~^499: ''; ~^[45][0-9][0-9]:-?\$ 1; }
  log_format answered_here escape=json '{"at":"\$time_iso8601","method":"\$request_method","host":"\$host","path":"\$target","status":\$status,"seconds":\$request_time,"client":"\$remote_addr","upstream":"\$upstream_addr","upstreamStatus":"\$upstream_status","upstreamConnectSeconds":"\$upstream_connect_time"}';
  access_log /dev/stdout answered_here if=\$answered_here;
  resolver \${NGINX_LOCAL_RESOLVERS} valid=5s ipv6=off;
$upstreams  map \$http_upgrade \$connection_upgrade { default upgrade; '' ''; }
  server {
    listen 443 ssl;
$([[ $RW_PORT == 443 ]] || echo "    listen $RW_PORT ssl;   # the same address from inside the network")
    http2 on;
    ssl_certificate $1;
    ssl_certificate_key $2;
    # As config/ingress/nginx.conf.template.
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers ECDHE+AESGCM;
    ssl_conf_command Ciphersuites TLS_AES_256_GCM_SHA384:TLS_AES_128_GCM_SHA256;
    ssl_ecdh_curve X25519MLKEM768:SecP384r1MLKEM1024:SecP256r1MLKEM768:secp384r1:secp521r1;
    # As data-plane/README.md, "Client certificates from several authorities".
    ssl_client_certificate /pki/ca.pem;
    ssl_verify_client optional;
    # What the gateway refuses in a path it has to see.
    merge_slashes off;
    default_type application/problem+json;
    if (\$client_certificate_refused) { return 403 '{"type":"about:blank","title":"Forbidden","status":403,"detail":"the client certificate is revoked"}'; }
    client_max_body_size 128m;
    proxy_http_version 1.1;
    proxy_set_header Host \$http_host;
    proxy_set_header Upgrade \$http_upgrade;
    proxy_set_header Connection \$connection_upgrade;
    proxy_set_header Forwarded "";
    proxy_set_header X-Forwarded-Host \$http_host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Client-Cert-Subject-DN \$ssl_client_s_dn;
    proxy_set_header X-Client-Cert-Issuer-DN \$ssl_client_i_dn;
    proxy_set_header X-Client-Cert-Verify \$ssl_client_verify;
    proxy_set_header X-Client-Cert-Fingerprint \$ssl_client_fingerprint;
    proxy_set_header X-Client-Cert-San "";
    proxy_buffer_size 64k;
    proxy_buffers 32 64k;
    proxy_busy_buffers_size 256k;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_next_upstream off;
    proxy_read_timeout 300s;
    error_page 400 404 405 413 414 494 495 496 497 500 501 502 503 504 505 /.ingress-refusal;
    location = /.ingress-refusal { internal; client_max_body_size 0; js_header_filter server_header.name; default_type application/problem+json; return 400 '{"type":"about:blank","title":"Request Refused","status":\$status}'; }
$3$origins  }
}
EOF
}

# The origins of the portal's own host for the gateways of the others, on a port of their own: the ingress has the other one.
front_service() {
  [[ -n ${RW_ORIGIN_PORT:-} ]] || return 0
  front /pki/servers/ec.pem /pki/servers/ec.key "" >"$lab/front.conf"
  cat <<EOF
  rw-origin-front:
    image: docker.io/library/nginx:1.30.9-alpine
    restart: unless-stopped
    ports: ["${INGRESS_BIND_ADDRESS:-0.0.0.0}:$RW_ORIGIN_PORT:443"]
    environment: { NGINX_ENTRYPOINT_LOCAL_RESOLVERS: "1", NGINX_ENVSUBST_OUTPUT_DIR: /etc/nginx, NGINX_ENVSUBST_FILTER: "^NGINX_LOCAL_RESOLVERS\$\$" }
    volumes: ["$lab/front.conf:/etc/nginx/templates/nginx.conf.template:ro", "$PWD/config/ingress/server-header.js:/etc/nginx/njs/server-header.js:ro", "$lab/pki:/pki:ro"]
    networks: [apim]
$(cpus "${RW_REST_CPUS:-}")
EOF
}

# The gateways of a second host, in one project, from the deployment's own compose file.
gateways() {
  extra_pki
  bundle
  cat "$lab/pki/gateway.pem" "$lab/pki/ca.pem" >"$lab/tls/tls.crt"
  cp "$lab/pki/gateway.key" "$lab/tls/tls.key"
  mkdir -p "$lab/watch"
  # What the shipped ingress lets through, from its own file: everything else ends at NGINX here too.
  local known; known=$(sed -n 's/^ *location ~ ^\/(\([a-z|-]*\)\${INGRESS_EXTRA_PATHS}).*/\1/p' config/ingress/nginx.conf.template)
  [[ $known == *"|kafka-proxy" ]] || { echo "config/ingress/nginx.conf.template has no list of paths" >&2; return 1; }
  local name locations="" services="" volumes="" more="" hosts="" upstreams=""
  [[ -z ${RW_HOSTS:-} ]] || hosts="    extra_hosts: [\"$RW_HOSTS\"]"$'\n'
  for name in $RW_GATEWAYS ${RW_TLS_GATEWAY:-}; do
    chown 1000 ".secrets/$name"; chmod 600 ".secrets/$name"
    volumes+="  state-$name:"$'\n'
    more="    ports: !override []
    environment: { DP_NAME: $name }"
    if [[ $name == "${RW_TLS_GATEWAY:-}" ]]; then
      mkdir -p "$lab/gateway-tls"
      cp "$lab/tls/tls.crt" "$lab/tls/tls.key" "$lab/pki/ca.pem" "$lab/gateway-tls/"
      chown -R 1000 "$lab/gateway-tls"; chmod 600 "$lab/gateway-tls/tls.key"
      # The image's own check asks in plain HTTP, and there is nothing else in the image to ask with: soak/watch.py asks from outside.
      # Podman does not read that check from the image, and waits for ever for one that is switched off.
      more="    ports: !override [\"${INGRESS_BIND_ADDRESS:-0.0.0.0}:${RW_TLS_PORT:-443}:8081\"]
    environment: { DP_NAME: $name, DP_TLS_CERT_FILE: /tls/tls.crt, DP_TLS_KEY_FILE: /tls/tls.key, DP_TLS_CLIENT_CA_FILE: /tls/ca.pem, DP_TLS_CLIENT_CERT: optional, TRUSTED_PROXY_CIDRS: \"\" }$(command -v podman >/dev/null || printf '\n    healthcheck: { disable: true }')"
    fi
    services+="  $name:
    extends: { file: $PWD/docker-compose.data-plane.yml, service: gateway }
$more
$(cap 0.20 480)
$hosts    volumes:
      - state-$name:/var/lib/apim
      - $lab/gateway-tls:/tls:ro
      - $PWD/.secrets/$name:/run/secrets/gateway-token:ro
      - $lab/ca-bundle.crt:/etc/ssl/certs/ca-certificates.crt:ro
    logging: { driver: json-file, options: { max-size: 10m, max-file: \"2\" } }"$'\n'
    [[ $name != "${RW_TLS_GATEWAY:-}" ]] || continue
    local path=$name; [[ $name == dev-* ]] || path=${name%%-*}
    locations+="    location ~ ^/$path/($known)(/|\$) { js_header_filter server_header.name; rewrite ^/$path(/.*)\$ \$1 break; proxy_pass http://$name; }"$'\n'
    locations+="    location /$path/ { js_header_filter server_header.name; default_type application/problem+json; return 404 '{\"type\":\"about:blank\",\"title\":\"Not Found\",\"status\":404,\"detail\":\"no published route matches this host and path\",\"requestId\":\"\$request_id\"}'; }"$'\n'
    upstreams+=$(upstream "$name" 8081 5)$'\n'
  done
  front /tls/tls.crt /tls/tls.key "$(
    cat <<EOF
    # What soak/watch.py saw on this host, for soak/status.sh on the other.
    location = /watch.json { js_header_filter server_header.name; default_type application/json; alias /watch/watch.json; }
    # What console/agent.py sees every few seconds, for the console.
    location = /live.json { js_header_filter server_header.name; $(refused_without) default_type application/json; alias /watch/live.json; }
$(console_locations)
$locations
EOF
  )"$'\n' "$upstreams" >"$lab/edge.conf"
  cat >"$lab/gateways.yml" <<EOF
name: ${RW_PROJECT:-apim}
services:
$services  edge:
    image: docker.io/library/nginx:1.30.9-alpine
    restart: unless-stopped
    ports: ["${INGRESS_BIND_ADDRESS:-0.0.0.0}:$RW_PORT:443"]
    environment: { NGINX_ENTRYPOINT_LOCAL_RESOLVERS: "1", NGINX_ENVSUBST_OUTPUT_DIR: /etc/nginx, NGINX_ENVSUBST_FILTER: "^NGINX_LOCAL_RESOLVERS\$\$" }
    volumes: ["$lab/edge.conf:/etc/nginx/templates/nginx.conf.template:ro", "$PWD/config/ingress/server-header.js:/etc/nginx/njs/server-header.js:ro", "$lab/tls:/tls:ro", "$lab/pki:/pki:ro", "$lab/watch:/watch:ro"]
    networks: { apim: { ipv4_address: 172.30.251.2 } }
$(cap 0.08 48)
$(quiet)
$(origins)
$(console_service)
$(servers_service)
networks: { apim: { ipam: { config: [{ subnet: 172.30.251.0/24, ip_range: 172.30.251.128/25 }] } } }
volumes:
$volumes
EOF
}

# A token is minted once: the file is what the container reads, as UID 1000.
mint() { # environment name
  [[ -s .secrets/$2 ]] && return
  docker compose "${files[@]}" run --rm --no-deps -T control-plane \
    mint-instance "$1" "$2" </dev/null >".secrets/$2"
  chown 1000 ".secrets/$2"; chmod 600 ".secrets/$2"
}

# Podman does not replace a container whose network another one shares: the origin's TLS front goes first then.
up() { # compose arguments
  docker compose "$@" up -d --wait && return
  docker compose "$@" rm -sf rw-origin-a-tls
  docker compose "$@" up -d --wait
}

# NGINX's own configuration is made from the mounted template when its container starts, and here once more.
read_edge() {
  docker compose "${second[@]}" exec -T edge sh -c '. /docker-entrypoint.d/15-local-resolvers.envsh; /docker-entrypoint.d/20-envsubst-on-templates.sh >/dev/null 2>&1; nginx -t -q && nginx -s reload' </dev/null
}

case ${1:-} in
portal)
  old=$(md5sum <"$lab/config/integrations.json" 2>/dev/null || true)
  settings
  docker compose "${files[@]}" pull -q
  docker compose "${files[@]}" up -d --wait control-plane
  for name in dev-1 ${RW_MINT:-}; do mint "${name%%-*}" "$name"; done
  up "${files[@]}"
  # The control plane reads the file when it starts.
  [[ -z $old || $old == $(md5sum <"$lab/config/integrations.json") ]] || { docker compose "${files[@]}" restart control-plane; up "${files[@]}"; }
  docker compose "${files[@]}" ps --format '{{.Service}} {{.Image}} {{.Status}}' ;;
gateways)
  : "${GATEWAY_CP_URL:?the address of the portal}" "${RW_GATEWAYS:?the gateways of this host}"
  printf 'APIM_VERSION=%s\nGATEWAY_CP_URL=%s\nTOKIO_WORKER_THREADS=%s\nTRUSTED_PROXY_CIDRS=172.30.251.2/32\n' "${APIM_VERSION:-main}" "$GATEWAY_CP_URL" "${TOKIO_WORKER_THREADS:-}" >"$lab/gateways.env"
  gateways
  second=(-f "$lab/gateways.yml" --project-directory . --env-file "$lab/gateways.env")
  docker compose "${second[@]}" pull -q
  up "${second[@]}"
  # A changed edge.conf changes nothing in the project, so docker replaced no container for it.
  read_edge
  docker compose "${second[@]}" ps --format '{{.Service}} {{.Image}} {{.Status}}' ;;
edge)
  : "${GATEWAY_CP_URL:?the address of the portal}" "${RW_GATEWAYS:?the gateways of this host}"
  gateways
  second=(-f "$lab/gateways.yml" --project-directory . --env-file "$lab/gateways.env")
  read_edge ;;
# The console's container alone, where what it is given has changed.
console)
  : "${GATEWAY_CP_URL:?the address of the portal}" "${RW_GATEWAYS:?the gateways of this host}"
  gateways
  second=(-f "$lab/gateways.yml" --project-directory . --env-file "$lab/gateways.env")
  docker compose "${second[@]}" up -d --no-deps rw-console ;;
servers)
  : "${RW_SERVERS:?which of them}"
  names=(rw-servers)
  [[ $RW_SERVERS != *misfits* ]] || names+=(rw-misfits)
  if [[ -n ${RW_GATEWAYS:-} ]]; then
    : "${GATEWAY_CP_URL:?the address of the portal}"
    gateways
    second=(-f "$lab/gateways.yml" --project-directory . --env-file "$lab/gateways.env")
  else
    overlay
    second=("${files[@]}")
    [[ -z ${RW_ORIGIN_PORT:-} ]] || names+=(rw-origin-front)
  fi
  docker compose "${second[@]}" up -d --no-deps --force-recreate "${names[@]}"
  sleep 2
  docker compose "${second[@]}" logs --tail 5 "${names[@]}" ;;
# Chromium under Playwright's own server, which the driver tells what to press: the driver's image has no browser, and this one no driver.
browser)
  version=$(sed -n 's/.*"@playwright\/test": "\([0-9.]*\)".*/\1/p' package.json)
  image=mcr.microsoft.com/playwright:v$version-noble
  [[ $(docker inspect rw-browser --format '{{.State.Running}} {{.Config.Image}}' 2>/dev/null) != "true $image" ]] || { echo "rw-browser $version runs"; exit 0; }
  mkdir -p "$lab/browser" "$lab/pictures"
  printf '{ "private": true, "dependencies": { "playwright-core": "%s" } }\n' "$version" >"$lab/browser/package.json"
  docker run --rm -v "$lab/browser:/b" -w /b docker.io/oven/bun:1.5.0 bun install --silent
  docker rm -f rw-browser >/dev/null 2>&1 || true
  # Inside the network the portal's name is the ingress, on 443 alone. A page has to be at PUBLIC_URL, port and all, or its changes are refused.
  at=()
  [[ -z $port ]] || at=(--add-host "$PORTAL_HOST:${INGRESS_BIND_ADDRESS:-host-gateway}")
  docker run -d --name rw-browser --restart always --init --shm-size 256m --memory 900m --memory-swap 1500m --cpus "${RW_BROWSER_CPUS:-1}" --network "${RW_RUN_NETWORK:-apim_apim}" "${at[@]}" \
    -v "$lab/browser:/b:ro" "$image" node /b/node_modules/playwright-core/cli.js run-server --port 3000 --host 0.0.0.0 >/dev/null
  echo "rw-browser $version started" ;;
compose) shift; docker compose "${files[@]}" "$@" ;;
run)
  shift
  # shellcheck disable=SC2046
  docker run --rm ${RW_RUN_ARGS:-} --network "${RW_RUN_NETWORK:-apim_apim}" -v "$PWD:/repo:ro" -v "$lab:/rw" -w /repo \
    -e RW_STATE=/rw/state.json -e RW_REPORT=/rw/load-report.json -e RW_PKI=/rw/pki -e RW_CA_FILE=/rw/pki/ca.pem -e RW_ADMIN_PASSWORD_FILE=/rw/admin-password \
    -e RW_PUBLIC_URL="https://$PORTAL_HOST$port" -e RW_CP_URL="https://$PORTAL_HOST" \
    $(env | grep -E '^RW_[A-Z_]+=' | grep -vE '^RW_(RUN_ARGS|RUN_NETWORK|CPUS|REST_CPUS|PORT|MINT|GATEWAYS|SERVERS)=' | sed 's/^/-e /') \
    -e RW_GATEWAY_URL="${RW_GATEWAY_URL:-https://$API_HOST}" docker.io/oven/bun:1.5.0 bun "$@" ;;
*) sed -n '2,45p' "$0"; exit 2 ;;
esac
