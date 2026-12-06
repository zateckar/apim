#!/usr/bin/env bash
set -euo pipefail
workspace=${1:?Windows workspace mount required}
source_dir=${APIM_LAB_SOURCE:-/opt/apim-validation/source}
state=${APIM_LAB_STATE:-/opt/apim-validation/state}
tag=${APIM_ESTATE_IMAGE:-apim-lab-gateway:estate-optimized}
wsl=/mnt/c/Windows/System32/wsl.exe
candidate="$state/gateway-estate-build"
install -d -m 700 -- "$candidate"
cp -a -- "$source_dir"/{package.json,bunfig.toml,tsconfig.json,docker,shared,data-plane} "$candidate/"
cp -- "$workspace/shared/"{canonical,json-reader,jsonschema,xml}.ts "$candidate/shared/"
cp -- "$workspace/data-plane/src/"{route-table,validate}.ts "$candidate/data-plane/src/"
cp -- "$workspace/data-plane/src/pipeline/validation.ts" "$candidate/data-plane/src/pipeline/validation.ts"
cd -- "$candidate"
DOCKER_BUILDKIT=0 docker build --network host --tag "$tag" -f docker/data-plane.Dockerfile .
docker image inspect --format '{{.Id}} {{.RepoTags}}' "$tag"
for host in APIM-Gateway-A APIM-Gateway-B; do
  docker save "$tag" | "$wsl" -d "$host" -u root --cd / -- docker load
done
