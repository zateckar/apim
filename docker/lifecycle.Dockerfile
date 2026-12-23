# The lifecycle suite's runner: the production gateway binary, Bun for the control plane and the
# tests, and NGINX for the production front. The repository is mounted at /repo rather than copied,
# so a change to a test or to the control plane needs no rebuild; a change to data-plane-rust/
# rebuilds only the first stage.
#
# The build stage is the gateway image's own (docker/data-plane-rust.Dockerfile), so the suite
# exercises the binary that ships rather than a debug build with different timing.
FROM rust:1.100.1-trixie AS build

WORKDIR /src
COPY data-plane-rust/Cargo.toml data-plane-rust/Cargo.lock ./
COPY data-plane-rust/src ./src
ENV CARGO_PROFILE_RELEASE_LTO=fat CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1
RUN cargo build --locked --release

FROM oven/bun:1.5.0 AS bun

# The NGINX a deployment runs, not the older one Debian packages. The Debian image, not Alpine: the
# gateway binary links glibc.
FROM nginx:1.30.9

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
# `docker stop` reaches the test runner, which has no use for NGINX's SIGQUIT.
STOPSIGNAL SIGTERM
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY --from=build /src/target/release/apim-gateway-qualification /usr/local/bin/apim-gateway

ENV APIM_GATEWAY_BIN=/usr/local/bin/apim-gateway
WORKDIR /repo
CMD ["bun", "test", "./lifecycle"]
