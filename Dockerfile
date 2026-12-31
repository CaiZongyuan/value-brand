FROM rust:1-slim-bookworm AS control
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY products/blank.json products/vivian.json ./products/
COPY crates/control-plane/ ./crates/control-plane/
RUN --mount=type=cache,target=/usr/local/cargo/registry cargo build --locked --release -p value-brand-control

FROM node:24-bookworm-slim AS base
WORKDIR /app
RUN npm install -g pnpm@11.22.0 --ignore-scripts
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

FROM base AS frontend
ARG VALUE_BRAND_PRODUCT=vivian
RUN --mount=type=cache,id=value-brand-npm,target=/pnpm/store pnpm install --store-dir=/pnpm/store --frozen-lockfile --ignore-scripts --fetch-timeout=240000
COPY tsconfig.json ./
COPY apps/ ./apps/
COPY products/ ./products/
COPY scripts/precompress.mjs ./scripts/
COPY packages/ ./packages/
COPY modules/ ./modules/
RUN node_modules/.bin/vite build apps/web --logLevel error
RUN node scripts/precompress.mjs

FROM base AS backend
RUN --mount=type=cache,id=value-brand-npm,target=/pnpm/store pnpm install --store-dir=/pnpm/store --prod --frozen-lockfile --ignore-scripts --prefer-offline --fetch-timeout=240000

FROM node:24-bookworm-slim
WORKDIR /app
ARG VALUE_BRAND_PRODUCT=vivian
ENV VALUE_BRAND_PRODUCT=$VALUE_BRAND_PRODUCT
COPY products/ ./products/
COPY --from=backend /app/ ./
COPY apps/server/ ./apps/server/
COPY packages/ ./packages/
COPY modules/ ./modules/
COPY --from=frontend /app/apps/web/dist/ ./apps/web/dist/
COPY --from=control /build/target/release/value-brand-control /usr/local/bin/value-brand-control
ENV VALUE_BRAND_SPACE_WRITER=rust VALUE_BRAND_SPACE_BINARY=/usr/local/bin/value-brand-control
RUN mkdir /data && chown node:node /data
USER node
ENV NODE_ENV=production DATA_DIR=/data PORT=4310 HOST=0.0.0.0
EXPOSE 4310
CMD ["value-brand-control", "--instance"]
