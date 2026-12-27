#!/usr/bin/env bash
# A second driver, on a host of gateways that belongs to the test: a heavy load for good, on a gateway beside it and on
# APIs of its own, which no change of the first driver touches. From a clone whose gateways stand (../compose-estate.sh)
# and /root/rw.env with RW_HEAVY_RPS. Run again after a pull. To remove it: systemctl disable --now rw-heavy
#
#   on the portal's host:  RW_STATE=/rw/heavy.json RW_NAMES=rw-h RW_ENVIRONMENTS=dev RW_COUNT=129, no RW_ORIGIN_PEERS, and
#                          estate.ts beside /rw/state.json, then publish, then subscribe; three quarters of the profiles are in 129
#   here:                  .secrets/rw/heavy.json from there, without its passwords; then  bash realworld/soak/heavy.sh
#
# RW_HEAVY_RPS   calls a second, each kind as often as profiles.ts counts it. What the machine takes was measured first:
#                zeta's four CPUs did 550 with every answer right (2026-12-27), and it runs 400.
# Its lines are in .secrets/rw/heavy.jsonl; the console has it where console.json gives the host "heavy": "rw-h".
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
. /root/rw.env
: "${RW_HEAVY_RPS:?calls a second}" "${RW_EDGE_HOST:?the name of this host}"
[[ -s .secrets/rw/heavy.json ]] || { echo ".secrets/rw/heavy.json is not there"; exit 1; }
engine=$(command -v podman || command -v docker)
gateway=${RW_GATEWAYS%% *}
# The edge at its address inside the network: by the public one every call would cross the provider's network twice.
cat >/etc/systemd/system/rw-heavy.service <<EOF
[Unit]
Description=Real-world soak of the API gateways: the heavy load ($PWD/realworld)
After=network-online.target docker.service podman.socket
Wants=network-online.target
StartLimitIntervalSec=0
[Service]
WorkingDirectory=$PWD
Environment=RW_RPS=$RW_HEAVY_RPS RW_WEIGHTED=1 RW_MAX_IN_FLIGHT=3000 RW_DURATION_SEC=0 RW_WINDOW_SEC=300 RW_STATE=/rw/heavy.json RW_REPORT=/rw/heavy-report.json RW_LOG=/rw/heavy.jsonl RW_LIVE=/rw/live.json RW_LIVE_CALLS=0
Environment=RW_GATEWAY_URL=https://$RW_EDGE_HOST:$RW_PORT/$gateway "RW_RUN_ARGS=--name rw-heavy --memory 3g --cpu-shares 512 --add-host $RW_EDGE_HOST:172.30.251.2"
ExecStartPre=-$engine rm -f rw-heavy
ExecStart=/bin/bash -c '. /root/rw.env; exec bash realworld/compose-estate.sh run realworld/load.ts'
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
bash realworld/console/install-agent.sh
