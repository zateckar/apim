#!/usr/bin/env bash
# Key exchange, protocol versions and cipher suites on the edge gateway's direct TLS listener, under
# each `tlsKeyExchange` policy (gateway-qualification, "The key-exchange policy selects the
# groups every TLS leg uses", "The ingress policy changes without a restart" and "A hybrid-only
# listener refuses a classical client").
#
#   RW_HOST=rw.example.com sudo -E bash /opt/rw/repo/realworld/tls-check.sh
#
# The client is OpenSSL 3.5 in a container: the hosts' own OpenSSL 3.0 cannot offer X25519MLKEM768,
# so a check run with it would prove only the classical half. Each policy is set as an administrator
# sets it — a gateway-scope override on the `edge` gateway through the management API
# (`gw.ts kx`) — and the edge replica is never restarted: that it was not is the last check. The
# override is cleared at the end. Expects the estate up, the state file written by estate.ts, and a
# rest-plain and a rest-backend-tls API subscribed in dev.
set -uo pipefail
RW=/opt/rw
DEPLOY=$RW/repo/realworld/deploy-estate.sh
EDGE=127.0.0.1:8443
IMAGE=localhost/rw-openssl:3

pass=0
fail=0
check() { # name, condition-exit-status, detail
  if [[ $2 == 0 ]]; then pass=$((pass + 1)); echo "PASS  $1: $3"; else fail=$((fail + 1)); echo "FAIL  $1: $3"; fi
}

podman image exists $IMAGE || printf 'FROM docker.io/library/alpine:latest\nRUN apk add --no-cache openssl curl\n' | podman build -q -t $IMAGE -f - >/dev/null
ossl() { podman run --rm --network host -v "$RW/pki:/pki:ro" $IMAGE "$@"; }

# One handshake; prints the protocol, the suite and the negotiated group, or the failure.
hello() {
  ossl sh -c "echo | openssl s_client -connect $EDGE -servername localhost -CAfile /pki/ca.pem -brief $* 2>&1" |
    grep -E 'Protocol version|Ciphersuite|group|Temp Key|alert|error|errno' | tr '\n' ' '
}
group_of() { grep -oE '(X25519MLKEM768|X25519|secp256r1|secp384r1|prime256v1|P-256)' <<<"$1" | head -1; }

read -r KEY PLAIN TLSAPI TLSKEY < <(python3 - <<'EOF'
import json
s = json.load(open("/opt/rw/state/rw-state.json"))
def first(profile):
    return next(a for a in s["apis"] if a["profile"] == profile and not a.get("gone") and a.get("productId") and s["keys"].get(a["productId"], {}).get("dev"))
p, t = first("rest-plain"), first("rest-backend-tls")
print(s["keys"][p["productId"]]["dev"]["primaryKey"], p["basePath"], t["basePath"], s["keys"][t["productId"]]["dev"]["primaryKey"])
EOF
)
STARTED=$(podman inspect rw-gw-edge-1 --format '{{.State.StartedAt}}')

# An HTTP exchange with the given curves; prints the status.
http() { # curves path key
  ossl curl -s -o /dev/null -w '%{http_code}' --cacert /pki/ca.pem --curves "$1" -H "x-api-key: $3" "https://localhost:8443$2"
}
health() { ossl curl -s --cacert /pki/ca.pem https://localhost:8443/healthz | python3 -c 'import json,sys; print(json.dumps(json.load(sys.stdin).get("tlsKeyExchange")))' 2>/dev/null || echo null; }

edge() { # key-exchange policy, or inherit
  bash $DEPLOY run realworld/gw.ts kx "$1" 2>&1 | grep -E '^\[kx\]|rror' || echo "!! the edge did not converge on $1" >&2
}

# The local TLS origin, as configured (`default`) or restricted to classical groups.
origin_tls() {
  local conf=$RW/config/origin-nginx.conf
  if [[ $1 == classical ]]; then
    sed 's/ssl_protocols/ssl_ecdh_curve secp384r1;\n    ssl_protocols/' "$RW/config/origin-nginx.conf" > "$RW/config/origin-nginx-classical.conf"
    conf=$RW/config/origin-nginx-classical.conf
  fi
  podman rm -f rw-origin-a-tls >/dev/null 2>&1
  podman run -d --name rw-origin-a-tls --network host --restart unless-stopped -v "$conf:/etc/nginx/nginx.conf:ro" -v "$RW/pki:/pki:ro" docker.io/library/nginx:1.30.9 >/dev/null
  for _ in $(seq 1 30); do curl -fsk -o /dev/null https://127.0.0.1:18443/healthz && return 0; sleep 1; done
}

echo "--- hybrid-preferred (the default)"
edge hybrid-preferred
out=$(hello -groups X25519MLKEM768); g=$(group_of "$out")
[[ $g == X25519MLKEM768 ]]; check "a post-quantum client negotiates X25519MLKEM768" $? "$out"
out=$(hello -groups P-384); g=$(group_of "$out")
[[ $g == secp384r1 ]]; check "a classical client still connects, on P-384" $? "$out"
for group in X25519 P-256; do
  out=$(hello -groups $group); ! grep -q 'Ciphersuite' <<<"$out"; check "a client with $group alone is refused" $? "$out"
done
out=$(hello -groups P-384:X25519MLKEM768); g=$(group_of "$out")
[[ $g == X25519MLKEM768 ]]; check "offered both, the hybrid group is preferred" $? "$out"
# The listener is TLS 1.3 only (gateway-qualification, "The gateway owns the public TLS
# connection"), so no TLS 1.2 suite — CBC, static RSA or otherwise — can be negotiated at all.
out=$(hello -tls1_2); grep -q 'protocol version' <<<"$out"; check "TLS 1.2 is refused with protocol_version" $? "$out"
out=$(hello -tls1_1); ! grep -q 'Ciphersuite' <<<"$out"; check "TLS 1.1 is refused" $? "$out"
for suite in TLS_AES_128_GCM_SHA256 TLS_AES_256_GCM_SHA384; do
  out=$(hello -ciphersuites $suite); grep -q "Ciphersuite: $suite" <<<"$out"; check "TLS 1.3 suite $suite is offered" $? "$out"
done
for suite in TLS_AES_128_CCM_SHA256 TLS_CHACHA20_POLY1305_SHA256; do
  out=$(hello -ciphersuites $suite); ! grep -q 'Ciphersuite' <<<"$out"; check "$suite is not" $? "$out"
done
status=$(http X25519MLKEM768 "$PLAIN/fast" "$KEY")
[[ $status == 200 ]]; check "an API call over X25519MLKEM768" $? "HTTP $status"
sleep 1
line=$(podman exec rw-gw-edge-1 sh -c 'tail -50 /var/lib/apim/access.log' 2>/dev/null | grep -o '"kxGroup":"[^"]*"' | tail -1)
[[ $line == '"kxGroup":"X25519MLKEM768"' ]]; check "the access line names the negotiated group" $? "${line:-no tls.kxGroup in the last access lines}"
h=$(health); grep -q '"policy": "hybrid-preferred"' <<<"$h" && grep -q '"controlPlane": "hybrid-preferred"' <<<"$h"
check "/healthz reports the policy, the control-plane leg's and per-group handshakes" $? "$h"

echo "--- hybrid-only"
edge hybrid-only
h=$(health); grep -q '"policy": "hybrid-only"' <<<"$h"; check "/healthz reports the policy the document chose" $? "$h"
failed() { grep -oE '"failed": [0-9]+' <<<"$1" | grep -oE '[0-9]+'; }
before=$(failed "$h")
out=$(hello -groups P-384); ! grep -q 'Ciphersuite' <<<"$out"; check "a classical client is refused" $? "$out"
out=$(hello -groups X25519MLKEM768); [[ $(group_of "$out") == X25519MLKEM768 ]]; check "a post-quantum client connects" $? "$out"
# The counters run for the life of the process, across policy changes, so the refusal is the rise.
h=$(health); after=$(failed "$h"); (( ${after:-0} > ${before:-0} )); check "the refused handshake is counted as failed" $? "failed $before → $after"
# The origin's NGINX speaks ML-KEM (OpenSSL 3.5), so it is reached as it is; then it is restricted
# to the classical groups, and hybrid-only must not downgrade the backend leg either — the failure
# surfaces as a transport failure.
status=$(http X25519MLKEM768 "$TLSAPI/tls" "$TLSKEY")
[[ $status == 200 ]]; check "a TLS backend that speaks ML-KEM is reached" $? "HTTP $status"
origin_tls classical
status=$(http X25519MLKEM768 "$TLSAPI/tls" "$TLSKEY")
[[ $status == 502 ]]; check "a TLS backend without ML-KEM fails as a transport failure, not a downgrade" $? "HTTP $status"
status=$(http X25519MLKEM768 "$PLAIN/fast" "$KEY")
[[ $status == 200 ]]; check "a plain-HTTP backend is unaffected" $? "HTTP $status"

echo "--- classical"
edge classical
out=$(hello -groups X25519MLKEM768); ! grep -q 'Ciphersuite' <<<"$out"; check "a post-quantum-only client is refused" $? "$out"
out=$(hello -groups X25519MLKEM768:P-384); [[ $(group_of "$out") == secp384r1 ]]; check "offered both, P-384 is chosen" $? "$out"
status=$(http P-384 "$TLSAPI/tls" "$TLSKEY")
[[ $status == 200 ]]; check "the classical-only TLS backend is reached classically" $? "HTTP $status"

echo "--- back to the default"
origin_tls default
edge inherit
out=$(hello -groups X25519MLKEM768:P-384); [[ $(group_of "$out") == X25519MLKEM768 ]]; check "cleared, the inherited default prefers the hybrid group again" $? "$out"
now=$(podman inspect rw-gw-edge-1 --format '{{.State.StartedAt}}')
[[ $now == "$STARTED" ]]; check "every policy change applied without restarting the edge" $? "started $STARTED, now $now"
echo
echo "[tls] $pass passed, $fail failed"
[[ $fail == 0 ]]
