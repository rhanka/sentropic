# The joint image: Remote's published image untouched, Pages and the joint program
# beside it. The context is the repository root, restricted by
# `Dockerfile.dockerignore`; no other input is needed:
#   docker buildx build -f apps/joint/Dockerfile -t <image> .
# Each product keeps its own dependency tree. Pages sits outside /app, so that it
# can never load a package of Remote by accident.

# Pages: the committed package lock, development tools for the browser shell only.
FROM ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd AS pages
ENV npm_config_cache=/tmp/npm-cache npm_config_ignore_scripts=true npm_config_audit=false npm_config_fund=false
COPY --chown=65532:65532 packages/pages/package.json packages/pages/package-lock.json ./
COPY --chown=65532:65532 packages/pages/server/comments/package.json packages/pages/server/comments/package-lock.json ./server/comments/
RUN npm ci && npm --prefix server/comments ci
# The shell bundle imports the browser-safe assembler from server/comments.
COPY --chown=65532:65532 packages/pages/server/comments/assemble.ts packages/pages/server/comments/validate-d12.ts ./server/comments/
COPY --chown=65532:65532 packages/pages/core ./core
COPY --chown=65532:65532 packages/pages/shell/svelte ./shell/svelte
RUN npm run build && npm prune --omit=dev && npm --prefix server/comments prune --omit=dev

# Published by the CI of main 790290b3b. This line is the only pin: the image gate
# reads it to compare the files. Runtime: /usr/bin/node only, no shell and no npm.
FROM ghcr.io/rhanka/sentropic-apps-remote@sha256:a9065829c7554f5c1599fcaf64663d12b6f2d09ae473ec1d54fcf57f39c2bf21
COPY --from=pages --chown=0:0 /app/package.json /srv/pages/package.json
COPY --from=pages --chown=0:0 /app/node_modules /srv/pages/node_modules
COPY --from=pages --chown=0:0 /app/dist /srv/pages/dist
COPY packages/pages/core /srv/pages/core
COPY packages/pages/shell/svelte/host.ts /srv/pages/shell/svelte/host.ts
COPY packages/pages/server /srv/pages/server
COPY --from=pages --chown=0:0 /app/server/comments/node_modules /srv/pages/server/comments/node_modules
COPY apps/joint/package.json /srv/joint/package.json
COPY apps/joint/src /srv/joint/src
EXPOSE 8081 9091
CMD ["--disable-warning=ExperimentalWarning", "/srv/joint/src/main.ts"]
