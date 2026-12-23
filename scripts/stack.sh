#!/usr/bin/env bash
# The local stack: the upstreams (the petstore backend twice, an MCP server, an A2A agent and a
# simulated Kafka REST proxy), the control plane, and four gateways (two in DEV, one in TEST, one in
# PROD). It runs on Linux, because the gateway compiles there only. On Windows that is the WSL VM, and
# scripts/stack.ps1 is the way in.
#
#   bash scripts/stack.sh setup             once: Bun and Rust, at the versions CI uses
#   bash scripts/stack.sh run [--rebuild]   everything, in the foreground until it is stopped;
#                                           --rebuild also seeds again
#   bash scripts/stack.sh wait              follow a start until the stack is up or has failed
#   bash scripts/stack.sh status | down
#   bash scripts/stack.sh gateway NAME      one more gateway, its settings read from stdin
#   bash scripts/stack.sh tls-backend PORT  a backend with a certificate from an authority of its own
#   bash scripts/stack.sh stop NAME         stop one of those two
#
# The upstreams exist so that every variant this platform publishes has something real to publish.
# They are ordinary servers that know nothing about the gateway, which is the point: publishing them
# must not require changing them.
#
# Everything the stack writes is under APIM_STACK_DIR (~/apim-stack), never in the checkout: SQLite's
# write-ahead log needs shared memory, which a Windows drive mounted into WSL does not give it. The
# programs run in that directory, so the relative paths scripts/seed.ts writes land there too.
set -euo pipefail

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
state=${APIM_STACK_DIR:-$HOME/apim-stack}
bun_version=1.5.0     # as package.json's CI
rust_version=1.100.1  # as CI and docker/data-plane-rust.Dockerfile
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$HOME/.cache/apim-gateway}
binary=$CARGO_TARGET_DIR/release/apim-gateway-qualification
# Not the Windows PATH that WSL appends: it has a bun.exe on it.
export PATH=$HOME/.bun/bin:$HOME/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# The ports are the ones the UI prefills and demo.ps1 discovers from, so changing one here means
# changing it in both. Two backends, so a pool has two members that can be told apart: each answer
# carries `x-backend-instance`.
upstreams=("backend 9080 tools/backend/server.ts" "backend-2 9081 tools/backend/server.ts" "mcp 9085 tools/mcp/server.ts"
  "a2a 9086 tools/a2a/agent.ts" "kafka-rest 9087 tools/kafka-rest/server.ts")
gateways=("dev-1 8081" "dev-2 8082" "test-1 8083" "prod-1 8084")
pieces() { printf '%s\n' "${upstreams[@]}" "control 8080" "${gateways[@]}"; }

pid_of() { cat "$state/run/$1.pid" 2>/dev/null; }
# A pid file outlives the VM, and its number may be another program's by then.
alive() { # name
  local pid
  pid=$(pid_of "$1") && [[ -r /proc/$pid/environ ]] && tr '\0' '\n' <"/proc/$pid/environ" | grep -qx "APIM_STACK_PIECE=$1"
}
running() { mkdir -p "$state/run"; ! flock -n "$state/run/lock" true; }
stop() { # name
  if alive "$1"; then
    kill "$(pid_of "$1")"
    for _ in $(seq 1 50); do alive "$1" || break; sleep 0.1; done
    if alive "$1"; then kill -9 "$(pid_of "$1")"; fi
    echo "stopped $1"
  fi
  rm -f "$state/run/$1.pid"
}
start() { # name command...
  local name=$1; shift
  # Without the lock's descriptor: a piece that outlived the stack would hold it otherwise.
  APIM_STACK_PIECE=$name "$@" >".data/$name.out.log" 2>".data/$name.err.log" 9>&- &
  echo $! >"run/$name.pid"
}
answers() { # name port
  local health
  for _ in $(seq 1 120); do
    alive "$1" || { echo "$1 stopped at once:"; tail -n 5 ".data/$1.err.log" ".data/$1.out.log"; return 1; }
    if health=$(curl -fs --max-time 2 "http://127.0.0.1:$2/healthz"); then printf '%-12s http://localhost:%s     up\n' "$1" "$2"; return 0; fi
    sleep 0.25
  done
  echo "$1 did not answer on port $2 within 30 s; see $state/.data/$1.err.log"; return 1
}
# Settings from an env file into this shell's environment. A gateway's token never reaches argv
# (review V1-12).
settings() {
  local line
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%$'\r'}
    # A file written by Windows PowerShell may start with a byte order mark.
    line=${line#$'\xef\xbb\xbf'}
    if [[ $line == [A-Z]*=* ]]; then export "${line?}"; fi
  done
}
gateway_process() { settings <".data/env/$1"; exec "$binary"; }

case ${1:-} in
setup)
  apt-get update -q
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q build-essential cmake curl unzip iproute2
  [[ $(bun --version 2>/dev/null) == "$bun_version" ]] || curl -fsSL https://bun.sh/install | bash -s "bun-v$bun_version"
  command -v rustup >/dev/null || curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain none
  rustup toolchain install "$rust_version" --profile minimal --component rustfmt --component clippy
  ;;

run)
  # Its own mark has to be in the environment it was started with, which is where `alive` looks.
  if [[ ${APIM_STACK_PIECE:-} != stack ]]; then APIM_STACK_PIECE=stack exec bash "$repo/scripts/stack.sh" "$@"; fi
  command -v bun >/dev/null && command -v rustup >/dev/null || { echo "Bun or Rust is missing here: run bash scripts/stack.sh setup once"; exit 1; }
  mkdir -p "$state/run" "$state/.data"
  cd "$state"
  exec 9>run/lock
  flock -n 9 || { echo "the stack is already running"; exit 1; }
  rm -f run/*.pid run/ready
  exec > >(tee run/stack.log 9>&-) 2>&1
  echo $$ >run/stack.pid
  finish() {
    trap - EXIT TERM INT HUP
    rm -f run/ready
    # These by number: a bare `wait` also waits for the `tee` above, which ends only after this does.
    local file name stopping=()
    for file in run/*.pid; do name=$(basename "$file" .pid); if [[ $name != stack ]]; then stop "$name" & stopping+=($!); fi; done
    if (( ${#stopping[@]} )); then wait "${stopping[@]}"; fi
    rm -f run/stack.pid
  }
  trap finish EXIT
  trap 'exit 0' TERM INT HUP

  # Said before anything starts: a piece that lost its port exits, and the health check would then be
  # answered by whoever has it.
  while read -r name port _; do
    if ss -Hltn "sport = :$port" | grep -q .; then echo "port $port, which $name needs, is taken: $(ss -Hltnp "sport = :$port")"; exit 1; fi
  done < <(pieces)

  ln -sfn "$repo/config" config
  ln -sfn "$repo/ui" ui
  # The database a Windows checkout's stack left behind, once. The original stays where it is.
  if [[ ! -e .data/apim.sqlite && -e $repo/.data/apim.sqlite && -e $repo/.data/kek.key ]]; then
    echo "copying the database from $repo/.data"
    cp "$repo/.data/kek.key" .data/
    if [[ -e $repo/.data/apim.sqlite-wal ]]; then cp "$repo/.data/apim.sqlite-wal" .data/; fi
    cp "$repo/.data/apim.sqlite" .data/
  fi

  # Always, because cargo knows better than a flag whether the binary is current.
  echo "building the gateway"
  cargo "+$rust_version" build --release --locked --quiet --manifest-path "$repo/data-plane-rust/Cargo.toml"

  if [[ ${2:-} == --rebuild || ! -e .data/env/dev-1 ]]; then
    # Bun loads .env.local into the seed too, and the seed is what writes it.
    rm -f .env.local
    echo "seeding (one token per gateway)"
    bun run "$repo/scripts/seed.ts"
  fi

  for entry in "${upstreams[@]}"; do
    read -r name port file <<<"$entry"
    # `--port=` rather than an env var: two copies of the same tool differ only here.
    start "$name" bun run "$repo/$file" "--port=$port"
  done
  start control bun run "$repo/control-plane/src/server.ts"
  while read -r name port _; do answers "$name" "$port"; done < <(printf '%s\n' "${upstreams[@]}" "control 8080")
  for entry in "${gateways[@]}"; do read -r name _ <<<"$entry"; start "$name" bash "$repo/scripts/stack.sh" _gateway "$name"; done
  for entry in "${gateways[@]}"; do read -r name port <<<"$entry"; answers "$name" "$port"; done

  echo
  echo "stack up. logs, database and settings in $state/.data"
  echo "  UI          http://localhost:8080   (bun run build:ui first, or bun run dev:ui)"
  # The upstreams are printed as 127.0.0.1, not localhost: the platform's own egress rule denies the
  # PUBLIC_URL host on every port (deny-rules.ts selfRule), and locally that host is localhost.
  echo "  MCP server  http://127.0.0.1:9085/mcp   (publish it from APIs -> new mcp API -> Discover)"
  echo "  A2A agent   http://127.0.0.1:9086        (its card is at /.well-known/agent-card.json)"
  echo "  Kafka REST  http://127.0.0.1:9087        (cluster local-cluster; the shared proxy's backend)"
  echo $$ >run/ready
  # Until told to stop, or until nothing is left. One piece dying is worth a line, not the rest.
  watching=()
  while read -r name _; do
    ( while alive "$name"; do sleep 1; done; if [[ -e run/ready ]]; then echo "$name has stopped; see $state/.data/$name.err.log"; fi ) 9>&- &
    watching+=($!)
  done < <(pieces)
  wait "${watching[@]}"
  ;;

_gateway) gateway_process "$2" ;;

wait)
  shown=0
  for ((i = 0; ; i++)); do
    if running; then
      lines=$(wc -l <"$state/run/stack.log" 2>/dev/null || echo 0)
      if (( lines > shown )); then sed -n "$((shown + 1)),${lines}p" "$state/run/stack.log"; shown=$lines; fi
      if [[ -e $state/run/ready ]]; then exit 0; fi
    elif (( i > 20 )); then
      tail -n "+$((shown + 1))" "$state/run/stack.log" 2>/dev/null || true
      echo "the stack did not start"; exit 1
    fi
    sleep 0.25
  done
  ;;

status)
  printf '%-12s %-25s %s\n' piece url state ----- --- -----
  down=0
  while read -r name port _; do
    if ! health=$(curl -fs --max-time 2 "http://127.0.0.1:$port/healthz"); then said=down; down=1
    elif ! alive "$name"; then said="answered by something that is not this stack"; down=1
    elif [[ $health == *'"configDigest":"'* ]]; then
      said="digest $(grep -oP '"configDigest":"\K[^"]{14}' <<<"$health")… routes $(grep -oP '"routes":\K\d+' <<<"$health" | head -1) requests $(grep -oP '"requestsTotal":\K\d+' <<<"$health" | head -1)"
    else said=ok; fi
    printf '%-12s %-25s %s\n' "$name" "http://localhost:$port" "$said"
  done < <(pieces)
  exit "$down"
  ;;

down)
  running || { echo "the stack is not running"; exit 0; }
  # The supervisor stops its pieces and then itself.
  if alive stack; then kill "$(pid_of stack)"; fi
  for _ in $(seq 1 100); do running || { echo "stack stopped"; exit 0; }; sleep 0.1; done
  echo "the stack did not stop within 10 s"; exit 1
  ;;

gateway)
  cd "$state"
  echo $$ >"run/${2:?name}.pid"
  settings
  APIM_STACK_PIECE=$2 exec "$binary" >".data/$2.out.log" 2>".data/$2.err.log"
  ;;

tls-backend)
  cd "$state"
  echo $$ >run/tls-backend.pid
  APIM_STACK_PIECE=tls-backend exec bun run "$repo/tools/backend/server.ts" "--port=${2:?port}" --tls \
    "--tls-ca-out=$repo/.data/demo-backend-ca.pem" --instance=petstore-tls >.data/tls-backend.out.log 2>.data/tls-backend.err.log
  ;;

stop) stop "${2:?name}" ;;

*) sed -n '7,15s/^# \{0,1\}//p' "${BASH_SOURCE[0]}"; exit 2 ;;
esac
