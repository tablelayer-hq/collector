# syntax=docker/dockerfile:1.10
#
# The collector as a container, for customers who run it next to their sources:
#
#   docker buildx build -f deploy/images/collector.Dockerfile -t <image> .
#   docker run -v ./collector.yaml:/config/collector.yaml:ro -v state:/state <image>
#   (arguments replace the default `run -c /config/collector.yaml --state-dir /state`)
#
# Config at /config/collector.yaml, state (registration, keys, cursors) in /state.
# The product name comes from a brand manifest at run time (BRAND_MANIFEST). Runs as `node`.
# The pipeline runner's DuckDB is a prebuilt native binding (glibc); the musl builds pnpm
# also installs are removed. The runner needs no writable path besides /state.

ARG NODE_IMAGE=node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

FROM ${NODE_IMAGE} AS deps
ENV PNPM_HOME=/pnpm CI=1
RUN corepack enable && corepack prepare pnpm@10.28.1 --activate
WORKDIR /app
COPY . /app/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    node packages/connector-kit/scripts/build-logos.ts \
 && pnpm install --frozen-lockfile --prod --ignore-scripts --filter '@ctx/collector...' \
 && rm -rf node_modules/.pnpm/@duckdb+node-bindings-linux-*-musl@*

FROM ${NODE_IMAGE}
# The release passes the product's manifest (written into brand/ by the workflow).
ARG BRAND_FILE=brand/brand.json
WORKDIR /app
COPY --from=deps --chown=node:node /app /app
RUN mkdir -p /state /config && chown node:node /state /config
ENV NODE_ENV=production BRAND_MANIFEST=/app/${BRAND_FILE}
USER node
VOLUME ["/state"]
ENTRYPOINT ["node", "/app/packages/collector/src/cli.ts"]
CMD ["run", "-c", "/config/collector.yaml", "--state-dir", "/state"]
