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
RUN --mount=type=cache,id=value-brand-npm,target=/pnpm/store pnpm install --store-dir=/pnpm/store --frozen-lockfile --ignore-scripts --fetch-timeout=240000
COPY tsconfig.json ./
COPY apps/ ./apps/
COPY products/ ./products/
COPY scripts/precompress.mjs scripts/build-worker.mjs ./scripts/
COPY packages/ ./packages/
COPY modules/ ./modules/
RUN node_modules/.bin/vite build apps/web --logLevel error
RUN node scripts/precompress.mjs
RUN node scripts/build-worker.mjs

FROM node:24-bookworm-slim
WORKDIR /app
ARG VALUE_BRAND_PRODUCT=vivian
ENV VALUE_BRAND_PRODUCT=$VALUE_BRAND_PRODUCT
COPY package.json ./
COPY products/ ./products/
COPY --from=frontend /app/apps/web/dist/ ./apps/web/dist/
COPY --from=frontend /app/dist/pi-worker.min.mjs ./dist/pi-worker.min.mjs
COPY --from=control /build/target/release/value-brand-control /usr/local/bin/value-brand-control
RUN mkdir /data && chown node:node /data
USER node
ENV NODE_ENV=production DATA_DIR=/data PORT=4310 HOST=0.0.0.0 WEB_DIST_DIR=/app/apps/web/dist PI_WORKER_PATH=/app/dist/pi-worker.min.mjs
EXPOSE 4310
CMD ["value-brand-control", "--instance"]
