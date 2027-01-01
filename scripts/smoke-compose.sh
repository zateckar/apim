#!/usr/bin/env bash
# The documented deployment, started from published images and used once: the three compose files, the
# production configuration samples, a minted gateway, and one API published and called through the TLS
# ingress. CI runs it on every candidate (.github/workflows/images.yml).
#
#   APIM_VERSION=main bash scripts/smoke-compose.sh
#
# Needs Docker with Compose, OpenSSL, free ports 18080, 18081 and 18443 (also 18444 for
# the rolling rehearsal), and a host without the real deployment. It uses its own project and temporary
# directory and removes both; KEEP=1 leaves the deployment running and says where.
set -euo pipefail
cd "$(dirname "$0")/.."
export APIM_VERSION="${APIM_VERSION:-main}"
if docker network inspect apim_apim >/dev/null 2>&1 || docker network inspect apim-smoke_apim >/dev/null 2>&1; then
  echo "this host runs the deployment, whose network has the same addresses: use another host" >&2; exit 1
fi
for name in apim-smoke-origin apim-smoke-spare apim-smoke-edge; do
  if docker container inspect "$name" >/dev/null 2>&1; then
    echo "refusing to reuse existing container $name" >&2
    exit 1
  fi
done
work=$(mktemp -d)
nginx=$(sed -n 's/^ *image: \(nginx:.*\)/\1/p' docker-compose.ingress.yml)
compose=(docker compose -p apim-smoke --env-file "$work/env" -f docker-compose.control-plane.yml
  -f docker-compose.data-plane.yml -f docker-compose.ingress.yml)

finish() {
  status=$?
  if [[ $status != 0 ]]; then "${compose[@]}" ps -a || true; "${compose[@]}" logs --tail 60 || true; fi
  if [[ "${KEEP:-}" == 1 ]]; then echo "left running; settings in $work"; exit $status; fi
  docker rm -f apim-smoke-origin apim-smoke-spare apim-smoke-edge >/dev/null 2>&1 || true
  "${compose[@]}" down -v >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap finish EXIT

mkdir "$work/tls"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj /CN=apim-smoke \
  -addext "subjectAltName=DNS:portal.apim.test,DNS:api.apim.test" \
  -keyout "$work/tls/tls.key" -out "$work/tls/tls.crt" 2>/dev/null
cp -r config/production "$work/config"
sed -i 's#https://api-dev.example.com#https://api.apim.test:18443#' "$work/config/targets.json"
password=$(openssl rand -hex 16)
cat > "$work/env" <<EOF
AUTH_PROVIDERS=local
BOOTSTRAP_ADMIN_USERNAME=smoke
BOOTSTRAP_ADMIN_PASSWORD=$password
PUBLIC_URL=https://portal.apim.test:18443
APIM_CONFIG_DIR=$work/config
CP_PORT=18080
DP_PORT=18081
GATEWAY_CP_URL=http://control-plane:8080
GATEWAY_TOKEN_PATH=$work/dev-1
TRUSTED_PROXY_CIDRS=172.30.250.2/32
INGRESS_BIND_ADDRESS=127.0.0.1
INGRESS_PORT=18443
INGRESS_PORTAL_HOST=portal.apim.test
INGRESS_GATEWAY_HOST=api.apim.test
INGRESS_TLS_DIR=$work/tls
EOF
# The containers read these as another user.
chmod -R a+rX "$work"

echo "--- control plane, a minted token, then everything"
touch "$work/dev-1"   # compose checks every bind source, the gateway's included
"${compose[@]}" up -d --wait control-plane
"${compose[@]}" run --rm --no-deps -T control-plane mint-instance dev dev-1 > "$work/dev-1"
chmod a+r "$work/dev-1"
"${compose[@]}" up -d --wait --wait-timeout 120

echo "--- publish and call through the ingress"
touch "$work/probe-header"
chmod 600 "$work/probe-header"
docker run -d --name apim-smoke-origin --network apim-smoke_apim --network-alias origin "$nginx" >/dev/null
docker run --rm --network apim-smoke_apim \
  --add-host portal.apim.test:172.30.250.2 --add-host api.apim.test:172.30.250.2 \
  -v "$work/tls/tls.crt:/ca.pem:ro" -v "$PWD/scripts/smoke-compose.ts:/app/scripts/smoke-compose.ts:ro" \
  -e NODE_EXTRA_CA_CERTS=/ca.pem -e SMOKE_PASSWORD="$password" \
  -e BUNDLE_TEST="${GATEWAY_BUNDLE:-}" -v "$work/probe-header:/probe-header" \
  oven/bun:1.5.0-alpine bun run /app/scripts/smoke-compose.ts

if [[ -n ${GATEWAY_BUNDLE:-} ]]; then
  bash scripts/test-gateway-roll.sh "$work" "$nginx" "$GATEWAY_BUNDLE"
fi

echo "--- the ingress answers for a gateway that is gone"
"${compose[@]}" stop gateway
answer=$(curl -sk --max-time 20 --resolve api.apim.test:18443:127.0.0.1 -X POST -d '{}' \
  -w ' %{http_code} %{content_type} %header{retry-after}' https://api.apim.test:18443/it/any)
echo "$answer"
[[ $answer == '{"type":'*'"status":503,'*' 503 application/problem+json 1' ]]
echo OK
