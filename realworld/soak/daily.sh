#!/usr/bin/env bash
# Once a day on each host of the soak: no secret of the estate stands in any log, and the newest backup restores.
# The result is .secrets/rw/watch/daily.json, which watch.py turns into alarms.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
lab=$PWD/.secrets/rw
engine=$(command -v podman || command -v docker)
project=${RW_PROJECT:-apim}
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
for name in $("$engine" ps --format '{{.Names}}' | grep -E "^$project-(control-plane|gateway|ingress|edge|dev-[0-9]|test-1|prod-1)"); do
  # The count and the head of the first line it stands in, never the secret.
  lines=$("$engine" logs --since 25h "$name" 2>&1 | grep -cFf "$words" || true)
  found=$(jq -c --arg n "$name" --argjson c "${lines:-0}" '.[$n] = $c' <<<"$found")
done

restore=null
cp=$project-control-plane-1
if "$engine" inspect "$cp" >/dev/null 2>&1; then
  restore=$("$engine" exec "$cp" sh -c 'dir=${BACKUP_DIR:-/data/backups}; new=$(ls -t "$dir"/*.sqlite | head -1); [ -n "$new" ] && bun run scripts/restore-drill.ts "$new" /data/kek.key' 2>&1 | tail -1 || true)
  restore=$(jq -c '. + {ok: true}' <<<"$restore" 2>/dev/null || jq -nc --arg e "$restore" '{ok: false, error: $e[0:300]}')
fi
jq -nc --arg at "$(date -u +%FT%TZ)" --argjson words "$(wc -l <"$words")" --argjson secrets "$found" --argjson restore "$restore" \
  '{at: $at, words: $words, secrets: $secrets, restore: $restore}' >"$lab/watch/daily.new"
mv "$lab/watch/daily.new" "$lab/watch/daily.json"
cat "$lab/watch/daily.json"
