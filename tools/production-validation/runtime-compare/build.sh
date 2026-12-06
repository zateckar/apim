#!/usr/bin/env bash
set -euo pipefail
here=$(cd -- "$(dirname -- "$0")" && pwd)
out=${1:?output directory required}
mkdir -p "$out"
out=$(cd -- "$out" && pwd)
cpus=${APIM_COMPARE_BUILD_CPUS:-16,17}
build() {
  docker run --rm --network host --cpuset-cpus "$cpus" -e DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    -v "$here:/src:ro" -v "$out:/out" "$1" bash -ec "$2"
}
build golang:1.25-bookworm 'go version; cd /src; CGO_ENABLED=0 go build -trimpath -o /out/go-proxy go-proxy.go'
build mcr.microsoft.com/dotnet/sdk:10.0 'dotnet --version; cp -r /src/dotnet /tmp/proxy; cd /tmp/proxy; dotnet publish Proxy.csproj --configuration Release; mkdir -p /out/dotnet; cp -r bin/Release/net10.0/publish/. /out/dotnet/'
build rust:1.88-bookworm 'rustc --version; cp -r /src/rust /tmp/transport; cd /tmp/transport; cargo build --release --locked --jobs 2; cp target/release/lab-transport /out/rust-proxy'
