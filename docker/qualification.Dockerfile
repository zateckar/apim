# The two named stages resolve to the image digests captured during the candidate build.
ARG CONTROL
ARG GATEWAY
FROM ${CONTROL} AS control
FROM ${GATEWAY} AS gateway
FROM oven/bun:1.5.0 AS bun
# As docker/lifecycle.Dockerfile: the NGINX a deployment runs.
FROM nginx:1.30.9
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
STOPSIGNAL SIGTERM
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /repo
# The compiled program and the configuration it ships; the sources below are the suite's own.
COPY --from=control /app/control-plane /usr/local/bin/apim-control-plane
COPY --from=control /app/config.sample/ ./config/
COPY --from=gateway /usr/local/bin/apim-gateway /usr/local/bin/apim-gateway
COPY package.json bunfig.toml tsconfig.json ./
COPY shared/ ./shared/
COPY lifecycle/ ./lifecycle/
COPY tools/backend/server.ts tools/backend/petstore.wsdl ./tools/backend/
COPY tools/mcp/server.ts ./tools/mcp/
COPY test/x509.ts ./test/
ENV APIM_GATEWAY_BIN=/usr/local/bin/apim-gateway APIM_CONTROL_PLANE_BIN=/usr/local/bin/apim-control-plane
CMD ["bun", "test", "--timeout", "60000", "./lifecycle"]
