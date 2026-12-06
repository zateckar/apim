#!/usr/bin/env bash
set -euo pipefail
state=${APIM_LAB_STATE:-/opt/apim-validation/state}
route=${1:?mTLS estate route path required}/read
work=$(mktemp -d "$state/mtls.XXXXXX")
umask 077
server_pid=
cleanup() {
  if [[ -n $server_pid ]]; then kill "$server_pid" 2>/dev/null || true; wait "$server_pid" 2>/dev/null || true; fi
  rm -f -- "$work"/{ca.key,ca.crt,ca.srl,server.crt,server.csr,server.key,server.pem,synthetic.crt,synthetic.csr,synthetic.key,other.crt,other.csr,other.key,haproxy.cfg}
  rmdir -- "$work"
}
trap cleanup EXIT
openssl req -new -x509 -days 1 -newkey rsa:2048 -nodes -subj '/CN=synthetic CA' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$work/ca.key" -out "$work/ca.crt" 2>/dev/null
for name in server synthetic other; do
  extra=(-addext 'extendedKeyUsage=clientAuth')
  if [[ $name == server ]]; then extra=(-addext 'subjectAltName=IP:127.0.0.1' -addext 'extendedKeyUsage=serverAuth'); fi
  openssl req -new -newkey rsa:2048 -nodes -subj "/CN=$name" "${extra[@]}" \
    -keyout "$work/$name.key" -out "$work/$name.csr" 2>/dev/null
  openssl x509 -req -days 1 -CA "$work/ca.crt" -CAkey "$work/ca.key" -CAcreateserial \
    -copy_extensions copy -in "$work/$name.csr" -out "$work/$name.crt" 2>/dev/null
done
cat "$work/server.crt" "$work/server.key" > "$work/server.pem"
cat > "$work/haproxy.cfg" <<EOF
defaults
  mode http
  timeout connect 1s
  timeout client 5s
  timeout server 5s
frontend fixture
  bind 127.0.0.1:19086 ssl crt $work/server.pem ca-file $work/ca.crt verify optional
  http-request del-header X-Client-Cert-Subject-DN
  http-request del-header X-Client-Cert-Issuer-DN
  http-request del-header X-Client-Cert-Verify
  http-request del-header X-Client-Cert-San
  http-request del-header X-Client-Cert-Fingerprint
  http-request set-header X-Client-Cert-Subject-DN CN=%[ssl_c_s_dn(cn)] if { ssl_c_used } { ssl_c_verify 0 }
  http-request set-header X-Client-Cert-Issuer-DN CN=%[ssl_c_i_dn(cn)] if { ssl_c_used } { ssl_c_verify 0 }
  http-request set-header X-Client-Cert-Verify SUCCESS if { ssl_c_used } { ssl_c_verify 0 }
  default_backend replica
backend replica
  server a 127.0.0.1:19181
EOF
haproxy -db -f "$work/haproxy.cfg" &
server_pid=$!
address="https://127.0.0.1:19086$route"
request() { curl --silent --show-error --cacert "$work/ca.crt" --output /dev/null --write-out '%{http_code}' "$@" "$address"; }
for _ in {1..20}; do
  if absent=$(request 2>/dev/null) && [[ $absent != 000 ]]; then break; fi
  sleep .2
done
accepted=$(request --cert "$work/synthetic.crt" --key "$work/synthetic.key")
wrong=$(request --cert "$work/other.crt" --key "$work/other.key")
printf '{"missing":%s,"accepted":%s,"wrongSubject":%s}\n' "$absent" "$accepted" "$wrong"
[[ $absent == 401 && $accepted == 200 && $wrong == 403 ]]
