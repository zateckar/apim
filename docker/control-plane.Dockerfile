# The control plane: the API, the SQLite database, the job runner and the SPA it serves, as one
# compiled program in an image that holds nothing else (runtime-configuration).
#
# `oven/bun:1.5.0-alpine`, pinned exactly rather than to a floating minor `[P1-21]`. The same
# version is pinned everywhere else Bun runs, and `test/pins.test.ts` fails when one place is left behind. A
# Dockerfile that floated would make a reproducible build stop being one without anybody changing a
# line.

# ---------------------------------------------------------------- stage 1: the SPA
FROM oven/bun:1.5.0-alpine AS ui

WORKDIR /build
# The manifests first, so a change to a component does not invalidate the install layer.
COPY ui/package.json ui/bun.lock* ./ui/
RUN cd ui && bun install --frozen-lockfile

# `ui/src/lib/*` imports the wire vocabulary from `shared/` — the attention codes, the release
# states — rather than restating it, so the build needs one directory above the project root.
# `CHANGELOG.md` comes with it: `ui/src/lib/changelog.ts` imports it as `?raw`, so the portal's
# version and its Change Log modal are baked into the bundle rather than fetched, and a build
# without the file does not fall back to an empty change log — it fails to resolve the import.
COPY shared/ ./shared/
COPY CHANGELOG.md ./CHANGELOG.md
COPY ui/ ./ui/
RUN cd ui && bun run build


# ---------------------------------------------------------------- stage 2: the program
# Debian's Bun, not Alpine's: the program is compiled for the C library of the image it runs in.
FROM oven/bun:1.5.0 AS program

WORKDIR /build
# The compiler checks the types it builds from, and an error stops the build (typed-code).
COPY package.json bun.lock bunfig.toml tsconfig.json ./
RUN bun install --frozen-lockfile
COPY shared/ ./shared/
COPY control-plane/ ./control-plane/
COPY scripts/ ./scripts/
RUN bun compile control-plane/src/main.ts --trim --asset control-plane/migrations --outfile /out/app/control-plane
# The last stage has no shell to make these with. The numbers are the owner existing volumes have.
RUN mkdir -p /out/data /out/metrics /out/etc/apim && chown -R 1000:1000 /out/data /out/metrics


# ---------------------------------------------------------------- stage 3: the image
# A C library, CA certificates and time zones: no shell, no package manager, no `curl`. What a
# deployment runs beside the server is a command of the program — `healthcheck`, `mint-instance`,
# `backup`, `restore-drill`, `archive-audit`.
FROM gcr.io/distroless/base-nossl-debian13@sha256:aab9cf53da97798026be648b5437aedac7ea65ef03cdc43b2a5f362e07f4f603

WORKDIR /app

COPY --from=program /out/ /
COPY --from=ui /build/ui/dist/ ./ui/dist/

# The repository's own configuration, as a sample rather than a default. Its denied ranges omit
# loopback so the local stack's backends on 127.0.0.1 work, and an image that shipped that as its
# default would be a production deployment with a hole in it — deny 127.0.0.0/8 in anything real.
# `docker cp` these out, edit them, mount them.
COPY config/ ./config.sample/

# The database and the key encryption key. `/data` is a volume, so neither survives in a layer.
# `NODE_USE_SYSTEM_CA`: outbound TLS trusts the image's CA store as well as the list built into Bun, as
# the gateway does, so a company root installed there counts on both planes (trust-store).
ENV NODE_USE_SYSTEM_CA=1 \
    DB_PATH=/data/apim.sqlite \
    KEK_PATH=/data/kek.key \
    UI_DIST=/app/ui/dist \
    INTEGRATIONS_FILE=/etc/apim/integrations.json \
    TARGETS_FILE=/etc/apim/targets.json \
    PORT=8080

# Deliberately **not** set: AUTH_PROVIDERS. It is required and has no default (D36) — a control
# plane that guessed would either be unreachable or wide open, and an image that guessed would
# make that guess for every deployment at once.

# No `--init` and no `STOPSIGNAL`: the program is PID 1 and handles SIGTERM itself. It is in
# `shared/shutdown.ts`, and here it is what flushes the telemetry and quota buffers and closes the
# database instead of leaving a WAL behind.

EXPOSE 8080
VOLUME ["/data"]

# `/readyz` rather than `/healthz`: it reads the schema version out of SQLite, so it answers the
# question a load balancer is actually asking — can this process serve — rather than only "is the
# socket open". The command asks the port PORT names.
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD ["/app/control-plane", "healthcheck"]

USER 1000:1000
ENTRYPOINT ["/app/control-plane"]
