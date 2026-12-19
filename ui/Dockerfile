# syntax=docker/dockerfile:1.19.0@sha256:b6afd42430b15f2d2a4c5a02b919e98a525b785b1aaff16747d2f623364e39b6
# Keep freshly packaged downloads outside the compiler's cache inputs. API-only
# builds preserve their existing optional-desktop behavior on a fresh checkout.
FROM node:24-alpine3.24@sha256:e67514e5d0f6c46656005e1b693b2ec9d52e80b641307de684d4a015ba7a4eaf AS static-assets
WORKDIR /assets
COPY ui/static/ ./
RUN if [ -d cowork-desktop ]; then \
    test -s cowork-desktop/cowork.exe && test -s cowork-desktop/cowork-desktop-metadata.json; fi

FROM node:24-alpine3.24@sha256:e67514e5d0f6c46656005e1b693b2ec9d52e80b641307de684d4a015ba7a4eaf AS base
WORKDIR /workspace
RUN apk add --no-cache zip
COPY package.json package-lock.json* ./
COPY api/package.json ./api/package.json
COPY ui/package.json ./ui/package.json
COPY packages/chat-core/package.json ./packages/chat-core/package.json
COPY packages/cluster-mesh/package.json ./packages/cluster-mesh/package.json
COPY packages/llm-mesh/package.json ./packages/llm-mesh/package.json
RUN npm ci --workspaces --include-workspace-root
# Security: audit production deps for HIGH/CRITICAL. Exception-aware gate
# (GHSA allowlist + expiry) — see .security/audit-gate.mjs + vulnerability-register.yaml.
COPY .security/audit-gate.mjs .security/audit-allowlist.json ./.security/
RUN node .security/audit-gate.mjs --omit=dev --workspace sentropic-ui
# API/browser sources do not participate in either UI profile.
COPY --exclude=**/cowork-desktop --exclude=**/cowork-desktop/** ui ./ui
COPY packages ./packages
# The UI consumes @sentropic/chat-core through a file: link whose dist-form
# exports require built dists. Build them in dependency order (contracts, then
# events, then chat-core) so typecheck, tests and the production bundle resolve.
RUN rm -rf packages/contracts/dist && npm run build --workspace=@sentropic/contracts
RUN rm -rf packages/events/dist && npm run build --workspace=@sentropic/events
RUN rm -rf packages/chat-core/dist && npm run build --workspace=@sentropic/chat-core

FROM base AS development
WORKDIR /workspace/ui
CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0", "--port", "5173"]

# Execute the existing suite without exporting/loading a development image.
# CI disables this stage's cache so a warm build still executes every test.
FROM base AS ui-tests
WORKDIR /workspace/ui
ARG VITE_API_BASE_URL=http://localhost:8787/api/v1
ARG VITE_EXTENSION_PROFILE=uat
ARG VITE_EXTENSION_API_BASE_URL=http://localhost:8787/api/v1
ARG VITE_EXTENSION_APP_BASE_URL=http://localhost:5173
ARG VITE_EXTENSION_WS_BASE_URL=
COPY api/package-lock.json /workspace/api/package-lock.json
COPY Makefile docker-compose*.yml /workspace/
COPY .github/workflows/ci.yml /workspace/.github/workflows/ci.yml
COPY deploy/k8s/base/30-api.yaml deploy/k8s/base/40-ui.yaml /workspace/deploy/k8s/base/
RUN npx --no-install svelte-kit sync && npm test && mkdir /test-passed && touch /test-passed/ui

FROM scratch AS ui-test-output
COPY --from=ui-tests /test-passed/ /

FROM base AS build
WORKDIR /workspace/ui
ARG VITE_API_BASE_URL=/api/v1
ARG VITE_EXTENSION_PROFILE
ARG VITE_EXTENSION_API_BASE_URL
ARG VITE_EXTENSION_APP_BASE_URL
ARG VITE_EXTENSION_WS_BASE_URL=
ENV VITE_API_BASE_URL=$VITE_API_BASE_URL
ENV VITE_EXTENSION_PROFILE=$VITE_EXTENSION_PROFILE
ENV VITE_EXTENSION_API_BASE_URL=$VITE_EXTENSION_API_BASE_URL
ENV VITE_EXTENSION_APP_BASE_URL=$VITE_EXTENSION_APP_BASE_URL
ENV VITE_EXTENSION_WS_BASE_URL=$VITE_EXTENSION_WS_BASE_URL
RUN echo "VITE_API_BASE_URL=$VITE_API_BASE_URL"
RUN echo "VITE_EXTENSION_PROFILE=$VITE_EXTENSION_PROFILE"
RUN echo "VITE_EXTENSION_API_BASE_URL=$VITE_EXTENSION_API_BASE_URL"
RUN echo "VITE_EXTENSION_APP_BASE_URL=$VITE_EXTENSION_APP_BASE_URL"
RUN test ! -e static/cowork-desktop/cowork.exe && npm run build && \
    test -f chrome-ext/dist/manifest.json && \
    test -f chrome-ext/dist/content.js && \
    test -f chrome-ext/dist/chrome-ext/popup.html && \
    test -f chrome-ext/dist/chrome-ext/sidepanel.html && \
    test -f static/chrome-extension/sentropic-chrome-extension.zip && \
    test -f static/vscode-extension/sentropic-vscode-extension.vsix && \
    test -f vscode-ext/dist/extension.cjs
CMD ["npm", "run", "build"]

# A distinct static profile is exported without rebuilding a development image.
FROM scratch AS static-output
COPY --from=build /workspace/ui/build /
COPY --from=static-assets /assets/ /

FROM nginx:1.31.5-alpine3.24@sha256:72ba65eb42c10344912a84ff42408db7d34f2feb642204570ab8fc5ffd29f1d3 AS nginx-runtime
# The nginx APK requires /bin/sh for install scripts. Copy its pinned binary
# and install only its shared library dependencies into a fresh Alpine root.
# Retain the OS release and apk database so Trivy can scan the shipped libraries.
RUN apk --root /runtime --initdb --no-cache --no-scripts \
        --keys-dir /etc/apk/keys --repositories-file /etc/apk/repositories \
        add alpine-release musl pcre2 libssl3 libcrypto3 zlib && \
    mkdir -p /runtime/etc/nginx/conf.d /runtime/usr/sbin /runtime/var/log && \
    cp /usr/sbin/nginx /runtime/usr/sbin/ && \
    cp /etc/nginx/mime.types /runtime/etc/nginx/ && \
    cp -a /var/log/nginx /runtime/var/log/ && \
    sed -e '/^user /d' -e 's|/run/nginx.pid|/var/cache/nginx/nginx.pid|' \
        /etc/nginx/nginx.conf > /runtime/etc/nginx/nginx.conf && \
    mkdir -p /runtime/var/cache/nginx && chown nginx:nginx /runtime/var/cache/nginx && \
    test ! -e /runtime/bin/sh && test ! -e /runtime/bin/busybox && test ! -e /runtime/usr/bin/ssl_client

FROM scratch AS production
COPY --from=nginx-runtime /runtime/ /
COPY --from=build /workspace/ui/build /usr/share/nginx/html
COPY --from=static-assets /assets/ /usr/share/nginx/html/
COPY ui/nginx/default.conf /etc/nginx/conf.d/default.conf
USER 101:101
RUN ["/usr/sbin/nginx", "-v"]
EXPOSE 5173
STOPSIGNAL SIGQUIT
CMD ["/usr/sbin/nginx", "-g", "daemon off;"]
