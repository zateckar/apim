#!/usr/bin/env bash
set -euo pipefail
mount=/mnt/d/DEV/apim
source_dir=$mount/tools/production-validation
state=/opt/apim-validation/state
out=$state/go-qualification
work=$out/secure
bun=$state/bun-1.4.5
wsl=/mnt/c/Windows/System32/wsl.exe
runtime=${1:-rust}
[[ $runtime == rust || $runtime == go127 ]]
prefix=apim-go-qualification
proxy=$prefix-nginx
bash "$mount/.data/estate-go-lab.sh" "$runtime"
bash "$source_dir/estate-secure-measure.sh" smoke "$runtime-fault-smoke" 4
cfg=$out/nginx.conf
original=$(mktemp "$work/original-nginx.XXXXXX")
cp "$cfg" "$original"
affected=("$prefix-$runtime-a" "$prefix-$runtime-c" "$prefix-$runtime-e" "$prefix-$runtime-g")
label=$runtime-failover
events=$work/$label.events
stamp=$(date -u +%H%M%S)
audit=$work/audit/exchanges.sqlite
probe=$source_dir/estate-replay-probe.ts
reload() {
  docker exec "$proxy" nginx -t
  docker exec "$proxy" nginx -s reload
}
remote() { "$wsl" -d APIM-Gateway-A -u root --cd / -- "$@"; }
restore() {
  remote docker start "${affected[@]}" >/dev/null
  for port in 19181 19184 19186 19188; do
    for _ in {1..100}; do if curl -fsS -m2 "http://127.0.0.1:$port/readyz" >/dev/null 2>&1; then break; fi; sleep .25; done
    curl -fsS -m2 "http://127.0.0.1:$port/readyz" >/dev/null
  done
}
restore_config() {
  cat "$original" > "$cfg"
  reload
  rm "$original"
}
finish() {
  restore
  restore_config
}
event() { printf '%s %s\n' "$(date -u +%FT%T.%3NZ)" "$*" | tee -a "$events"; }
trap finish EXIT
: > "$events"
"$bun" "$probe" render "$work/routes.json" "$work/replay-nginx.conf" \
  "$source_dir/estate-nginx.conf,$source_dir/estate-nginx-replay.inc.in" "$stamp"
cat "$work/replay-nginx.conf" > "$cfg"
reload
sleep .5
"$bun" "$probe" guard "$work/routes.json" "$work/$label-guard.json" "$audit"
APIM_FIXED_INGRESS=http://127.0.0.1:19090 bash "$source_dir/estate-secure-measure.sh" failover "$label" 90 &
load=$!
event "500 POST/s test starting"
sleep 23
pids=()
for port in 19089 19090 19091; do
  rm -f "$work/$label-$port.ready"
  "$bun" "$probe" hold "$work/routes.json" "$work/$label-$port.json" "$audit" "$port" "$work/$label-$port.ready" &
  pids+=("$!")
done
for _ in {1..150}; do
  if [[ -s $work/$label-19089.ready && -s $work/$label-19090.ready && -s $work/$label-19091.ready ]]; then break; fi
  sleep .02
done
test -s "$work/$label-19089.ready" && test -s "$work/$label-19090.ready" && test -s "$work/$label-19091.ready"
event "Both held POSTs committed and first SSE event reached client"
remote docker kill --signal KILL "${affected[@]}" >/dev/null
event "All four data-plane A gateway processes SIGKILLed"
for pid in "${pids[@]}"; do wait "$pid"; done
sleep 30
restore
event "Data-plane A processes ready again"
wait "$load"
sleep 2
docker cp "$proxy:/tmp/apim-replay-access.log" "$work/access.log"
{
  for port in 19089 19090 19091; do
    cohort=$(cat "$work/$label-$port.ready")
    awk -v cohort="$cohort" '$1 == cohort' "$work/access.log"
  done
  cohort=$("$bun" -e 'console.log((await Bun.file(process.argv[1]).json()).cohort)' "$work/$label.json")
  awk -v cohort="$cohort" '
    $1 == cohort {
      status[$3]++
      if (index($4, ",")) { retried++; if (retried <= 10) print }
      if ($3 != 200 && (++errors <= 20)) print
    }
    END {
      for (code in status) print "Client HTTP " code ": " status[code]
      print "Requests with more than one gateway attempt: " (retried + 0)
    }' "$work/access.log"
} | tee "$mount/reports/gateway-secure-$label-ingress.txt"
cp "$events" "$mount/reports/gateway-secure-$label-events.txt"
for part in guard 19089 19090 19091; do cp "$work/$label-$part.json" "$mount/reports/gateway-secure-$label-$part.json"; done
restore_config
trap - EXIT
"$bun" -e '
const [load, before, replay, stream] = await Promise.all(process.argv.slice(1).map(file => Bun.file(file).json()));
if (load.offered !== 45000 || load.verified !== load.offered || load.origin.duplicateCommits !== 0 ||
    load.origin.missingDispatched !== 0 || before.status !== 502 || before.origin.attempts !== 1 ||
    replay.status !== 200 || !replay.verified || replay.origin.attempts !== 2 ||
    stream.status !== 200 || stream.verified || stream.origin.attempts !== 1) process.exit(1);' \
  "$work/$label.json" "$work/$label-19089.json" "$work/$label-19090.json" "$work/$label-19091.json"
