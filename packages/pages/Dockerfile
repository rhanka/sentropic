FROM node:24-bookworm-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c AS artifacts
WORKDIR /workspace
COPY . .
RUN npm ci --workspace=packages/mcp-platform --workspace=packages/artifacts --include-workspace-root --ignore-scripts --no-audit --no-fund
RUN npm run build --workspace=packages/mcp-platform && npm run build --workspace=packages/artifacts

FROM node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00 AS build
WORKDIR /workspace/packages/pages
COPY --from=artifacts /workspace/packages/artifacts ../artifacts
COPY packages/pages/.npmrc packages/pages/package.json packages/pages/package-lock.json ./
RUN npm ci && node --input-type=module -e "await import('@sentropic/artifacts/adapters/s3-versioned')"
COPY packages/pages/server/comments/package.json packages/pages/server/comments/package-lock.json ./server/comments/
RUN cd server/comments && npm ci
# The shell bundle imports the browser-safe assembler (no node builtins) from
# server/comments; without these sources `npm run build` cannot resolve it.
COPY packages/pages/server/comments/assemble.ts packages/pages/server/comments/validate-d12.ts ./server/comments/
COPY packages/pages/core ./core
COPY packages/pages/shell/svelte ./shell/svelte
RUN npm run build && npm prune --omit=dev

FROM node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00
LABEL org.opencontainers.image.source="https://github.com/rhanka/sentropic"
WORKDIR /app
COPY --from=build /workspace/packages/pages/dist ./dist
COPY --from=build /workspace/packages/pages/package.json ./package.json
COPY --from=build /workspace/packages/pages/node_modules ./node_modules
COPY --from=build /workspace/packages/pages/core ./core
COPY --from=build /workspace/packages/pages/shell/svelte/host.ts /workspace/packages/pages/shell/svelte/serve.ts ./shell/svelte/
COPY packages/pages/server ./server
COPY --from=build /workspace/packages/pages/server/comments/node_modules ./server/comments/node_modules
USER node
EXPOSE 8080
CMD ["node", "shell/svelte/serve.ts"]
