#!/usr/bin/env bash
# Runs the API lifecycle suite against the production gateway, on any Linux host with Docker
# (the WSL lab, CI). Extra arguments go to `bun test`, e.g. a file filter or `--timeout 60000`.
#
#   bash scripts/lifecycle.sh
#   bash scripts/lifecycle.sh lifecycle/rest.test.ts
set -euo pipefail
cd "$(dirname "$0")/.."
# Host networking for the build: Docker's default bridge has no DNS on some hosts (the WSL lab),
# and cargo must reach the crate index.
docker build -q --network host -f docker/lifecycle.Dockerfile -t apim-lifecycle . >/dev/null
# Each run starts its own control plane, gateways, NGINX and upstreams on ephemeral loopback
# ports inside this one container, so nothing here touches a stack already running on the host.
# bunfig.toml scopes test discovery to test/, and bun reads a bare argument as a filter within that
# root; a leading ./ makes it a path, so one is added to anything that names a file or directory.
args=()
for arg in "${@:-./lifecycle}"; do
  if [[ "$arg" != -* && "$arg" != ./* && -e "$arg" ]]; then arg="./$arg"; fi
  args+=("$arg")
done
exec docker run --rm -v "$PWD":/repo -w /repo -e LIFECYCLE_VERBOSE -e LIFECYCLE_LOAD_SEC apim-lifecycle \
  bun test --timeout 60000 "${args[@]}"
