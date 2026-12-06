#!/usr/bin/env bash
set -euo pipefail
mount=/mnt/d/DEV/apim
tools=$mount/tools/production-validation
state=/opt/apim-validation/state
out=$state/go-qualification
work=$out/secure
prefix=apim-go-qualification
umask 077
mkdir -p "$work/runtime-pki" "$work/audit" "$work/origin"
if [[ ! -f $work/pki/client.pem ]]; then
  bash "$tools/estate-test-pki.sh" "$work/pki" > "$work/pki.log" 2>&1
fi
cp "$work/pki/"{server,wrong-name,untrusted-server}.{pem,key} "$work/runtime-pki/"
cp "$work/pki/client-ca.pem" "$work/runtime-pki/"
cp "$tools/"{estate-origin.ts,estate-soap-fixtures.ts} "$work/origin/"
if ! docker inspect "$prefix-origin-before-secure" >/dev/null 2>&1; then
  docker stop "$prefix-origin" >/dev/null
  docker rename "$prefix-origin" "$prefix-origin-before-secure"
elif docker inspect "$prefix-origin" >/dev/null 2>&1; then
  docker stop "$prefix-origin" >/dev/null
  docker rm "$prefix-origin" >/dev/null
fi
origin_image=$(docker inspect -f '{{.Image}}' "$prefix-origin-before-secure")
docker run -d --name "$prefix-origin" --network host --cpuset-cpus 1,3,5,7,9,11,13,15,16,17 \
  -e APIM_ESTATE_ORIGIN_WORKERS=4 -e APIM_ESTATE_SOAP_DIR=/soap -e APIM_ESTATE_TLS_DIR=/pki \
  -e APIM_ESTATE_AUDIT_DB=/audit/exchanges.sqlite \
  -v "$work/origin:/lab:ro" -v "$out/fixtures:/soap:ro" -v "$work/runtime-pki:/pki:ro" \
  -v "$work/audit:/audit" "$origin_image" bun run /lab/estate-origin.ts >/dev/null
for _ in {1..40}; do
  if curl --noproxy '*' -fsS -m2 http://127.0.0.2:19083/small >/dev/null; then break; fi
  sleep .25
done
curl --noproxy '*' -fsS -m2 --cacert "$work/pki/server-ca.pem" https://127.0.0.2:19085/small
curl --noproxy '*' -fsS -m2 --cacert "$work/pki/server-ca.pem" --cert "$work/pki/client.pem" \
  --key "$work/pki/client.key" https://127.0.0.2:19086/small
