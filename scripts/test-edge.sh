#!/usr/bin/env bash
# Run an isolated edge with five loopback ports and one synthetic ready replica.
set -euo pipefail
cd "$(dirname "$0")/.."
pki=$(mktemp -d)
trap 'rm -f "$pki/gateway.pem" "$pki/gateway.key"; rmdir "$pki"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
  -out "$pki/gateway.pem" -keyout "$pki/gateway.key" 2>/dev/null
docker run --rm --network none -v "$pki":/pki:ro \
  -v "$PWD/realworld/edge-nginx.conf":/etc/nginx/edge-template.conf:ro \
  -v "$PWD/realworld/edge-readiness.sh":/edge.sh:ro \
  --entrypoint sh nginx:stable-alpine -ec '
mkdir /drain
echo "pid /tmp/stub.pid; events {} http { server { listen 18101; location / { return 200 ok; } } }" >/tmp/stub.conf
nginx -c /tmp/stub.conf
sh /edge.sh &
edge=$!
check() {
  for i in $(seq 1 15); do
    if grep -q "server 127.0.0.1:18101$1;" /tmp/apim-edge/nginx.conf 2>/dev/null &&
       grep -q "server 127.0.0.1:18102 down;" /tmp/apim-edge/nginx.conf; then return; fi
    sleep 1
  done
  exit 1
}
check ""
touch /drain/18101
check " down"
rm /drain/18101
check ""
kill -QUIT "$edge"
wait "$edge"
echo "Readiness, drain and re-entry passed"
'
