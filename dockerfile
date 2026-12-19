# syntax=docker/dockerfile:1
FROM node:24-slim AS build
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY web/package.json ./web/
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
COPY web ./web
ARG TENDER_COMMIT=unknown
RUN TENDER_COMMIT=$TENDER_COMMIT node scripts/build.mjs \
 && pnpm install --frozen-lockfile --prod

FROM node:24-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl tini \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY --from=build /src/package.json ./
RUN ln -s /app/dist/cli.mjs /usr/local/bin/tender && chmod +x /app/dist/cli.mjs
ENV NODE_ENV=production TENDER_DATA_DIR=/var/lib/tender TENDER_SECRETS_DIR=/run/secrets/tender
VOLUME /var/lib/tender
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--no-warnings", "/app/dist/daemon.mjs"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD curl -fsS "http://127.0.0.1:${TENDER_API_PORT:-47790}/healthz" >/dev/null || exit 1
