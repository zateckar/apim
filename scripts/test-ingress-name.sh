#!/usr/bin/env bash
# The shipped ingress never says it is NGINX, and never logs a query: every kind of answer it can give, over HTTP/1.1 and HTTP/2,
# from the real template in the pinned image, with stub upstreams and no network. Needs Docker and OpenSSL.
set -euo pipefail
cd "$(dirname "$0")/.."
image=$(sed -n 's/^ *image: \(nginx:.*\)/\1/p' docker-compose.ingress.yml | tr -d '\r')
tls=$(mktemp -d)
trap 'rm -rf "$tls"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=ingress.test \
  -keyout "$tls/tls.key" -out "$tls/tls.crt" 2>/dev/null
chmod -R a+rX "$tls"
docker run --rm --network none -v "$tls":/etc/nginx/tls:ro \
  -v "$PWD/config/ingress/nginx.conf.template":/template:ro \
  -v "$PWD/config/ingress/server-header.js":/etc/nginx/njs/server-header.js:ro \
  --entrypoint sh "$image" -ec '
cat >/tmp/stub.conf <<"NGINX"
pid /tmp/stub.pid;
error_log /dev/null;
events {}
# TLS for the requests curl will not write.
stream {
  proxy_ssl on;
  proxy_ssl_server_name on;
  server { listen 127.0.0.1:18082; proxy_ssl_name api.test; proxy_pass 127.0.0.1:443; }
  server { listen 127.0.0.1:18083; proxy_ssl_name portal.test; proxy_pass 127.0.0.1:443; }
}
http {
  access_log off;
  map $http_upgrade $up { default ""; websocket websocket; }
  server {
    listen 127.0.0.1:18081;
    default_type text/plain;
    location / { return 200 ok; }
    location = /missing { return 404 "the backend said so"; }
    location = /ws { add_header Upgrade $up; return 101; }
    location = /hangup { return 444; }
  }
}
NGINX
nginx -c /tmp/stub.conf
export INGRESS_GATEWAY=127.0.0.1:18081 INGRESS_PORTAL=127.0.0.1:18081 NGINX_LOCAL_RESOLVERS=127.0.0.1
export INGRESS_PORTAL_HOST=portal.test INGRESS_GATEWAY_HOST=api.test
envsubst "\$INGRESS_GATEWAY \$INGRESS_PORTAL \$NGINX_LOCAL_RESOLVERS \$INGRESS_PORTAL_HOST \$INGRESS_GATEWAY_HOST" \
  </template >/etc/nginx/nginx.conf
nginx -t -q
nginx >/tmp/ingress.out 2>/tmp/ingress.log
expect() { # what, status, answer
  if ! printf "%s" "$3" | head -1 | grep -q " $2" ||
     [ "$(printf "%s" "$3" | grep -ci "^server:")" != 1 ] ||
     ! printf "%s" "$3" | tr -d "\r" | grep -qix "server: APIM" ||
     printf "%s" "$3" | grep -qi nginx; then
    echo "FAILED $1, expected $2:"; printf "%s\n" "$3"; exit 1
  fi
  echo "ok  $1"
}
ask() { curl -ski --max-time 10 -H "Referer: https://a.test/?key=s3cret-referer" --resolve api.test:443:127.0.0.1 --resolve portal.test:443:127.0.0.1 "$@" || true; }
raw() { port=18082; [ "$2" = api.test ] || port=18083; (printf "$1"; sleep 1) | nc 127.0.0.1 $port || true; }
long=$(head -c 7000 /dev/zero | tr "\0" a)
huge=$(head -c 40000 /dev/zero | tr "\0" a)
for v in --http1.1 --http2; do
  for host in api portal; do
    expect "$host answer $v" 200 "$(ask $v https://$host.test/)"
    expect "$host upstream 404 $v" 404 "$(ask $v https://$host.test/missing)"
    expect "$host upstream gone $v" 50 "$(ask $v https://$host.test/hangup)"
    expect "$host upstream gone, a key in the query $v" 50 "$(ask $v "https://$host.test/hangup?key=s3cret-$host")"
    expect "$host malformed path $v" 400 "$(ask $v https://$host.test/%)"
    # Over HTTP/2 NGINX closes the connection on oversized fields and sends no answer.
    [ $v = --http2 ] || expect "$host large headers $v" 400 "$(ask $v -H "a: $long" -H "b: $long" -H "c: $long" -H "d: $long" -H "e: $long" -H "f: $long" https://$host.test/)"
    expect "$host large body $v" 413 "$(ask $v -X POST -H "Content-Length: 99999999" -d x "https://$host.test/upload?key=s3cret-large")"
    [ $v = --http2 ] || expect "$host long target $v" 41 "$(ask $v "https://$host.test/$huge")"
  done
  expect "readiness $v" 404 "$(ask $v https://api.test/readyz)"
done
for host in api.test portal.test; do
  expect "$host no Host" 400 "$(raw "GET / HTTP/1.1\r\n\r\n" $host)"
  expect "$host version" 505 "$(raw "GET / HTTP/9.1\r\n\r\n" $host)"
  expect "$host garbage" 400 "$(raw "GARBAGE\r\n\r\n" $host)"
  expect "$host transfer coding" 501 "$(raw "POST / HTTP/1.1\r\nHost: $host\r\nTransfer-Encoding: x\r\n\r\n" $host)"
  expect "$host another Host" 404 "$(raw "GET / HTTP/1.1\r\nHost: other.test\r\n\r\n" $host)"
  expect "$host CONNECT" 40 "$(raw "CONNECT a:1 HTTP/1.1\r\nHost: a:1\r\n\r\n" $host)"
done
expect "a WebSocket upgrade" 101 "$(raw "GET /ws HTTP/1.1\r\nHost: api.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n" api.test)"
expect "plain HTTP" 400 "$(ask http://127.0.0.1:443/)"
nginx -c /tmp/stub.conf -s stop; sleep 1
expect "no gateway" 503 "$(ask -X POST -d x "https://api.test/orders/1?key=s3cret-gone")"
expect "no portal" 502 "$(ask "https://portal.test/api/auth/callback?code=s3cret-code")"
sleep 1
if grep -h s3cret /tmp/ingress.out /tmp/ingress.log; then echo "FAILED a query is in the log"; exit 1; fi
line() { # what, how it begins, what else it holds
  grep -F "$2" /tmp/ingress.out | grep -qF "$3" || { echo "FAILED no line for $1:"; cat /tmp/ingress.out; exit 1; }
  echo "ok  a line for $1"
}
line "a gateway that hung up" "\"path\":\"/hangup\",\"status\":502" "\"host\":\"api.test\""
line "a body too large" "\"path\":\"/upload\",\"status\":413" "\"upstream\":\"\""
line "no gateway" "\"path\":\"/orders/1\",\"status\":503" "\"upstream\":\"127.0.0.1:18081\""
line "no portal" "\"path\":\"/api/auth/callback\",\"status\":502" "\"host\":\"portal.test\""
if grep -F "\"path\":\"/missing\"" /tmp/ingress.out; then echo "FAILED an answer of the backend has a second line"; exit 1; fi
if grep -vE "^\{\"at\":.*\}$" /tmp/ingress.out; then echo "FAILED a line is not JSON"; exit 1; fi
echo "The ingress does not name NGINX and logs no query"'
