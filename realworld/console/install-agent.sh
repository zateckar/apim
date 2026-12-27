#!/usr/bin/env bash
# agent.py as a service of this host, from a clone whose estate stands and /root/rw.env. Run again after a pull.
# It may read what it reports and write one file; a tenth of a CPU and 80 MB are its limits. To remove it:
#   systemctl disable --now rw-console-agent && rm /etc/systemd/system/rw-console-agent.service
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
mkdir -p .secrets/rw/watch
cat >/etc/systemd/system/rw-console-agent.service <<EOF
[Unit]
Description=Real-world soak of the API gateways: this host's report to the console ($PWD/realworld/console)
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0
[Service]
WorkingDirectory=$PWD
ExecStart=/bin/bash -c '. /root/rw.env; exec python3 realworld/console/agent.py'
Environment=PYTHONDONTWRITEBYTECODE=1
Restart=always
RestartSec=15
Nice=15
CPUQuota=10%
MemoryMax=80M
OOMScoreAdjust=900
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
ReadWritePaths=$PWD/.secrets/rw/watch
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable -q rw-console-agent
systemctl restart rw-console-agent
