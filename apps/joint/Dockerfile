# The joint image: Remote's published image untouched, Pages and the joint program
# beside it. The context is the repository root, restricted by
# `Dockerfile.dockerignore`; no other input is needed:
#   docker buildx build -f apps/joint/Dockerfile -t <image> .
# Each product keeps its own dependency tree. Pages sits outside /app, so that it
# can never load a package of Remote by accident.

ARG PAGES_LIVE_SOURCE=49261f0795650ab9303ccb3d39e6138e052d4283

# Pages: the committed package lock, development tools for the browser shell only.
FROM ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd AS pages
ENV npm_config_cache=/tmp/npm-cache npm_config_ignore_scripts=true npm_config_audit=false npm_config_fund=false
COPY --chown=65532:65532 packages/pages/package.json packages/pages/package-lock.json ./
COPY --chown=65532:65532 packages/site-header /site-header
RUN npm ci
# The shell bundle imports the browser-safe assembler from server/comments.
COPY --chown=65532:65532 packages/pages/server/comments/assemble.ts packages/pages/server/comments/validate-d12.ts ./server/comments/
COPY --chown=65532:65532 packages/pages/core ./core
COPY --chown=65532:65532 packages/pages/shell/svelte ./shell/svelte
COPY apps/joint/src ./apps/joint/src
COPY packages/auth-hono/src/site-login ./packages/auth-hono/src/site-login
COPY packages/auth-hono/src/oauth/confidential-client.ts packages/auth-hono/src/oauth/crypto-utils.ts ./packages/auth-hono/src/oauth/
COPY packages/cluster-mesh/src/feedbacks ./packages/cluster-mesh/src/feedbacks
RUN npm run build \
    && node node_modules/esbuild/bin/esbuild apps/joint/src/games-worker.ts --bundle --packages=external --platform=node --format=esm --outfile=games-worker.mjs \
    && npm prune --omit=dev
# The context allowlist excludes package-root data files. Materialize the pin here
# and have the image gate compare it with packages/pages/LIVE_SOURCE.
ARG PAGES_LIVE_SOURCE
RUN printf '%s\n' "$PAGES_LIVE_SOURCE" > LIVE_SOURCE

# Published by the CI of main 69f27f2940dbb7710400847eb20b9aa5976e21ca.
# This commit and the digest below are the only pin, and change together: the image gate
# compares the files with the digest, the browser gate runs the tests of the commit.
# Runtime: /usr/bin/node only, no shell and no npm.
FROM ghcr.io/rhanka/sentropic-apps-remote@sha256:7dc33401abc726aea2f555642dca4bc93d91050cfc6e692133b239c93c779601
ARG PAGES_LIVE_SOURCE
LABEL ca.sent-tech.pages.live-source="${PAGES_LIVE_SOURCE}"
COPY --from=pages --chown=0:0 /app/LIVE_SOURCE /srv/pages/LIVE_SOURCE
COPY --from=pages --chown=0:0 /app/package.json /srv/pages/package.json
COPY --from=pages --chown=0:0 /app/node_modules /srv/pages/node_modules
COPY --from=pages --chown=0:0 /app/dist /srv/pages/dist
COPY --from=pages --chown=0:0 /app/games-worker.mjs /srv/pages/games-worker.mjs
COPY packages/pages/core /srv/pages/core
COPY packages/pages/shell/svelte/host.ts /srv/pages/shell/svelte/host.ts
COPY packages/pages/server /srv/pages/server
COPY apps/joint/package.json /srv/joint/package.json
COPY apps/joint/src /srv/joint/src
EXPOSE 8081 8082 9091
CMD ["--disable-warning=ExperimentalWarning", "/srv/joint/src/main.ts"]
