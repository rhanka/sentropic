FROM ghcr.io/rhanka/base/node:26@sha256:5b1f222ce36091f57c82023e7c0b45ecdd24f28c72d40879e4f61c2f169ef5f5
WORKDIR /home/node
COPY --chown=node:node packages/remote/package.json packages/remote/package-lock.json ./
USER node
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY packages/remote/src ./src
COPY packages/remote/deploy/sql ./deploy/sql
EXPOSE 8080
CMD ["node", "--disable-warning=ExperimentalWarning", "src/main.ts"]
