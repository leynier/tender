# syntax=docker/dockerfile:1
FROM oven/bun:1.5.0-slim AS build
WORKDIR /src
COPY package.json bun.lock ./
COPY web/package.json ./web/
RUN bun install --frozen-lockfile
COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
COPY web ./web
ARG TENDER_COMMIT=unknown
RUN TENDER_COMMIT=$TENDER_COMMIT bun run build

FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl tini tar gzip \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /src/dist ./dist
RUN ln -s /app/dist/cli /usr/local/bin/tender && chmod +x /app/dist/cli /app/dist/daemon
ENV NODE_ENV=production TENDER_DATA_DIR=/var/lib/tender TENDER_SECRETS_DIR=/run/secrets/tender
VOLUME /var/lib/tender
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/app/dist/daemon"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD curl -fsS "http://127.0.0.1:${TENDER_API_PORT:-47790}/healthz" >/dev/null || exit 1
