#!/usr/bin/env bash
# Start (or restart) the real-world origin on this host: the Bun origin on loopback and NGINX TLS
# in front of it on :8443. Expects /opt/rw/{origin.ts,origin-nginx.conf} and /opt/rw/pki/.
#
#   sudo bash /opt/rw/deploy-origin.sh [name]
set -euo pipefail
name=${1:-$(hostname)}
podman rm -f rw-origin rw-origin-tls >/dev/null 2>&1 || true
podman run -d --name rw-origin --network host --restart unless-stopped \
  -v /opt/rw:/rw:ro -w /rw \
  -e RW_HTTP_PORT=19083 -e RW_BIND=127.0.0.1 -e RW_TRUST_FRONT=1 -e RW_ORIGIN_NAME="$name" \
  docker.io/oven/bun:1.4.5 bun origin.ts >/dev/null
podman run -d --name rw-origin-tls --network host --restart unless-stopped \
  -v /opt/rw/origin-nginx.conf:/etc/nginx/nginx.conf:ro -v /opt/rw/pki:/pki:ro \
  docker.io/library/nginx:stable >/dev/null
for _ in $(seq 1 30); do
  curl -fs -o /dev/null http://127.0.0.1:19083/healthz && break
  sleep 1
done
curl -s -o /dev/null -w "origin http %{http_code}\n" http://127.0.0.1:19083/healthz
curl -sk -o /dev/null -w "origin tls %{http_code}\n" https://127.0.0.1:8443/healthz
