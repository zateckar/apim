#!/usr/bin/env bash
# A throwaway PKI for the real-world estate: one CA, and the certificates a deployment with TLS on
# every leg needs. Nothing here is a secret worth keeping — it is generated per lab and lives outside
# the repository (the output directory is the only argument).
#
#   bash realworld/pki.sh .data/rw-pki <origin-host> <gateway-host>
#
# ECDSA P-384 for every certificate: an origin with TLS 1.2 alone is not reached with a P-256 one, because the gateway
# does not offer that curve (data-plane/src/key_exchange.rs). The token issuer's key is P-256, which is what ES256 means.
set -euo pipefail
out=${1:?output directory}
origin_host=${2:?origin host name (the remote backend)}
gateway_host=${3:?gateway host name (the ingress)}
mkdir -p "$out"
cd "$out"

key() { openssl genpkey -algorithm EC -pkeyopt "ec_paramgen_curve:${2:-P-384}" -out "$1" 2>/dev/null; }

if [[ ! -f ca.pem ]]; then
  key ca.key
  openssl req -x509 -new -key ca.key -sha256 -days "${CA_DAYS:-30}" -subj "/CN=apim realworld CA" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -out ca.pem
fi

# leaf NAME CN EXTENDED-KEY-USAGE [SAN]
leaf() {
  local name=$1 cn=$2 eku=$3 san=${4:-}
  key "$name.key"
  openssl req -new -key "$name.key" -subj "/CN=$cn" -out "$name.csr"
  {
    echo "basicConstraints=critical,CA:FALSE"
    echo "keyUsage=critical,digitalSignature"
    echo "extendedKeyUsage=$eku"
    [[ -n $san ]] && echo "subjectAltName=$san"
  } > "$name.ext"
  openssl x509 -req -in "$name.csr" -CA ca.pem -CAkey ca.key -CAcreateserial -sha256 \
    -days "${DAYS:-20}" -extfile "$name.ext" -out "$name.pem" 2>/dev/null
  rm -f "$name.csr" "$name.ext"
}

leaf origin "$origin_host" serverAuth "DNS:$origin_host,DNS:rw-origin,DNS:rw-origin-a,DNS:rw-origin-b,DNS:localhost,IP:127.0.0.1"
leaf gateway "${gateway_host%%,*}" serverAuth "DNS:$gateway_host,DNS:localhost,IP:127.0.0.1"
# What the gateway presents to a backend that asks (backend mTLS, uploaded through the API).
leaf backend-client "apim-gateway-client" clientAuth
# A consumer's certificate for auth.mtls at the gateway's own TLS ingress.
leaf consumer-client "rw-consumer" clientAuth
# The same subject, re-issued: renewing a backend identity in place keeps the subject and must
# change the thumbprint and move the expiry later.
DAYS=25 leaf backend-client-renewed "apim-gateway-client" clientAuth
# Signed by the same CA, with a subject no auth.mtls unit allows: the negative case.
leaf stranger-client "rw-stranger" clientAuth
# The token issuer's signing key: the driver signs ES256 JWTs with it, the origin serves its JWKS.
[[ -f jwt.key ]] || key jwt.key P-256
chmod 600 ./*.key
ls -1
