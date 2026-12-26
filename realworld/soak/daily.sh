#!/usr/bin/env bash
# Once a day on each host of the soak: no secret of the estate stands in any log, and the newest backup restores.
# The result is .secrets/rw/watch/daily.json, which watch.py turns into alarms.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
lab=$PWD/.secrets/rw
engine=$(command -v podman || command -v docker)
project=${RW_PROJECT:-apim}
# By its labels: compose on podman leaves a replaced container the name "<old id>_apim-gateway-1".
name() { "$engine" ps -a --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$1" --format '{{.Names}}' | head -1; }
mkdir -p "$lab/watch"
umask 077
words=$(mktemp); trap 'rm -f "$words"' EXIT
{
  [[ ! -f $lab/state.json ]] || jq -r '.. | objects | .primaryKey?, .secondaryKey? | strings' "$lab/state.json"
  [[ ! -f $lab/state.json ]] || jq -r '.passwords[]' "$lab/state.json"
  cat "$lab"/admin-password* .secrets/dev-* .secrets/test-* .secrets/prod-* 2>/dev/null || true
  # What the backends are called with, and the head of every key and token.
  printf '%s\n' rw-backend-secret introspection-secret rw-client-secret cmVhbC13b3JsZC1zaWduaW5nLWtleQ 'BEGIN PRIVATE KEY' 'BEGIN EC PRIVATE KEY' eyJhbGciOi
} | tr -d '\r' | awk 'length >= 10' | sort -u >"$words"

found='{}'
for service in control-plane gateway ingress edge dev-2 dev-3 test-1 prod-1; do
  name=$(name $service)
  [[ -n $name ]] || continue
  # How many lines hold one, never which.
  lines=$("$engine" logs --since 25h "$name" 2>&1 | grep -cFf "$words" || true)
  found=$(jq -c --arg n "$service" --argjson c "${lines:-0}" '.[$n] = $c' <<<"$found")
done

restore=null
cp=$(name control-plane)
if [[ -n $cp ]]; then
  restore=$("$engine" exec "$cp" sh -c 'dir=${BACKUP_DIR:-/data/backups}; new=$(ls -t "$dir"/*.sqlite | head -1); [ -n "$new" ] && bun run scripts/restore-drill.ts "$new" /data/kek.key' 2>&1 | tail -1 || true)
  restore=$(jq -c '. + {ok: true}' <<<"$restore" 2>/dev/null || jq -nc --arg e "$restore" '{ok: false, error: $e[0:300]}')
fi
jq -nc --arg at "$(date -u +%FT%TZ)" --argjson words "$(wc -l <"$words")" --argjson secrets "$found" --argjson restore "$restore" \
  '{at: $at, words: $words, secrets: $secrets, restore: $restore}' >"$lab/watch/daily.new"
mv "$lab/watch/daily.new" "$lab/watch/daily.json"
cat "$lab/watch/daily.json"
