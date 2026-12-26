#!/usr/bin/env bash
# The certificates the edge cases need beside realworld/pki.sh's, signed by the same CA: expired ones, one for another
# name, a revoked client with the CRL that says so, and a client of an authority nobody listed. Makes only what is
# missing, so an estate that runs keeps every certificate it has.
#
#   bash realworld/pki-extra.sh .data/rw-pki
#
# The CRL becomes NGINX's tables through scripts/client-crl.sh, as an ingress host's does.
set -euo pipefail
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
out=$(cd "${1:?the directory realworld/pki.sh wrote}" && pwd)
mkdir -p "$out/ca-db"
cd "$out"
[[ -f ca-db/index.txt ]] || : >ca-db/index.txt
[[ -f ca-db/serial ]] || echo 7000 >ca-db/serial
[[ -f ca-db/crlnumber ]] || echo 01 >ca-db/crlnumber
cat >ca-db/ca.cnf <<CNF
[ca]
default_ca = d
[d]
database = $out/ca-db/index.txt
new_certs_dir = $out/ca-db
serial = $out/ca-db/serial
crlnumber = $out/ca-db/crlnumber
certificate = $out/ca.pem
private_key = $out/ca.key
default_md = sha256
default_crl_days = 3650
unique_subject = no
policy = p
[p]
commonName = supplied
CNF

key() { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1" 2>/dev/null; chmod 600 "$1"; }
# issue NAME CN EXTENDED-KEY-USAGE START END [SAN]
issue() {
  [[ -f $1.pem ]] && return
  key "$1.key"
  openssl req -new -key "$1.key" -subj "/CN=$2" -out "$1.csr"
  printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=%s\n%s\n' "$3" "${6:+subjectAltName=$6}" >"$1.ext"
  openssl ca -batch -config ca-db/ca.cnf -in "$1.csr" -out "$1.new" -notext -startdate "$4" -enddate "$5" -extfile "$1.ext" 2>/dev/null
  mv "$1.new" "$1.pem"
  rm -f "$1.csr" "$1.ext"
}
now=$(date -u -d '-1 hour' +%Y%m%d%H%M%SZ)
end=$(date -u -d '+3000 days' +%Y%m%d%H%M%SZ)
issue origin-expired rw-origin-a serverAuth 20250101000000Z 20250201000000Z DNS:rw-origin-a
issue origin-other other.rw.example serverAuth "$now" "$end" DNS:other.rw.example
issue consumer-expired rw-consumer clientAuth 20250101000000Z 20250201000000Z
issue consumer-revoked rw-consumer clientAuth "$now" "$end"
if [[ ! -f foreign-client.pem ]]; then
  key foreign-ca.key
  openssl req -x509 -new -key foreign-ca.key -sha256 -days 3000 -subj "/CN=somebody else's CA" -addext basicConstraints=critical,CA:TRUE -out foreign-ca.pem
  key foreign-client.key
  openssl req -new -key foreign-client.key -subj /CN=rw-consumer -out foreign-client.csr
  openssl x509 -req -in foreign-client.csr -CA foreign-ca.pem -CAkey foreign-ca.key -CAcreateserial -sha256 -days 3000 -out foreign-client.pem 2>/dev/null
  rm -f foreign-client.csr
fi

if [[ ! -s clients-crl.conf ]]; then
  openssl ca -config ca-db/ca.cnf -revoke consumer-revoked.pem 2>/dev/null
  mkdir -p ca-db/www
  openssl ca -config ca-db/ca.cnf -gencrl -out ca-db/crl.pem 2>/dev/null
  openssl crl -in ca-db/crl.pem -outform DER -out ca-db/www/rw.crl
  python3 -m http.server --bind 127.0.0.1 --directory ca-db/www 19099 >/dev/null 2>&1 &
  server=$!
  trap 'kill $server 2>/dev/null || true' EXIT
  for _ in $(seq 50); do curl -fsS -o /dev/null http://127.0.0.1:19099/rw.crl 2>/dev/null && break; sleep 0.1; done
  echo http://127.0.0.1:19099/rw.crl >ca-db/urls
  CLIENT_CA_FILE=$out/ca.pem CLIENT_CRL_URLS=$out/ca-db/urls CLIENT_CRL_FILE=$out/clients-crl.conf CLIENT_CRL_STATE=$out/ca-db/state \
    bash "$repo/scripts/client-crl.sh" prepare
fi
