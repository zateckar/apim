#!/usr/bin/env bash
# The heavy load, for good: a driver on each of several hosts, all calling one gateway on APIs of their own, which no change of
# the soak's driver touches, and whose backends are on other machines again. So the gateway's machine does nothing but be the
# gateway, and every call and every backend is across a real network. Or one driver on the gateway's own host, with the backends
# there too: nothing leaves the machine then, and nothing is paid for traffic. On each driver's host, from a clone whose estate
# stands (../compose-estate.sh); run again after a pull. To remove it: systemctl disable --now rw-heavy
#
#   bash realworld/soak/heavy.sh             the driver as a service of this host
#   bash realworld/soak/heavy.sh backends    on the portal's host: moves the APIs' backends to where heavy.env has them
#   bash realworld/soak/heavy.sh try <calls a second> <seconds>    one run by hand beside the service, and what came of it
#
# Two files of .secrets/rw, the same on every host:
#   heavy.json  the APIs and their keys. Made on the portal's host: RW_STATE=/rw/heavy.json RW_NAMES=rw-h RW_ENVIRONMENTS=dev
#               RW_COUNT=129 with estate.ts beside /rw/state.json, then publish, then subscribe; three quarters of the profiles are
#               in 129. To the others without its passwords.
#   heavy.env   RW_HEAVY_GATEWAY, the gateway's address, and where the backends are: RW_ORIGIN_PEERS, RW_ORIGIN_OWN, RW_ORIGIN_AWAY,
#               RW_BULK_PEERS, RW_ORIGIN_AUDIT_URL (profiles.ts, wire.ts). It replaces what /root/rw.env says of the soak's own.
#               With the gateway's address alone the backends are the ones on the gateway's host.
# And of this host alone, in /root/rw.env:
#   RW_HEAVY_RPS     calls a second, each kind as often as profiles.ts counts it
#                    Measured 2026-12-27, a gateway on four CPUs and two-CPU machines around it: 750/s in all with every answer right and
#                    the gateway's machine half idle; at 1,400/s the machine of the heavy documents was the first to have no CPU left
#   RW_HEAVY_LARGE   how much of the heavy documents' share it sends, 1 unless said. Four fifths of the bytes of a full mix are theirs,
#                    and between two regions Azure takes $0.02 for each gigabyte: 400 calls/s of the full mix across would be $500 a day
#   RW_HEAVY_CPUS    what it may take of the CPU on a host that is somebody else's, or lives on CPU credits
# Its lines are in .secrets/rw/heavy.jsonl; the console has it where console.json gives the host "heavy": "rw-h".
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
lab=$PWD/.secrets/rw
. /root/rw.env
unset RW_ORIGIN_PEERS RW_ORIGIN_OWN RW_ORIGIN_AWAY RW_BULK_PEERS RW_ORIGIN_AUDIT_URL RW_TLS_URL RW_FIRST_SHARE RW_SERVER_HOSTS
. "$lab/heavy.env"
engine=$(command -v podman || command -v docker)
# A gateway of this host is called inside the deployment's network, at the address compose-estate.sh gives its NGINX there: the
# name is one of the public address, and what goes there is counted and paid for as if it had left.
at=${RW_HEAVY_GATEWAY#*://}; at=${at%%[:/]*}
here=; [[ $at != "${RW_EDGE_HOST:-}" ]] || here=172.30.251.2

# compose-estate.sh reads no rw.env itself, so what is exported here stands.
drive() { # name calls-a-second seconds more-variables...
  local name=$1; export RW_RPS=$2 RW_DURATION_SEC=$3; shift 3
  export RW_WEIGHTED=1 RW_LARGE_SHARE=${RW_HEAVY_LARGE:-1} RW_MAX_IN_FLIGHT=3000 RW_STATE=/rw/heavy.json RW_PLANNED=/rw/heavy-planned.json \
    RW_GATEWAY_URL=$RW_HEAVY_GATEWAY RW_RUN_NETWORK=${RW_PROJECT:-apim}_apim "$@"
  # Bun sends 256 requests at a time and keeps the others waiting, unseen: at 600 calls/s of the full mix 2,900 stood there (2027-01-01).
  export RW_RUN_ARGS="--name $name -e BUN_CONFIG_MAX_HTTP_REQUESTS=$RW_MAX_IN_FLIGHT --memory ${RW_HEAVY_MEMORY:-3g} --cpu-shares ${RW_HEAVY_SHARES:-512}${RW_HEAVY_CPUS:+ --cpus $RW_HEAVY_CPUS}${here:+ --add-host $at:$here}"
  bash realworld/compose-estate.sh run realworld/load.ts
}

case ${1:-} in
run)
  : "${RW_HEAVY_RPS:?calls a second}"
  drive rw-heavy "$RW_HEAVY_RPS" 0 RW_WINDOW_SEC=300 RW_REPORT=/rw/heavy-report.json RW_LOG=/rw/heavy.jsonl RW_LIVE=/rw/heavy-live.json RW_LIVE_CALLS=0 ;;
try)
  "$engine" rm -f rw-try >/dev/null 2>&1 || true
  drive rw-try "${2:?calls a second}" "${3:?seconds}" RW_REPORT=/rw/heavy-try.json >"$lab/heavy-try.log" 2>&1 || { tail -5 "$lab/heavy-try.log"; exit 1; }
  python3 - "$lab/heavy-try.json" <<'EOF'
import json, sys
r = json.load(open(sys.argv[1]))
print(json.dumps({"rps": r["achievedRps"], "late": r["late"], "shed": r["shed"], **{k: v for k, v in r["totals"].items() if v}, "audited": r["audit"]["checked"], "notOnce": len(r["audit"]["wrong"])}))
for row in r["rows"]:
    if row["fail"] + row["errors"] + row["refused"]:
        print(" ", row["profile"], {k: row[k] for k in ("count", "fail", "errors", "refused")}, [s[:240] for s in row["samples"][:2]])
print("  p50/p95/p99 ms:", ", ".join(f'{row["profile"]} {row["p50"]}/{row["p95"]}/{row["p99"]}' for row in r["rows"] if row["profile"] in ("rest-plain", "rest-cache", "json-500k", "soap-500k", "soap-5m")))
EOF
  ;;
backends)
  export RW_STATE=/rw/heavy.json RW_NAMES=rw-h RW_ENVIRONMENTS=dev RW_GATEWAY_URL=$RW_HEAVY_GATEWAY
  bash realworld/compose-estate.sh run realworld/estate.ts backends ;;
'')
  : "${RW_HEAVY_RPS:?calls a second}" "${RW_HEAVY_GATEWAY:?the address of the gateway}"
  [[ -s $lab/heavy.json ]] || { echo ".secrets/rw/heavy.json is not there"; exit 1; }
  # What night.sh does to these backends; to the gateway itself it does nothing. It never runs on a host that has them all.
  if [[ $here ]]; then echo '[]' >"$lab/heavy-planned.json"; else printf '[\n{"at":"02:35","minutes":2,"gateway":"%s","what":"backend restart"},\n{"at":"02:55","minutes":11,"gateway":"%s","what":"a slow and lossy network"}\n]\n' "$RW_HEAVY_GATEWAY" "$RW_HEAVY_GATEWAY" >"$lab/heavy-planned.json"; fi
  cat >/etc/systemd/system/rw-heavy.service <<EOF
[Unit]
Description=Real-world soak of the API gateways: a driver of the heavy load ($PWD/realworld)
After=network-online.target docker.service podman.socket
Wants=network-online.target
StartLimitIntervalSec=0
[Service]
WorkingDirectory=$PWD
ExecStartPre=-$engine rm -f rw-heavy
ExecStart=/bin/bash realworld/soak/heavy.sh run
ExecStop=$engine stop -t 60 rw-heavy
Restart=always
RestartSec=20
TimeoutStopSec=90
[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable -q rw-heavy
  systemctl restart rw-heavy
  bash realworld/console/install-agent.sh ;;
*) sed -n '2,24p' "$0"; exit 2 ;;
esac
