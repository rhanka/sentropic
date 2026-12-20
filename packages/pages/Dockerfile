FROM node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00 AS build
WORKDIR /app
COPY apps/pages/package.json apps/pages/package-lock.json ./
RUN npm ci
COPY apps/pages/server/comments/package.json apps/pages/server/comments/package-lock.json ./server/comments/
RUN cd server/comments && npm ci
# The shell bundle imports the browser-safe assembler (no node builtins) from
# server/comments; without these sources `npm run build` cannot resolve it.
COPY apps/pages/server/comments/assemble.ts apps/pages/server/comments/validate-d12.ts ./server/comments/
COPY apps/pages/core ./core
COPY apps/pages/shell/svelte ./shell/svelte
RUN npm run build && npm prune --omit=dev

FROM node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00
LABEL org.opencontainers.image.source="https://github.com/rhanka/sentropic-apps"
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/core ./core
COPY --from=build /app/shell/svelte/host.ts /app/shell/svelte/serve.ts ./shell/svelte/
COPY apps/pages/server ./server
COPY --from=build /app/server/comments/node_modules ./server/comments/node_modules
USER node
EXPOSE 8080
CMD ["node", "shell/svelte/serve.ts"]
