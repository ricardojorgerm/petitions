# SPDX-License-Identifier: EUPL-1.2
# SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

# Standard Node runtime and upstream PostgreSQL containers; no custom persistence daemon.
FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate
# The dependencies come from the lockfile alone, so a change to the code does not download them again.
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
RUN pnpm install --frozen-lockfile --offline
ARG TREE_DEPTH=24
# The site config the client is built for (its region and accent colour), as a path in the build context.
ARG CONFIG=config/site.example.ts
RUN CONFIG=${CONFIG} TREE_DEPTH=${TREE_DEPTH} pnpm build
# The running server needs none of the build's and the tests' tools: install again from nothing without them,
# and drop the source maps its dependencies ship.
RUN find . -name node_modules -prune -exec rm -rf {} + \
  && pnpm install --frozen-lockfile --prod --offline \
  && find . -name "*.map" -delete

FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
# The release an instance export names in its manifest, for example the commit the image is built from.
ARG PETITIONS_RELEASE=unknown
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 PETITIONS_RELEASE=${PETITIONS_RELEASE}
WORKDIR /app
COPY --from=build --chown=node:node /app /app
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=6s --start-period=60s --retries=3 CMD ["node", "apps/server/src/intake-health.ts"]
CMD ["node", "apps/server/src/main.ts"]
