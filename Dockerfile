# Ground Truth live: production image.
#
#   docker build -t ground-truth-live .
#
# Local stack: docker-compose.yml. Azure: docs/operations.md.
#
# Stages:
#   manifests  package manifests only, so dependency layers rebuild only when dependencies change
#   deps       full install (dev dependencies included) for the build
#   build      content, web client with its compressed copies, and server bundle
#   prod-deps  the production dependency tree of @gt/server only, without install scripts or files nothing loads
#   runtime    node, the server bundle, migrations, the web build, and production node_modules; no npm, non-root

FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS base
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
# The server runs without --enable-source-maps, so its source map would only take space. .vite holds the build
# manifest the service worker plugin reads at build time.
RUN npm run build \
    && rm -rf apps/server/dist/server.js.map apps/web/dist/.vite

FROM manifests AS prod-deps
# npm ci --omit=dev --workspace still installs packages the server only needs for development when another workspace
# depends on them (@hocuspocus/provider for the web client), so everything outside the server's production
# dependency tree, as npm ls reports it, is removed. The build stops if npm ls fails or misses a direct dependency.
# Workspace packages are TypeScript source that the server bundle already contains, so their links go too. So do the
# parts of packages that nothing loads at runtime: type definitions, TypeScript sources, source maps, the test,
# coverage, benchmark, example, docs, and .github folders at a package's root, and the folders left empty. READMEs and
# license files stay.
# npm puts a server dependency under apps/server/node_modules when another workspace needs a conflicting version;
# that directory always exists so the runtime stage can copy it.
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    npm ci --omit=dev --workspace @gt/server --ignore-scripts --no-audit --no-fund \
    && npm ls --omit=dev --workspace @gt/server --all --parseable > /tmp/tree \
    && sed "s#^$PWD/##" /tmp/tree > /tmp/keep \
    && node -e 'const p = require("./apps/server/package.json"); for (const d of Object.keys(p.dependencies)) if (!d.startsWith("@gt/")) console.log(d)' > /tmp/direct \
    && while read -r dep; do \
         grep -qxF "node_modules/$dep" /tmp/keep || grep -qxF "apps/server/node_modules/$dep" /tmp/keep \
           || { echo "npm ls left out $dep" >&2; exit 1; }; \
       done < /tmp/direct \
    && for dir in node_modules/[!@]* node_modules/@*/* apps/server/node_modules/* apps/server/node_modules/@*/*; do \
         if [ -e "$dir" ] && ! grep -qxF "$dir" /tmp/keep; then rm -rf "$dir"; fi; \
       done \
    && rm -rf node_modules/@gt node_modules/.bin node_modules/.package-lock.json /tmp/tree /tmp/keep /tmp/direct \
    && find node_modules -type f \( -name '*.ts' -o -name '*.mts' -o -name '*.cts' -o -name '*.map' \) -delete \
    && find node_modules -type d \( -name test -o -name tests -o -name __tests__ -o -name coverage \
         -o -name benchmark -o -name benchmarks -o -name example -o -name examples -o -name docs -o -name .github \) -prune \
         -exec sh -c 'for d; do if [ -f "$d/../package.json" ]; then rm -rf "$d"; fi; done' sh {} + \
    && find node_modules -mindepth 1 -type d -empty -delete \
    && mkdir -p apps/server/node_modules

FROM base AS runtime

# The runtime never installs packages or changes user. Removing the package managers and the setuid and setgid bits
# (su, passwd, mount, and the like) leaves less for an attacker to use inside a compromised container, also where the
# platform cannot set no-new-privileges. The base layers still carry the package managers, so the image does not get
# smaller.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
        /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
        /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v* \
    && find / -xdev -perm /6000 -type f -exec chmod a-s {} +

# No NODE_OPTIONS heap limit here: it depends on the container's memory, so whoever sets the memory sets the heap limit
# with it (infra/azure/main.bicep, docker-compose.yml).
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

# Liveness only: /healthz answers without the database. Orchestrators use /servingz for traffic (see infra/azure).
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
