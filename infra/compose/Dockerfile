FROM node:22.23.5-bookworm@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb AS workspace
ENV COREPACK_HOME=/opt/corepack
RUN corepack enable
WORKDIR /app
# Manifests land before the source tree so editing a source file does not re-run the
# install. pnpm gets a partial workspace: every package listed in pnpm-workspace.yaml
# needs its manifest below, or --frozen-lockfile fails. The store is a cache mount, so
# a lockfile change reuses whatever was already downloaded.
COPY --chmod=755 package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY --chmod=755 patches patches
COPY --chmod=755 apps/api/package.json apps/api/
COPY --chmod=755 apps/desktop/package.json apps/desktop/
COPY --chmod=755 apps/mobile/package.json apps/mobile/
COPY --chmod=755 apps/web/package.json apps/web/
COPY --chmod=755 apps/worker/package.json apps/worker/
COPY --chmod=755 apps/www/package.json apps/www/
COPY --chmod=755 packages/adapter-kit/package.json packages/adapter-kit/
COPY --chmod=755 packages/adapters/package.json packages/adapters/
COPY --chmod=755 packages/auth/package.json packages/auth/
COPY --chmod=755 packages/chat-ui/package.json packages/chat-ui/
COPY --chmod=755 packages/contracts/package.json packages/contracts/
COPY --chmod=755 packages/core/package.json packages/core/
COPY --chmod=755 packages/db/package.json packages/db/
COPY --chmod=755 packages/logging/package.json packages/logging/
COPY --chmod=755 packages/memory/package.json packages/memory/
COPY --chmod=755 packages/page-kit/package.json packages/page-kit/
COPY --chmod=755 packages/testkit/package.json packages/testkit/
COPY --chmod=755 packages/ui-tokens/package.json packages/ui-tokens/
COPY --chmod=755 packages/ui-web/package.json packages/ui-web/
COPY --chmod=755 infra/sandboxes/supervisor/package.json infra/sandboxes/supervisor/
COPY --chmod=755 infra/updater/package.json infra/updater/
FROM workspace AS build-dependencies
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir=/pnpm/store --filter "@rakazo/api..." \
      --filter "@rakazo/worker..." --filter "@rakazo/web..." --filter "@rakazo/sandbox-supervisor..."
COPY infra/compose/prepare-service-manifests.mjs /tmp/prepare-service-manifests.mjs
RUN node /tmp/prepare-service-manifests.mjs /tmp/service-manifests

FROM build-dependencies AS build
# Normalize modes: a restrictive host umask (e.g. 077 on hardened hosts) would otherwise
# leave the copied tree unreadable to USER node at runtime.
COPY --chmod=755 . .
RUN pnpm --filter @rakazo/db generate
RUN RAKAZO_ALLOW_DEV_SECRETS=1 pnpm --filter @rakazo/web build
# The API serves Mermaid's prebuilt browser asset and its license.
RUN mkdir -p /tmp/diagram-asset/dist \
    && cp apps/api/node_modules/mermaid/package.json apps/api/node_modules/mermaid/LICENSE /tmp/diagram-asset/ \
    && cp apps/api/node_modules/mermaid/dist/mermaid.min.js /tmp/diagram-asset/dist/

FROM workspace AS production
COPY --chmod=755 --from=build-dependencies /tmp/service-manifests/ ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --prod --frozen-lockfile --store-dir=/pnpm/store --filter-prod "@rakazo/api..." \
      --filter-prod "@rakazo/worker..." --filter-prod "@rakazo/web..." --filter-prod "@rakazo/sandbox-supervisor..." \
    && find node_modules/.pnpm -type f \( -name '*.js.map' -o -name '*.cjs.map' -o -name '*.mjs.map' \) -delete \
    && hardlink --ignore-time node_modules/.pnpm
COPY --chmod=755 tsconfig.base.json LICENSE THIRD_PARTY_NOTICES.md ./
COPY --chmod=755 apps/api apps/api
COPY --chmod=755 --from=build-dependencies /tmp/service-manifests/apps/api/package.json apps/api/package.json
COPY --chmod=755 apps/worker apps/worker
COPY --chmod=755 apps/web apps/web
COPY --chmod=755 packages packages
COPY --chmod=755 infra/sandboxes infra/sandboxes
COPY --from=build /tmp/diagram-asset apps/api/node_modules/mermaid
COPY --from=build /app/packages/db/src/generated packages/db/src/generated
COPY --from=build /app/apps/web/dist apps/web/dist
COPY infra/compose/prune-runtime.sh /tmp/prune-runtime.sh
RUN sh /tmp/prune-runtime.sh

FROM node:22.23.5-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/* && corepack enable
# Migrations invoke pnpm with no network route.
ENV COREPACK_HOME=/opt/corepack
COPY --from=production /opt/corepack /opt/corepack
WORKDIR /app
COPY --from=production /app ./
RUN install -d -m 750 -o node -g node /data /app/apps/web/node_modules/.vite-temp
ARG GIT_SHA
ENV NODE_ENV=production
ENV GIT_SHA=$GIT_SHA
EXPOSE 3100 5173 7091
USER node
RUN --network=none pnpm --version
CMD ["pnpm", "--filter", "@rakazo/api", "start"]
