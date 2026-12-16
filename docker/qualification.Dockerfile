# The two named stages resolve to the image digests captured during the candidate build.
ARG CONTROL
ARG GATEWAY
FROM ${CONTROL} AS control
FROM ${GATEWAY} AS gateway
FROM oven/bun:1.4.5
RUN apt-get update && apt-get install -y --no-install-recommends nginx openssl ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /repo
COPY --from=control /app/ ./
COPY --from=control /app/config.sample/ ./config/
COPY --from=gateway /usr/local/bin/apim-gateway /usr/local/bin/apim-gateway
COPY lifecycle/ ./lifecycle/
COPY tools/backend/server.ts tools/backend/petstore.wsdl ./tools/backend/
COPY tools/mcp/server.ts ./tools/mcp/
COPY test/x509.ts ./test/
ENV APIM_GATEWAY_BIN=/usr/local/bin/apim-gateway
CMD ["bun", "test", "--timeout", "60000", "./lifecycle"]
