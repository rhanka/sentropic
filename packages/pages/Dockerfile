FROM node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00 AS build
WORKDIR /packages/pages
COPY packages/pages/package.json packages/pages/package-lock.json ./
COPY packages/site-header /packages/site-header
RUN npm ci
# The shell bundle imports the browser-safe assembler (no node builtins) from
# server/comments; without these sources `npm run build` cannot resolve it.
COPY packages/pages/server/comments/assemble.ts packages/pages/server/comments/validate-d12.ts ./server/comments/
COPY packages/pages/core ./core
COPY packages/pages/shell/svelte ./shell/svelte
RUN npm run build && npm prune --omit=dev

FROM node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00
LABEL org.opencontainers.image.source="https://github.com/rhanka/sentropic-apps"
WORKDIR /app
COPY --from=build /packages/pages/dist ./dist
COPY --from=build /packages/pages/package.json ./package.json
COPY --from=build /packages/pages/node_modules ./node_modules
COPY --from=build /packages/pages/core ./core
COPY --from=build /packages/pages/shell/svelte/host.ts /packages/pages/shell/svelte/serve.ts ./shell/svelte/
COPY packages/pages/server ./server
USER node
EXPOSE 8080
CMD ["node", "shell/svelte/serve.ts"]
