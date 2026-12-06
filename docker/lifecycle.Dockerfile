# The lifecycle suite's runner: the production gateway binary, Bun for the control plane and the
# tests, and NGINX for the production front. The repository is mounted at /repo rather than copied,
# so a change to a test or to the control plane needs no rebuild; a change to data-plane-rust/
# rebuilds only the first stage.
#
# The build stage is the gateway image's own (docker/data-plane-rust.Dockerfile), so the suite
# exercises the binary that ships rather than a debug build with different timing.
FROM rust:1.100.1-bookworm AS build

WORKDIR /src
COPY data-plane-rust/Cargo.toml data-plane-rust/Cargo.lock ./
COPY data-plane-rust/src ./src
RUN cargo build --locked --release

# Debian, not the Alpine tag the control-plane image uses: the gateway binary links glibc.
FROM oven/bun:1.4.5

RUN apt-get update \
    && apt-get install -y --no-install-recommends nginx openssl ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/apim-gateway-qualification /usr/local/bin/apim-gateway

ENV APIM_GATEWAY_BIN=/usr/local/bin/apim-gateway
WORKDIR /repo
CMD ["bun", "test", "./lifecycle"]
