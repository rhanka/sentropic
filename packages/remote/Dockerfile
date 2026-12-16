# Build stage: the rhanka base runtime image carries only the Node binary
# (no shell, no npm), so dependencies install here and ship as a layer.
FROM node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00 AS build
WORKDIR /home/node
COPY --chown=node:node packages/remote/package.json packages/remote/package-lock.json ./
USER node
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
# Runtime stage: ghcr.io/rhanka/base/node (owner ruling: Remote's own image,
# no dependency on the Pages package). Entrypoint is /usr/bin/node and the
# image user is 65532; CMD carries only node's own arguments.
FROM ghcr.io/rhanka/base/node:26@sha256:5b1f222ce36091f57c82023e7c0b45ecdd24f28c72d40879e4f61c2f169ef5f5
WORKDIR /app
COPY --from=build --chown=65532:65532 /home/node/node_modules ./node_modules
COPY --chown=65532:65532 packages/remote/src ./src
COPY --chown=65532:65532 packages/remote/deploy/sql ./deploy/sql
EXPOSE 8080
USER 65532
CMD ["--disable-warning=ExperimentalWarning", "src/main.ts"]
