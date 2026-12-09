FROM rust:1.100.1-bookworm AS build

WORKDIR /src
COPY data-plane-rust/Cargo.toml data-plane-rust/Cargo.lock ./
COPY data-plane-rust/src ./src
RUN cargo build --locked --release

FROM debian:bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 gateway \
    && useradd --uid 1000 --gid gateway --no-create-home --shell /usr/sbin/nologin gateway \
    && install -d -o gateway -g gateway -m 0700 /var/lib/apim
COPY --from=build /src/target/release/apim-gateway-qualification /usr/local/bin/apim-gateway

ENV DP_PORT=8081
# The configuration cache defaults to `.data/` under the working directory, which is `/` here and
# not writable by the gateway user: the image failed its own smoke test with EACCES at startup
# (images run 48366942064). The private volume the README describes is where it belongs.
ENV GATEWAY_CONFIG_CACHE=/var/lib/apim/gateway-config.json
EXPOSE 8081
USER gateway
HEALTHCHECK --interval=15s --timeout=3s --start-period=15s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${DP_PORT}/readyz" || exit 1
ENTRYPOINT ["/usr/local/bin/apim-gateway"]
