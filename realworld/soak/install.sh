#!/usr/bin/env bash
# The endless soak on this host, from a clone whose estate stands (../compose-estate.sh) and /root/rw.env with its
# variables: the watcher, the daily checks and the nightly interruptions, and where RW_GATEWAYS is not set the driver,
# its browser and rw-soak-status as well. Run again after a pull.
#
#   bash realworld/soak/install.sh          all of it
#   bash realworld/soak/install.sh watch    the watcher alone: a host with a gateway or a heavy driver that nothing interrupts by plan
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
. /root/rw.env
unit() { cat >"/etc/systemd/system/$1"; }
# job NAME CALENDAR TIMEOUT COMMAND
job() {
  unit "rw-soak-$1.service" <<EOF
[Unit]
Description=Real-world soak of the API gateways: $1 ($PWD/realworld/soak)
[Service]
Type=oneshot
WorkingDirectory=$PWD
TimeoutStartSec=$3
Nice=10
ExecStart=/bin/bash -c '. /root/rw.env; exec $4'
EOF
  unit "rw-soak-$1.timer" <<EOF
[Unit]
Description=Real-world soak of the API gateways: $1
[Timer]
OnCalendar=$2
AccuracySec=1s
[Install]
WantedBy=timers.target
EOF
  timers+=" rw-soak-$1.timer"
}
timers=
job watch '*:4/10 UTC' 5min 'python3 realworld/soak/watch.py'
if [[ ${1:-} != watch ]]; then
job daily '*-*-* 04:30 UTC' 30min 'bash realworld/soak/daily.sh'
job night '*-*-* 02:00 UTC' 2h 'bash realworld/soak/night.sh'
fi
if [[ ${1:-} != watch && -z ${RW_GATEWAYS:-} ]]; then
  bash realworld/soak/night.sh plan
  ln -sf "$PWD/realworld/soak/status.sh" /usr/local/bin/rw-soak-status
  # Half of what the driver changes, it changes at the portal's screens.
  bash realworld/compose-estate.sh browser
  unit rw-soak.service <<EOF
[Unit]
Description=Real-world soak of the API gateways: the load driver ($PWD/realworld)
After=network-online.target podman.socket podman-restart.service
Wants=network-online.target
StartLimitIntervalSec=0
[Service]
WorkingDirectory=$PWD
Environment=RW_RPS=8 RW_EDGE_RPS=1 RW_DURATION_SEC=0 RW_LOG=/rw/soak.jsonl RW_LIVE=/rw/live.json RW_WINDOW_SEC=300 RW_CHURN_INTERVAL_MS=60000 RW_PLANNED=/rw/planned.json RW_BROWSER=ws://rw-browser:3000/ RW_PLAYWRIGHT=/rw/browser/node_modules/playwright-core RW_PICTURES=/rw/pictures "RW_RUN_ARGS=--name rw-soak --replace --memory 900m"
ExecStart=/bin/bash -c '. /root/rw.env; exec bash realworld/compose-estate.sh run realworld/load.ts --churn'
ExecStop=/usr/bin/podman stop -t 60 rw-soak
Restart=always
RestartSec=20
TimeoutStopSec=90
[Install]
WantedBy=multi-user.target
EOF
fi
systemctl daemon-reload
# shellcheck disable=SC2086
systemctl enable -q --now $timers
[[ ${1:-} == watch || -n ${RW_GATEWAYS:-} ]] || systemctl enable -q rw-soak
bash realworld/console/install-agent.sh
systemctl list-timers --no-pager 'rw-soak-*'
