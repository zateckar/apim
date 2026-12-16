#!/bin/sh
# Runs inside the estate's nginx Alpine container. Probe the local gateway sockets,
# never a public prefix. Graceful reloads leave established streams on old workers.
set -eu
dir=/tmp/apim-edge
mkdir -p "$dir"
config=$dir/nginx.conf
probe() {
  printf 'HEAD /readyz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n' |
    busybox nc -w 1 127.0.0.1 "$1" 2>/dev/null | head -n 1 | grep -q '^HTTP/1\.[01] 200 '
}
render() {
  cp /etc/nginx/edge-template.conf "$dir/candidate"
  for port in 18101 18102 18103 18111 18121; do
    if [ -f "/drain/$port" ] || ! probe "$port"; then
      sed -i "s/server 127.0.0.1:$port;/server 127.0.0.1:$port down;/g" "$dir/candidate"
    fi
  done
  if ! cmp -s "$config" "$dir/candidate"; then
    nginx -t -q -c "$dir/candidate" || return 1
    mv "$dir/candidate" "$config"
    if [ "${1:-}" = reload ]; then nginx -c "$config" -s reload; fi
  fi
}
render
(while sleep 2; do render reload || echo "nginx membership refresh failed" >&2; done) &
exec nginx -c "$config" -g 'daemon off;'
