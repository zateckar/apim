#!/usr/bin/env bash
# rw-soak-status [hours]: what is wrong on either host, the soak's totals over the last hours (24), and what was left out.
# On the host of the driver. The first line is the one to read: "no alarm", or every alarm there is.
set -euo pipefail
cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../.."
. /root/rw.env
lab=$PWD/.secrets/rw
since=$(date -u -d "-${1:-24} hours" +%Y-%m-%dT%H:%M:%S)
second=$(curl -s -m 10 --cacert "$lab/pki/ca.pem" "$RW_GATEWAY_BASE/watch.json" || true)
[[ $second == {* ]] || second='{"host":"the second host","alarms":["it does not answer /watch.json"],"containers":{}}'
hosts=$(jq -c . "$lab/watch/watch.json" <(echo "$second"))
jq -rs '[.[] | .host as $h | (if .at and (now - (.at | fromdate)) > 1800 then ["its watcher last looked \(.at)"] else [] end + .alarms)[] | "ALARM \($h): \(.)"] | if length == 0 then "no alarm" else .[] end' <<<"$hosts"
{ cat "$lab"/soak.jsonl.1 "$lab/soak.jsonl" 2>/dev/null || true; } | jq -s -c --arg s "$since" '
  map(select(.at > $s)) | {
    windows: length, first: .[0].at, last: .[-1].at, runs: ([.[].run] | unique | length),
    requests: ([.[].count] | add), passed: ([.[].pass] | add), failed: (map(.fail + .errors) | add), refused: ([.[].refused // 0] | add),
    planned: ([.[].planned // 0] | add), inFlux: ([.[].flux] | add), audited: ([.[].audited] | add), notOnce: ([.[].notOnce[]] | length),
    late: .[-1].late, shed: .[-1].shed, apis: .[-1].apis, driverMb: .[-1].rssMb,
    plainP95: ([.[].plainP95 // empty] | sort | if length == 0 then null else {median: .[length / 2 | floor], worst: .[-1]} end),
    edge: (.[-1].edge // null | if . then {ran: .n, failed, planned, cases: "\(.cases) of \(.of)", failing} else null end),
    failures: ([.[].failures[]] | .[-12:]),
    churn: ((.[-1].churn // {}) | with_entries(.value |= {n, failed, skipped, maxMs: .propagationMsMax, errors})) }'
jq -r '"\(.host): disk \(.diskPct) %, daily checks \(.daily.at // "not yet")\(if .daily.restore then ", backup restores: \(.daily.restore.ok)" else "" end)",
  (.containers | to_entries[] | "  \(.key) \(.value.mb) MB, \(.value.fds) files, up \((now - .value.started) / 3600 | floor) h\(if .value.gateway then ", served \(.value.gateway.served), peak \(.value.gateway.peak) at once" else "" end)")' <<<"$hosts"
systemctl is-active rw-soak
