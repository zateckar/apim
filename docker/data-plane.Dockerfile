FROM rust:1.100.1-trixie AS build

WORKDIR /src
COPY data-plane/Cargo.toml data-plane/Cargo.lock ./
COPY data-plane/src ./src
# Five per cent less CPU for each request in the mixed-load runs (reports/gateway-capacity.md,
# 2026-12-23). Only here: with it every test build would link for a minute longer.
ENV CARGO_PROFILE_RELEASE_LTO=fat CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1
RUN cargo build --locked --release

RUN install -d -o 1000 -g 1000 -m 0700 /state/var/lib/apim

# glibc and libgcc_s, with the Debian system trust store.
FROM gcr.io/distroless/cc-debian13@sha256:d3060f1f46d2e4b2e11b5dfc1244df4402ec9f3e3cc2ecca5eae6bd1ee76890a
COPY --from=build /state/ /
COPY --from=build /src/target/release/apim-gateway /usr/local/bin/apim-gateway

ENV DP_PORT=8081
# The configuration cache defaults to `.data/` under the working directory, which is `/` here and
# not writable by the gateway user: the image failed its own smoke test with EACCES at startup
# (images run 48366942064). The private volume the README describes is where it belongs.
ENV GATEWAY_CONFIG_CACHE=/var/lib/apim/gateway-config.json
EXPOSE 8081
USER 1000:1000
HEALTHCHECK --interval=15s --timeout=3s --start-period=15s --retries=3 \
  CMD ["/usr/local/bin/apim-gateway", "healthcheck"]
ENTRYPOINT ["/usr/local/bin/apim-gateway"]
