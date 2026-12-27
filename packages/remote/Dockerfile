# Remote's own image. Build it with `make -f packages/remote/Makefile
# build-remote-image`: the context is the repository root, restricted by
# `Dockerfile.dockerignore`, plus the `candidates` context described below.

# The page archive is separate from the production packages in the root.
FROM scratch AS candidates

# Browser shell: the committed package lock, development tools included.
FROM ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd AS build
ENV npm_config_cache=/tmp/npm-cache
COPY --chown=65532:65532 packages/remote/package.json packages/remote/package-lock.json packages/remote/build.mjs ./
COPY packages/remote/src ./src
COPY packages/site-header/src /site-header/src
COPY --from=candidates /page/sentropic-chat-ui-1.4.1.tgz /page/site-ds.tgz /candidates/page/
RUN npm ci --ignore-scripts --no-audit --no-fund \
  && node -p "require('./package.json').config.chatUiSha256 + '  /candidates/page/sentropic-chat-ui-1.4.1.tgz'" | sha256sum -c - \
  && node -p "require('./package.json').config.siteDsSha256 + '  /candidates/page/site-ds.tgz'" | sha256sum -c - \
  && mkdir -p node_modules/@sentropic/chat-ui node_modules/@sentropic/pane-design-system-svelte \
  && tar -xzf /candidates/page/site-ds.tgz -C node_modules/@sentropic/pane-design-system-svelte \
  && tar -xzf /candidates/page/sentropic-chat-ui-1.4.1.tgz -C node_modules/@sentropic/chat-ui --strip-components=1 \
  && node build.mjs

# Production dependencies. The entrypoint needs the cluster-mesh upgrade bridge,
# which no published release exports yet, so npm resolves the archives packed from
# this commit (`candidates`) with every other package frozen to the committed
# locks (fetched from the URL and integrity each lock records), and the verifier
# proves that resolution. With cluster-mesh 0.31.2 pinned
# in the package lock, this stage becomes `npm ci`.
FROM ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd AS dependencies
ENV npm_config_omit=dev npm_config_ignore_scripts=true npm_config_replace_registry_host=never
COPY package-lock.json /repo/
COPY scripts/ci /repo/scripts/ci
COPY packages/remote/scripts /repo/packages/remote/scripts
COPY --chown=65532:65532 packages/remote/package.json packages/remote/package-lock.json ./
COPY --from=candidates / /candidates
RUN node /repo/scripts/ci/locked-consumer.mjs --loglevel=error /candidates/*.tgz \
  && node /repo/packages/remote/scripts/verify-packed-consumer.mjs /app /candidates/*.tgz

# Runtime: only /usr/bin/node (the entrypoint), no shell and no npm. Files stay
# owned by root and world-readable: the pod runs as 1000 on a read-only root.
FROM ghcr.io/rhanka/base/node:26@sha256:5b1f222ce36091f57c82023e7c0b45ecdd24f28c72d40879e4f61c2f169ef5f5
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist/ui ./dist/ui
COPY packages/remote/package.json ./package.json
COPY packages/remote/src ./src
COPY packages/remote/deploy/sql ./deploy/sql
EXPOSE 8080 9090
USER 65532
CMD ["--disable-warning=ExperimentalWarning", "src/main.ts"]
