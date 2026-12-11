# Ground Truth live: production image.
#
#   docker build -t ground-truth-live .
#
# Local stack: docker-compose.yml. Azure: docs/operations.md.
#
# Stages:
#   manifests  package manifests only, so dependency layers rebuild only when dependencies change
#   deps       full install (dev dependencies included) for the build
#   build      content, web client, and server bundle
#   prod-deps  production dependencies of @gt/server only, no install scripts
#   runtime    node, the server bundle, migrations, the web build, and production node_modules; no npm, non-root

FROM node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS base
WORKDIR /app

FROM base AS manifests
ENV NPM_CONFIG_UPDATE_NOTIFIER=false
COPY package.json package-lock.json .npmrc ./
COPY packages/content/package.json packages/content/
COPY packages/model/package.json packages/model/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY e2e/package.json e2e/

FROM manifests AS deps
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    npm ci --no-audit --no-fund

FROM deps AS build
COPY . .
RUN npm run build

FROM manifests AS prod-deps
# Workspace packages are TypeScript source that the server bundle already contains, so their links are removed.
# npm puts a server dependency under apps/server/node_modules when another workspace needs a conflicting version;
# that directory always exists so the runtime stage can copy it.
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    npm ci --omit=dev --workspace @gt/server --ignore-scripts --no-audit --no-fund \
    && rm -rf node_modules/@gt \
    && mkdir -p apps/server/node_modules

FROM base AS runtime

# The runtime never installs packages. Removing the package managers leaves less for an attacker to use inside a
# compromised container (the base layers still carry them, so the image does not get smaller).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
        /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
        /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v*

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    WEB_DIST=/app/apps/web/dist

# Everything is owned by root and read-only to the node user. The process writes nothing to disk, so the container
# runs with a read-only root filesystem (see docker-compose.yml).
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/apps/server/node_modules ./apps/server/node_modules
COPY --from=manifests /app/apps/server/package.json ./apps/server/package.json
COPY --from=build /app/apps/server/dist ./apps/server/dist
COPY --from=build /app/apps/server/migrations ./apps/server/migrations
COPY --from=build /app/apps/web/dist ./apps/web/dist

# The base image's unprivileged node user, by number so platforms can verify it is not root without reading
# /etc/passwd.
USER 1000:1000
EXPOSE 8080

# Liveness only: /healthz answers without the database. Orchestrators use /readyz for traffic (see infra/azure).
# slim images have no curl, so the check uses node's fetch.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz', { signal: AbortSignal.timeout(4000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# node runs as PID 1, with no shell or entrypoint script in between, and handles SIGTERM itself: it stops accepting
# connections, flushes pending document stores, closes the database pool, and exits within 25 seconds. Give the
# platform a stop timeout of at least 30 seconds.
STOPSIGNAL SIGTERM
ENTRYPOINT ["node"]
CMD ["apps/server/dist/server.js"]

ARG GIT_SHA=unknown
LABEL org.opencontainers.image.title="ground-truth-live" \
      org.opencontainers.image.description="Ground Truth live: the multi-user companion for Ground Truth workshops" \
      org.opencontainers.image.revision="${GIT_SHA}"
