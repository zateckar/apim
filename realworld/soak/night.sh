#!/usr/bin/env bash
# The interruptions of one night on this host of the soak, each at a set minute, in UTC. What they may cost is in the
# windows the driver reads (planned.ts, `plan` below); a step without a window has to cost nothing.
#
#   night.sh            wait for each step's minute and run it: rw-soak-night.timer starts this at 02:00
#   night.sh plan       write the windows of both hosts to .secrets/rw/planned.json, on the host of the driver
#   night.sh once <minutes> <what>
#                       a window for everything from now on, once, on the host of the driver: before a roll-out, and half a
#                       minute before its first restart, as the driver reads the file that often
#   night.sh <step>     run one step now
set -euo pipefail
# With it, podman takes this job's systemd service for the container's own and leaves the container's log helper (conmon)
# inside it: systemd killed the helpers when the job ended, and with them the logs of three gateways (2026-12-27).
unset INVOCATION_ID
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
lab=$PWD/.secrets/rw
engine=$(command -v podman || command -v docker)
project=${RW_PROJECT:-apim}
say() { echo "$(date -u +%FT%TZ) $*"; }
# By its labels: compose on podman leaves a replaced container the name "<old id>_apim-gateway-1".
name() { "$engine" ps -a --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$1" --format '{{.Names}}' | head -1; }
# A gateway may take 255 s to finish what it has: its windows are seven minutes for that.
restart() { "$engine" restart -t 255 "$(name "$1")" >/dev/null; }

plan() {
  local api=${RW_GATEWAY_URL%%,*} edge=${RW_GATEWAY_URL##*,} windows
  windows="$(printf '{"at":"%s","minutes":%s,"gateway":"%s","what":"%s"},\n' \
    02:00 7 "$api" "gateway restart" \
    02:15 4 portal "portal restart" \
    02:20 11 portal "portal stopped" \
    02:22 7 "$api" "gateway restart without its portal" \
    02:35 2 "$api" "backend restart")"
  [[ -z ${RW_TLS_URL:-} ]] || windows+="$(printf '\n{"at":"02:40","minutes":7,"gateway":"%s","what":"gateway restart"},' "$RW_TLS_URL")"
  windows+="$(printf '\n{"at":"03:10","minutes":7,"day":0,"gateway":"%s","what":"gateway restart"}' "$edge")"
  # The second host's network is slow and loses packets then (degrade below), and every gateway has backends there.
  windows+=$',\n{"at":"02:55","minutes":11,"gateway":"*","what":"a slow and lossy network"}'
  # Those of a date stay as they are.
  local dated; dated=$(grep '"on":' "$lab/planned.json" 2>/dev/null | sed 's/,$//; s/$/,/' || true)
  printf '[\n%s%s\n]\n' "${dated:+$dated$'\n'}" "$windows" >"$lab/planned.json.new"
  mv "$lab/planned.json.new" "$lab/planned.json"
}

once() { # minutes what
  [[ $1 =~ ^[0-9]+$ && -n $2 && $2 != *[\"\\]* ]] || { echo "night.sh once <minutes> <what>" >&2; return 2; }
  # The first line is the bracket, and there is always one of every night after it.
  sed "1a {\"at\":\"$(date -u +%H:%M)\",\"on\":\"$(date -u +%F)\",\"minutes\":$1,\"gateway\":\"*\",\"what\":\"$2\"}," "$lab/planned.json" >"$lab/planned.json.new"
  mv "$lab/planned.json.new" "$lab/planned.json"
}

# A new certificate for the ingress's names, and NGINX told to read it: no connection may notice.
renew() {
  local dir san; dir=$(mktemp -d)
  san=$(openssl x509 -in "$lab/pki/gateway.pem" -noout -ext subjectAltName | tail -1 | tr -d ' ' | sed 's/IPAddress:/IP:/g')
  openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout "$dir/key" -subj "/CN=rw-ingress" -out "$dir/csr" 2>/dev/null
  printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=%s\n' "$san" >"$dir/ext"
  openssl x509 -req -in "$dir/csr" -CA "$lab/pki/ca.pem" -CAkey "$lab/pki/ca.key" -set_serial "0x5$(openssl rand -hex 8)" -sha256 -days 90 -extfile "$dir/ext" -out "$dir/crt" 2>/dev/null
  # Written over, not replaced: a bind mount keeps the file it was given.
  cat "$dir/key" >"$lab/pki/gateway.key"; cat "$dir/crt" >"$lab/pki/gateway.pem"
  cat "$dir/key" >"$lab/tls/tls.key"; cat "$dir/crt" "$lab/pki/ca.pem" >"$lab/tls/tls.crt"
  rm -rf "$dir"
  "$engine" exec "$(name ingress)" nginx -s reload
}

# 40 ms and 1 % loss on what the second host's NGINX sends, for ten minutes; nothing else on the host is touched.
degrade() {
  local pid; pid=$("$engine" inspect -f '{{.State.Pid}}' "$(name edge)")
  nsenter -t "$pid" -n tc qdisc add dev eth0 root netem delay 40ms 10ms loss 1%
  sleep "${RW_DEGRADE_SEC:-600}"
  nsenter -t "$pid" -n tc qdisc del dev eth0 root
}

step() {
  say "$1"
  case $1 in
  gateway) restart gateway ;;
  renew) renew ;;
  portal) restart control-plane ;;
  stop-portal) "$engine" stop -t 30 "$(name control-plane)" >/dev/null ;;
  start-portal) "$engine" start "$(name control-plane)" >/dev/null ;;
  backend) restart rw-origin-b ;;
  tls-gateway) restart "$RW_TLS_GATEWAY" ;;
  reload) "$engine" exec "$(name edge)" nginx -s reload ;;
  degrade) degrade ;;
  edge-gateway) restart dev-2 ;;
  *) echo "no step $1" >&2; return 2 ;;
  esac
  say "$1 done"
}
# at HH:MM step: one that fails is said, and does not keep the next from its minute.
at() {
  local left=$(($(date -u -d "$1" +%s) - $(date -u +%s)))
  ((left > -60)) || { say "$2 skipped: $1 has passed"; return 0; }
  ((left <= 0)) || sleep "$left"
  step "$2" || say "$2 FAILED"
}

case ${1:-} in
plan) plan ;;
once) once "${2:-}" "${3:-}" ;;
'')
  if [[ -z ${RW_GATEWAYS:-} ]]; then
    at 02:00 gateway; at 02:10 renew; at 02:15 portal
    # Its gateway has to come back from the configuration it kept.
    at 02:20 stop-portal; at 02:22 gateway; at 02:29 start-portal
    at 02:35 backend
  else
    [[ -z ${RW_TLS_GATEWAY:-} ]] || at 02:40 tls-gateway
    at 02:50 reload; at 02:55 degrade
    # Once a week, so that a leak of days has days to show.
    [[ $(date -u +%w) != 0 ]] || at 03:10 edge-gateway
  fi ;;
*) step "$1" ;;
esac
