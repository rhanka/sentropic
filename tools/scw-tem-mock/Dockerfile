FROM ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd AS build

WORKDIR /app

COPY --chown=65532:65532 package.json package-lock.json ./
RUN npm_config_cache=/tmp/npm-cache npm ci --omit=dev

FROM ghcr.io/rhanka/base/node:26@sha256:5b1f222ce36091f57c82023e7c0b45ecdd24f28c72d40879e4f61c2f169ef5f5
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY package.json index.js ./
USER 65532:65532
CMD ["index.js"]
