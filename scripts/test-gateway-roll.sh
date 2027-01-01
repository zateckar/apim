#!/usr/bin/env bash
# Called only by smoke-compose, with its disposable project and minted API key.
set -euo pipefail
work=$1
nginx=$2
bundle=$(realpath "$3")
export COMPOSE_PROJECT_NAME=apim-smoke
cp "$work/env" "$work/.env"
compose=(docker compose --env-file "$work/env" -f docker-compose.control-plane.yml
  -f docker-compose.data-plane.yml -f docker-compose.ingress.yml)
"${compose[@]}" run --rm --no-deps -T control-plane mint-instance dev dev-2 > "$work/dev-2"
chmod 644 "$work/dev-2"
docker run -d --name apim-smoke-spare --network apim-smoke_apim \
  -e DP_NAME=dev-2 -e GATEWAY_CP_URL=http://control-plane:8080 -e GATEWAY_TOKEN_FILE=/token \
  -e TRUSTED_PROXY_CIDRS=172.30.250.3/32 -v "$work/dev-2:/token:ro" \
  "ghcr.io/zateckar/apim/data-plane:$APIM_VERSION"
docker run -d --name apim-smoke-edge --network apim-smoke_apim --ip 172.30.250.3 \
  -p 127.0.0.1:18444:443 -e INGRESS_GATEWAY=apim-smoke-spare:8081 -e INGRESS_PORTAL=control-plane:8080 \
  -e INGRESS_GATEWAY_HOST=api.apim.test -e INGRESS_PORTAL_HOST=portal.apim.test -e INGRESS_EXTRA_PATHS= \
  -e NGINX_ENVSUBST_OUTPUT_DIR=/etc/nginx -e NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1 \
  -e 'NGINX_ENVSUBST_FILTER=^(INGRESS_|NGINX_LOCAL_RESOLVERS$)' \
  -v "$PWD/config/ingress/nginx.conf.template:/etc/nginx/templates/nginx.conf.template:ro" \
  -v "$PWD/config/ingress/server-header.js:/etc/nginx/njs/server-header.js:ro" \
  -v "$work/tls:/etc/nginx/tls:ro" "$nginx"

# Exercise a real recreation even on CI's first release, where there is no previous digest.
mkdir -p "$work/prior/scripts" "$work/prior/config"
cp scripts/{package-gateway,gateway-host}.py "$work/prior/scripts"
cp docker-compose.{data-plane,ingress}.yml "$work/prior/"
cp -r config/ingress "$work/prior/config/"
sed -i '/^  gateway:$/a\    labels: ["apim.rehearsal=prior"]' "$work/prior/docker-compose.data-plane.yml"
cd "$work"
read -r version gateway ingress < <(python3 -c 'import json,sys,zipfile
m=json.loads(zipfile.ZipFile(sys.argv[1]).read("release.json"))
print(m["version"],m["gateway"],m["ingress"])' "$bundle")
python3 prior/scripts/package-gateway.py 0.0.0 "${PRIOR_GATEWAY:-$gateway}" "$ingress" prior.zip

cat >call <<'EOF'
#!/bin/bash
set -eo pipefail
curl --noproxy '*' -fsS --max-time 4 --resolve "api.apim.test:$1:127.0.0.1" \
  --cacert tls/tls.crt -H @probe-header "https://api.apim.test:$1/it/solution/smoke/" | grep -q nginx
EOF
cat >probe <<'EOF'
#!/bin/bash
if [[ -f fail-once ]]; then rm fail-once; exit 1; fi
for i in {1..20}; do ./call 18443 && exit 0; sleep 1; done
exit 1
EOF
cat >drain <<'EOF'
#!/bin/bash
set -e
./call 18444
touch drained
flock route true
EOF
cat >resume <<'EOF'
#!/bin/bash
rm -f drained
if [[ -f uncertain ]]; then rm uncertain; exit 1; fi
EOF
chmod +x call probe drain resume
for i in {1..30}; do ./call 18444 && break; sleep 1; done
./call 18444
host=(python3 "$bundle")
upgrade() {
  "${host[@]}" upgrade "$1" --archive "$2" --sha256 "$(cut -d' ' -f1 "$2.sha256")" --adopt
}
upgrade 0.0.0 prior.zip
edge=$(docker inspect -f '{{.Id}}' apim-smoke-ingress-1)
old=$(docker inspect -f '{{.Id}}' apim-smoke-gateway-1)
measure() {
  python3 - <<'PY'
import http.client, socket, ssl, statistics, time
context = ssl.create_default_context(cafile="tls/tls.crt")
key, value = open("probe-header").read().strip().split(": ", 1)
times = []
for _ in range(5):
    conn = http.client.HTTPSConnection("api.apim.test", 18443, context=context, timeout=5)
    conn.sock = context.wrap_socket(socket.create_connection(("127.0.0.1",18443), timeout=5),
                                    server_hostname=conn.host)
    for i in range(210):
        start = time.perf_counter()
        conn.request("GET", "/it/solution/smoke/", headers={key:value})
        response = conn.getresponse()
        body = response.read()
        if response.status != 200 or b"nginx" not in body:
            raise SystemExit("unexpected API response")
        if i >= 10:
            times.append((time.perf_counter()-start)*1000)
    conn.close()
print(f"1000 TLS requests, median {statistics.median(times):.3f} ms, p95 {sorted(times)[949]:.3f} ms")
PY
}
echo '--- previous runtime'
measure
(
  while [[ ! -f done ]]; do
    flock route bash -ec 'if [[ -f drained ]]; then ./call 18444; echo spare; else ./call 18443; echo main; fi'
    sleep .05
  done
) >traffic &
traffic=$!
trap 'touch done; wait "$traffic" || true' EXIT
upgrade "$version" "$bundle"
[[ $(docker inspect -f '{{.Id}}' apim-smoke-gateway-1) != "$old" ]]
[[ $(docker inspect -f '{{.Id}}' apim-smoke-ingress-1) == "$edge" ]]
"${host[@]}" status
"${host[@]}" rollback
touch fail-once
if upgrade "$version" "$bundle"; then exit 1; fi
[[ ! -e drained && ! -e fail-once ]]
python3 -c 'import json; s=json.load(open(".apim/state.json")); assert "pending" not in s and s["current"]["version"]=="0.0.0"'
upgrade "$version" "$bundle"
touch uncertain
if upgrade "$version" "$bundle"; then exit 1; fi
[[ ! -e uncertain && ! -e drained ]]
if "${host[@]}" rollback; then exit 1; fi
"${host[@]}" recover
[[ ! -e drained ]]
touch done
wait "$traffic"
trap - EXIT
grep -q main traffic
grep -q spare traffic
sort traffic | uniq -c
echo '--- candidate runtime'
measure
