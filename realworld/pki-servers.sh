#!/usr/bin/env bash
# The certificates of the backends in realworld/servers.ts, signed by the estate's authority: sound ones of every kind of
# key, and ones that are wrong in exactly one way. Each is for every host given, by name or by address, so that nothing else is wrong with it.
# Run where the authority's key is, and copy <pki>/servers to the hosts; what is there already is kept, unless the hosts
# have changed.
#
#   bash realworld/pki-servers.sh .secrets/rw/pki epsilon.example.com omega.example.com …
set -euo pipefail
pki=$(cd "${1:?the directory realworld/pki.sh wrote}" && pwd)
shift
(($#)) || { echo "the hosts are missing" >&2; exit 2; }
mkdir -p "$pki/servers"
cd "$pki/servers"
names=$(printf '%s\n' "$@" | sed -E '/^[0-9.]+$/s/^/IP:/;t;s/^/DNS:/' | paste -sd,),
names="${names}DNS:rw-servers"
# The one for another name says nothing of the hosts, and an administrator's exception pins it.
[[ $(cat names 2>/dev/null) == "$names" ]] || find . -maxdepth 1 \( -name '*.pem' -o -name '*.key' \) ! -name 'other-name.*' -delete
wild=$(printf '%s\n' "$@" | sed -E '/^[0-9.]+$/d;s/^[^.]*/DNS:*/' | sort -u | paste -sd,)

now=$(date -u -d '-1 hour' +%Y%m%d%H%M%SZ)
end=$(date -u -d '+3000 days' +%Y%m%d%H%M%SZ)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

key() { # file kind
  case $2 in
    p256 | p384) openssl genpkey -algorithm EC -pkeyopt "ec_paramgen_curve:P-${2#p}" -out "$1" ;;
    ed25519) openssl genpkey -algorithm ED25519 -out "$1" ;;
    *) openssl genpkey -algorithm RSA -pkeyopt "rsa_keygen_bits:${2#rsa}" -out "$1" ;;
  esac 2>/dev/null
}
# An authority's own little register, as only `openssl ca` takes both dates.
register() { # directory certificate key
  mkdir -p "$1"
  : >"$1/index.txt"
  openssl rand -hex 8 >"$1/serial"
  printf '[ca]\ndefault_ca=d\n[d]\ndatabase=%s\nnew_certs_dir=%s\nserial=%s\ncertificate=%s\nprivate_key=%s\ndefault_md=sha256\nunique_subject=no\npolicy=p\n[p]\ncommonName=supplied\n' \
    "$1/index.txt" "$1" "$1/serial" "$2" "$3" >"$1/ca.cnf"
}
# issue NAME KEY-KIND AUTHORITY START END SUBJECT PURPOSE [NAMES]
issue() {
  [[ -s $1.pem ]] && return
  key "$1.key" "$2"
  openssl req -new -key "$1.key" -subj "/CN=$6" -out "$work/csr"
  printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=%s\n%s\n' "$7" "${8:+subjectAltName=$8}" >"$work/ext"
  # A key of this kind can sign and nothing else.
  [[ $2 != ed25519 && $2 != p* ]] || sed -i 's/,keyEncipherment//' "$work/ext"
  openssl ca -batch -config "$work/$3/ca.cnf" -in "$work/csr" -out "$work/pem" -notext -startdate "$4" -enddate "$5" -extfile "$work/ext" 2>"$work/log" || { cat "$work/log" >&2; exit 1; }
  mv "$work/pem" "$1.pem"
}
authority() { # name subject → a self-signed authority nobody was told of
  [[ -s $1.pem ]] && return
  key "$1.key" p256
  openssl req -x509 -new -key "$1.key" -sha256 -days 3000 -subj "/CN=$2" -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign -out "$1.pem" 2>/dev/null
}

register "$work/estate" "$pki/ca.pem" "$pki/ca.key"
issue ec p256 estate "$now" "$end" "$1" serverAuth "$names"
issue ec384 p384 estate "$now" "$end" "$1" serverAuth "$names"
issue rsa rsa2048 estate "$now" "$end" "$1" serverAuth "$names"
issue rsa4096 rsa4096 estate "$now" "$end" "$1" serverAuth "$names"
issue ed25519 ed25519 estate "$now" "$end" "$1" serverAuth "$names"
issue wildcard p256 estate "$now" "$end" "a wildcard" serverAuth "$wild"
issue expired p256 estate 20250101000000Z 20250201000000Z "$1" serverAuth "$names"
issue future p256 estate "$(date -u -d '+2000 days' +%Y%m%d%H%M%SZ)" "$end" "$1" serverAuth "$names"
issue other-name p256 estate "$now" "$end" other.rw.example serverAuth DNS:other.rw.example
issue cn-only p256 estate "$now" "$end" "$1" serverAuth
issue wrong-purpose p256 estate "$now" "$end" "$1" clientAuth "$names"
issue weak-key rsa1024 estate "$now" "$end" "$1" serverAuth "$names"

authority foreign-ca "an authority nobody trusts"
register "$work/foreign" "$PWD/foreign-ca.pem" "$PWD/foreign-ca.key"
issue unknown-ca p256 foreign "$now" "$end" "$1" serverAuth "$names"

if [[ ! -s self-signed.pem ]]; then
  key self-signed.key p256
  openssl req -x509 -new -key self-signed.key -sha256 -days 3000 -subj "/CN=$1" -addext "subjectAltName=$names" -addext extendedKeyUsage=serverAuth -out self-signed.pem 2>/dev/null
fi

if [[ ! -s chain.pem ]]; then
  key intermediate.key p256
  openssl req -new -key intermediate.key -subj "/CN=apim realworld intermediate" -out "$work/csr"
  printf 'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n' >"$work/ext"
  openssl x509 -req -in "$work/csr" -CA "$pki/ca.pem" -CAkey "$pki/ca.key" -set_serial "0x$(openssl rand -hex 8)" -sha256 -days 3000 -extfile "$work/ext" -out intermediate.pem 2>/dev/null
  register "$work/between" "$PWD/intermediate.pem" "$PWD/intermediate.key"
  issue chain-broken p256 between "$now" "$end" "$1" serverAuth "$names"
  cp chain-broken.key chain.key
  cat chain-broken.pem intermediate.pem >chain.pem
fi
printf '%s' "$names" >names
# NGINX reads them as root before it lets go of that; what signs stays with whoever ran this.
chmod 644 ./*.pem
chmod 600 ./*.key
echo "$(ls ./*.pem | wc -l) certificates for $*"
