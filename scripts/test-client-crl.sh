#!/usr/bin/env bash
# client-crl.sh against a real NGINX: private authorities and an intermediate, revocation taking effect by reload,
# and every way a CRL can be wrong. Runs in the lifecycle image, which has NGINX, OpenSSL and curl
# (`bash scripts/lifecycle.sh` builds it); nothing leaves the container.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ ${1:-} != inside ]]; then
  exec docker run --rm --network none -v "$PWD/scripts":/scripts:ro --entrypoint bash \
    "${LIFECYCLE_IMAGE:-apim-lifecycle}" /scripts/test-client-crl.sh inside
fi

mkdir -p /t/www && cd /t
quiet() { "$@" >/dev/null 2>&1; }
fail() { echo "FAILED: $*" >&2; exit 1; }

authority() { # directory common-name
  mkdir -p "$1" && : >"$1/index.txt" && echo 01 >"$1/crlnumber" && echo 1000 >"$1/serial"
  quiet openssl req -x509 -newkey rsa:2048 -nodes -days 3 -subj "/CN=$2" -out "$1/ca.pem" -keyout "$1/ca.key" \
    -addext subjectKeyIdentifier=hash -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign
  cat >"$1/ca.cnf" <<CNF
[ca]
default_ca = d
[d]
database = /t/$1/index.txt
new_certs_dir = /t/$1
serial = /t/$1/serial
crlnumber = /t/$1/crlnumber
certificate = /t/$1/ca.pem
private_key = /t/$1/ca.key
default_md = sha256
default_days = 2
default_crl_days = 2
policy = p
x509_extensions = leaf
crl_extensions = list
[p]
commonName = supplied
[leaf]
basicConstraints = CA:FALSE
authorityKeyIdentifier = keyid:always
[list]
authorityKeyIdentifier = keyid:always
[issuing]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always
CNF
}
leaf() { # authority name
  quiet openssl req -newkey rsa:2048 -nodes -subj "/CN=$2" -keyout "$2.key" -out "$2.csr"
  quiet openssl ca -batch -config "$1/ca.cnf" -in "$2.csr" -out "$2.pem" -notext
}
publish() { # authority [openssl ca options]
  local ca=$1; shift
  quiet openssl ca -config "$ca/ca.cnf" -gencrl -out "$ca/crl.pem" "$@"
  openssl crl -in "$ca/crl.pem" -outform DER -out "www/$ca.crl"
}
quiet openssl req -x509 -newkey rsa:2048 -nodes -days 3 -subj /CN=localhost -out server.pem -keyout server.key
# `renewed` has the first authority's name and its own key: an authority after a key change.
authority one "Private CA one"; authority two 'Private "CA", two'; authority renewed "Private CA one"; authority stranger "Nobody's CA"
# An intermediate of the second authority.
authority three "Issuing CA three"
quiet openssl req -new -key three/ca.key -subj "/CN=Issuing CA three" -out three/ca.csr
quiet openssl ca -batch -config two/ca.cnf -extensions issuing -in three/ca.csr -out three/ca.pem -notext
leaf three erin
leaf one alice; leaf one carol; leaf two bob; leaf renewed dora; leaf stranger mallory
publish one; publish two; publish renewed; publish three; publish stranger

cat one/ca.pem two/ca.pem renewed/ca.pem three/ca.pem >client-ca.pem
cat >urls <<URLS
# one address a line
http://127.0.0.1:9080/one.crl
http://127.0.0.1:9080/two.crl   # the second authority
http://127.0.0.1:9080/renewed.crl
http://127.0.0.1:9080/three.crl
URLS
cat >nginx.conf <<'CONF'
events {}
http {
  access_log off;
  include /t/clients.crl.conf;
  server { listen 127.0.0.1:9080; root /t/www; }
  server {
    listen 127.0.0.1:9443 ssl;
    ssl_certificate /t/server.pem;
    ssl_certificate_key /t/server.key;
    ssl_client_certificate /t/client-ca.pem;
    ssl_verify_client optional;
    ssl_verify_depth 3;
    ssl_session_cache shared:TLS:1m;
    if ($client_certificate_refused) { return 403 "$client_certificate_refused\n"; }
    location / { return 200 "$ssl_client_verify $ssl_client_s_dn\n"; }
  }
}
CONF
export CLIENT_CA_FILE=/t/client-ca.pem CLIENT_CRL_URLS=/t/urls CLIENT_CRL_FILE=/t/clients.crl.conf CLIENT_CRL_STATE=/t/state
export NGINX_TEST='nginx -t -q -c /t/nginx.conf' NGINX_RELOAD='nginx -c /t/nginx.conf -s reload'
crl() { set +e; said=$(bash /scripts/client-crl.sh "$@" 2>&1); code=$?; set -e; }
expect() { # code pattern what
  [[ $code == "$1" ]] || fail "$3: exit $code, not $1: $said"
  [[ $said =~ $2 ]] || fail "$3: said: $said"
  echo "ok  $3"
}
call() { curl -sk --max-time 5 ${1:+--cert "$1.pem" --key "$1.key"} https://127.0.0.1:9443/ | head -n 1; }
# A reload is a signal: wait for the new workers rather than guess at them.
serves() { # client pattern what
  local answer
  for _ in $(seq 1 25); do
    answer=$(call "$1")
    if [[ $answer =~ $2 ]]; then echo "ok  $3"; return; fi
    sleep 0.2
  done
  fail "$3: $answer"
}
refused='^(revoked|unchecked)$'

crl prepare
expect 1 'no CRL held from CN=Issuing CA three' "with no CRL to be had, preparing says so"
nginx -c /t/nginx.conf
serves "" '^NONE' "and NGINX starts and serves callers without a certificate"
serves alice "$refused" "but refuses certificates it cannot check"

crl
expect 0 'NGINX reloaded' "the CRLs are merged and NGINX reloaded"
serves alice '^SUCCESS CN=alice' "a client of the first authority is accepted"
serves bob '^SUCCESS CN=bob' "and of the second"
serves dora '^SUCCESS CN=dora' "and of one with the first one's name and a new key"
serves erin '^SUCCESS CN=erin' "and of an intermediate"
serves mallory '400|<html>' "and not of an authority outside the bundle"
crl
expect 0 '^$' "an unchanged pass does nothing"

# A session from before the revocation must not outlive it.
hello() { (printf 'GET / HTTP/1.0\r\n\r\n'; sleep 0.5) | openssl s_client -connect 127.0.0.1:9443 -cert alice.pem -key alice.key "$@" 2>/dev/null || true; }
hello -tls1_3 -sess_out session >/dev/null
quiet openssl ca -config one/ca.cnf -revoke alice.pem
publish one
crl
expect 0 'NGINX reloaded' "a revocation is picked up"
serves alice '^revoked$' "the revoked client is refused"
serves carol '^SUCCESS CN=carol' "another client of that authority is not"
[[ -s session ]] || fail "no TLS session was saved to resume"
resumed=$(hello -tls1_3 -sess_in session | tr -d '\r')
grep -aq '^Reused, TLSv1.3' <<<"$resumed" || fail "the session was not resumed, so this proves nothing"
grep -aq '^revoked$' <<<"$resumed" || fail "a resumed session let the revoked client in"
echo "ok  not even when it resumes an earlier TLS session"

rm www/one.crl
crl
expect 1 'one.crl was not downloaded' "a CRL server that is down is reported"
serves alice "$refused" "and the revocation still holds"
serves carol '^SUCCESS' "and so does the last good list"
publish one

echo '<html>proxy login</html>' >www/two.crl; crl
expect 1 'two.crl is not a CRL' "a page instead of a CRL is refused"
cp www/stranger.crl www/two.crl; crl
expect 1 'two.crl is not signed by an authority' "a CRL of somebody else's is refused"
quiet openssl ca -config two/ca.cnf -gencrl -crl_lastupdate 20200101000000Z -crl_nextupdate 20400101000000Z -out old.pem
openssl crl -in old.pem -outform DER -out www/two.crl; crl
expect 1 'two.crl is older than the copy' "an older CRL is refused"
quiet openssl ca -config two/ca.cnf -gencrl -crl_lastupdate 20400101000000Z -crl_nextupdate 20410101000000Z -out future.pem
openssl crl -in future.pem -outform DER -out www/two.crl; crl
expect 1 'two.crl is dated in the future' "a CRL from the future is refused"
printf '[delta]\nauthorityKeyIdentifier = keyid:always\n2.5.29.27 = critical,DER:020101\n' >>two/ca.cnf
quiet openssl ca -config two/ca.cnf -gencrl -crlexts delta -out delta.pem
openssl crl -in delta.pem -outform DER -out www/two.crl; crl
expect 1 'two.crl is a delta CRL' "a delta CRL is refused"
serves bob '^SUCCESS CN=bob' "and the last good one serves through all five"

# The latest CRL runs out while its server is down, and stays in force.
leaf two frank; quiet openssl ca -config two/ca.cnf -revoke frank.pem
quiet openssl ca -config two/ca.cnf -gencrl -crl_lastupdate "$(date -u -d '-1 min' +%Y%m%d%H%M%SZ)" -crl_nextupdate "$(date -u -d '-1 sec' +%Y%m%d%H%M%SZ)" -out expired.pem
rm www/two.crl; cp expired.pem "state/$(printf %s http://127.0.0.1:9080/two.crl | sha256sum | cut -c1-32).pem"
crl
expect 1 'two.crl expired at .* and stays in use' "an expired CRL is reported"
serves frank '^revoked$' "it still refuses who it revoked"
serves bob '^SUCCESS CN=bob' "and nobody else"

# An authority revoked by the one above it takes its clients with it.
quiet openssl ca -config two/ca.cnf -revoke three/ca.pem; publish two
crl
expect 1 'CN=Issuing CA three was revoked by' "a revoked intermediate is reported"
serves erin '^unchecked$' "and its clients are refused"
serves bob '^SUCCESS CN=bob' "and its parent's own are not"

# NGINX refuses its configuration: the file it runs on stays.
before=$(sha256sum <clients.crl.conf)
quiet openssl ca -config two/ca.cnf -revoke bob.pem; publish two
NGINX_TEST='echo broken; false' crl
expect 1 'the previous file is back: broken' "a refused configuration is reported"
[[ $(sha256sum <clients.crl.conf) == "$before" ]] || fail "the previous file was not put back"
NGINX_RELOAD=false crl
expect 1 'was not reloaded' "a failed reload is reported"
crl
expect 1 'NGINX reloaded' "and tried again on the next pass"
serves bob "$refused" "and then the revocation holds"
echo "Client certificate revocation passed"
