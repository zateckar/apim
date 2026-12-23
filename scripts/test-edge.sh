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
  -v "$PWD/config/ingress/server-header.js":/etc/nginx/njs/server-header.js:ro \
  -v "$PWD/realworld/edge-readiness.sh":/edge.sh:ro \
  --entrypoint sh nginx:1.30.9-alpine -ec '
mkdir /drain
# Keep a response open on the old workers across both removal and re-entry.
dd if=/dev/urandom of=/tmp/reference bs=65536 count=24 2>/dev/null
cat >/tmp/stub.conf <<"NGINX"
pid /tmp/stub.pid;
events {}
http {
  server {
    listen 18101;
    location = /slow {
      alias /tmp/reference;
      limit_rate 64k;
      add_header X-Accel-Buffering no;
    }
    location / { return 200 ok; }
  }
}
NGINX
nginx -c /tmp/stub.conf
# Drop one signal after the new file is in place. The next unchanged pass must retry.
mkdir /tmp/shim
cat >/tmp/shim/nginx <<"SH"
#!/bin/sh
if [ "$4" = reload ] && [ -f /tmp/fail-once ]; then
  mv /tmp/fail-once /tmp/reload-failed
  exit 1
fi
exec /usr/sbin/nginx "$@"
SH
chmod +x /tmp/shim/nginx
export PATH="/tmp/shim:$PATH"
sh /edge.sh &
edge=$!
check() {
  for i in $(seq 1 15); do
    if grep -q "server 127.0.0.1:18101$1;" /tmp/apim-edge/observed 2>/dev/null &&
       grep -q "server 127.0.0.1:18102 down;" /tmp/apim-edge/observed; then return; fi
    sleep 1
  done
  exit 1
}
status() { curl -sk --max-time 3 -o /dev/null -w "%{http_code}" "https://127.0.0.1/dev/$1"; }
check ""
[ "$(status ping)" = 200 ]
[ "$(status readyz)" = 404 ]
[ "$(status healthz)" = 404 ]
for path in ping readyz; do
  answer=$(curl -ski --max-time 3 "https://127.0.0.1/dev/$path")
  echo "$answer" | grep -qi "^server: APIM"
  if echo "$answer" | grep -qi nginx; then exit 1; fi
done
curl -kfSsN --max-time 45 -o /tmp/received https://127.0.0.1/dev/slow &
transfer=$!
for i in $(seq 1 5); do
  test ! -s /tmp/received || break
  sleep 1
done
test -s /tmp/received
kill -0 "$transfer"
touch /tmp/fail-once /drain/18101
check " down"
test -f /tmp/reload-failed
[ "$(status ping)" = 502 ]
kill -0 "$transfer"
rm /drain/18101
check ""
[ "$(status ping)" = 200 ]
kill -0 "$transfer"
wait "$transfer"
cmp /tmp/reference /tmp/received
echo "Active transfer survived removal and re-entry"
kill -QUIT "$edge"
wait "$edge"
echo "Readiness, drain and re-entry passed"
'
