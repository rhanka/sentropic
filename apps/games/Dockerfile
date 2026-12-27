# SPDX-License-Identifier: Apache-2.0
FROM ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd AS manifests
WORKDIR /app
ENV npm_config_cache=/tmp/npm-cache npm_config_ignore_scripts=true npm_config_audit=false npm_config_fund=false
COPY --chown=65532:65532 apps/games/package.json apps/games/package-lock.json ./

FROM manifests AS build
RUN npm ci
COPY --chown=65532:65532 apps/games/src apps/games/src
COPY --chown=65532:65532 apps/games/build.mjs ./
COPY packages/auth-hono/src/site-login packages/auth-hono/src/site-login
COPY packages/auth-hono/src/oauth/confidential-client.ts packages/auth-hono/src/oauth/crypto-utils.ts packages/auth-hono/src/oauth/
COPY packages/cluster-mesh/src/feedbacks packages/cluster-mesh/src/feedbacks
RUN node build.mjs

FROM build AS test
COPY --chown=65532:65532 apps/games/tests/*.spec.ts apps/games/tests/
COPY packages/auth-hono/tests/__fixtures__/site-login/fake-idp.ts packages/auth-hono/tests/__fixtures__/site-login/
RUN node node_modules/esbuild/bin/esbuild apps/games/tests/*.spec.ts --bundle --packages=external \
    --platform=node --format=esm --out-extension:.js=.mjs --outdir=dist/tests
ENTRYPOINT ["/usr/bin/node"]
CMD ["--test", "--test-concurrency=1", "dist/tests/*.spec.mjs"]

FROM manifests AS production-deps
# Install from the lock without inheriting build-only dependency directories.
RUN npm ci --omit=dev --no-bin-links

FROM ghcr.io/rhanka/base/node:26@sha256:5b1f222ce36091f57c82023e7c0b45ecdd24f28c72d40879e4f61c2f169ef5f5
WORKDIR /srv/games
COPY --from=build --chown=0:0 /app/dist/main.mjs /srv/games/main.mjs
COPY --from=production-deps --chown=0:0 /app/node_modules /srv/games/node_modules
USER 65532:65532
EXPOSE 8082
ENTRYPOINT ["/usr/bin/node"]
CMD ["--max-old-space-size=128", "/srv/games/main.mjs"]
