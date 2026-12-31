FROM node:24-alpine3.24@sha256:e67514e5d0f6c46656005e1b693b2ec9d52e80b641307de684d4a015ba7a4eaf
WORKDIR /repo/apps/web-sessions
ENV CHROMIUM_PATH=/usr/bin/chromium
RUN apk add --no-cache chromium=158.0.8127.107-r0 make zip
COPY apps/web-sessions/package*.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY apps/web-sessions ./
COPY packages/llm-mesh/src /repo/packages/llm-mesh/src
COPY packages/comments/src /repo/packages/comments/src
COPY packages/contracts/src /repo/packages/contracts/src
COPY packages/cluster-mesh/src/shared /repo/packages/cluster-mesh/src/shared
