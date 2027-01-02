FROM rust:1-slim-bookworm AS control
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY products/blank.json products/vivian.json ./products/
COPY crates/control-plane/ ./crates/control-plane/
RUN --mount=type=cache,target=/usr/local/cargo/registry cargo build --locked --release -p value-brand-control

FROM node:24-bookworm-slim AS frontend
WORKDIR /app
ARG VALUE_BRAND_PRODUCT=vivian
RUN npm install -g pnpm@11.22.0 --ignore-scripts
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/site/package.json ./apps/site/package.json
RUN --mount=type=cache,id=value-brand-npm,target=/pnpm/store pnpm install --filter . --store-dir=/pnpm/store --frozen-lockfile --ignore-scripts --fetch-timeout=240000
COPY tsconfig.json ./
COPY apps/ ./apps/
COPY products/ ./products/
COPY scripts/precompress.mjs scripts/build-worker.mjs scripts/stage-duckdb-ext.mjs ./scripts/
COPY packages/ ./packages/
COPY modules/ ./modules/
RUN node scripts/stage-duckdb-ext.mjs
RUN node_modules/.bin/vite build apps/web --logLevel error
RUN node scripts/precompress.mjs
RUN node scripts/build-worker.mjs

FROM debian:bookworm-slim
WORKDIR /app
ARG VALUE_BRAND_PRODUCT=vivian
ENV VALUE_BRAND_PRODUCT=$VALUE_BRAND_PRODUCT
RUN groupadd --gid 1000 node \
  && useradd --uid 1000 --gid node --shell /bin/bash --create-home node \
  && mkdir /data && chown node:node /data
# Carry only the Node 24 binary for on-demand pi-worker.min.mjs (strip npm/npx/corepack/yarn/headers).
COPY --from=frontend /usr/local/bin/node /usr/local/bin/node
COPY package.json ./
COPY products/blank.json products/vivian.json ./products/
COPY deploy/ ./deploy/
COPY --from=frontend /app/apps/web/dist/ ./apps/web/dist/
COPY --from=frontend /app/dist/pi-worker.min.mjs ./dist/pi-worker.min.mjs
COPY --from=control /build/target/release/value-brand-control /usr/local/bin/value-brand-control
USER node
ENV NODE_ENV=production DATA_DIR=/data PORT=4310 HOST=0.0.0.0 WEB_DIST_DIR=/app/apps/web/dist PI_WORKER_PATH=/app/dist/pi-worker.min.mjs
EXPOSE 4310
CMD ["value-brand-control", "--instance"]
