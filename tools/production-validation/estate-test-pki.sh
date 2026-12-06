#!/usr/bin/env bash
set -euo pipefail
umask 077
root=${1:?private native Linux PKI directory}
install -d -m 700 "$root"
cd "$root"

make_ca() {
  local name=$1 pathlen=${2:-0}
  openssl req -new -x509 -days 7 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
    -subj "/CN=APIM WSL $name" -addext "basicConstraints=critical,CA:TRUE,pathlen:$pathlen" \
    -addext 'keyUsage=critical,keyCertSign,cRLSign' -keyout "$name.key" -out "$name.pem"
}
make_leaf() {
  local name=$1 ca=$2 usage=$3 san=${4:-} subject=${5:-$1} days=${6:-2}
  openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
    -subj "/CN=APIM WSL $subject" -keyout "$name.key" -out "$name.csr"
  {
    printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=%s\n' "$usage"
    if [[ -n $san ]]; then printf 'subjectAltName=%s\n' "$san"; fi
  } > "$name.ext"
  openssl x509 -req -days "$days" -in "$name.csr" -CA "$ca.pem" -CAkey "$ca.key" -CAcreateserial \
    -extfile "$name.ext" -out "$name.pem"
}
make_ca server-ca
make_ca client-ca 1
make_ca unrelated-ca
make_leaf server server-ca serverAuth 'IP:127.0.0.2'
make_leaf wrong-name server-ca serverAuth 'DNS:wrong-name.invalid'
make_leaf untrusted-server unrelated-ca serverAuth 'IP:127.0.0.2'
make_leaf client client-ca clientAuth
make_leaf rotated-client client-ca clientAuth '' client 4
make_leaf wrong-client unrelated-ca clientAuth
make_leaf wrong-renewal unrelated-ca clientAuth '' client 3

openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -subj '/CN=APIM WSL client-intermediate' -keyout client-intermediate.key -out client-intermediate.csr
printf 'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n' > client-intermediate.ext
openssl x509 -req -days 6 -in client-intermediate.csr -CA client-ca.pem -CAkey client-ca.key -CAcreateserial \
  -extfile client-intermediate.ext -out client-intermediate.pem
make_leaf client-with-chain client-intermediate clientAuth
