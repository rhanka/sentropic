# syntax=docker/dockerfile:1.4
# Derive the reduced manifest and lock set for the image's dependency closure
# BEFORE installing: the derived tree (/tmp/out) depends only on the api closure's
# inputs, so a version bump in an unrelated workspace invalidates at most this
# cheap stage — never the install layer below. The pruned lock keeps entries
# verbatim from the committed lock (lockfile-exact, no re-resolution).
# CI10-S4: the toolbox may build its source layer on a prebuilt, verified
# dependency image (ci-tool-deps). Defaults keep every other target unchanged.
ARG BASE_FROM=dependencies
ARG TOOL_DEPS_IMAGE=ci-tool-deps
FROM ghcr.io/rhanka/base/node-dev:26@sha256:c5040cd55a12d3a71cda6e9cdab192daf9df12f084959d41b5cde687e2fc5b51 AS deps-manifests
WORKDIR /workspace
COPY --chown=65532 package.json package-lock.json* ./
COPY --chown=65532 api/package.json ./api/package.json
COPY --chown=65532 packages/artifacts/package.json ./packages/artifacts/package.json
COPY --chown=65532 packages/auth-client/package.json ./packages/auth-client/package.json
COPY --chown=65532 packages/auth-hono/package.json ./packages/auth-hono/package.json
COPY --chown=65532 packages/chat-core/package.json ./packages/chat-core/package.json
COPY --chown=65532 packages/chat-server/package.json ./packages/chat-server/package.json
COPY --chown=65532 packages/cluster-mesh/package.json ./packages/cluster-mesh/package.json
COPY --chown=65532 packages/comments/package.json ./packages/comments/package.json
COPY --chown=65532 packages/connector-host/package.json ./packages/connector-host/package.json
COPY --chown=65532 packages/contracts/package.json ./packages/contracts/package.json
COPY --chown=65532 packages/events/package.json ./packages/events/package.json
COPY --chown=65532 packages/flow/package.json ./packages/flow/package.json
COPY --chown=65532 packages/llm-gateway/package.json ./packages/llm-gateway/package.json
COPY --chown=65532 packages/llm-mesh/package.json ./packages/llm-mesh/package.json
COPY --chown=65532 packages/mcp-auth/package.json ./packages/mcp-auth/package.json
COPY --chown=65532 packages/mcp-connector-google/package.json ./packages/mcp-connector-google/package.json
COPY --chown=65532 packages/mcp-platform/package.json ./packages/mcp-platform/package.json
COPY --chown=65532 packages/oauth-verify/package.json ./packages/oauth-verify/package.json
COPY --chown=65532 packages/skills/package.json ./packages/skills/package.json
COPY --chown=65532 packages/ubo-contracts/package.json ./packages/ubo-contracts/package.json
RUN <<'PRUNE'
cat > /tmp/prune-lock.mjs <<'EOF'
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const ws = '/workspace';
const out = '/tmp/out';
const closureSections = ['dependencies', 'optionalDependencies'];
const walkSections = ['dependencies', 'devDependencies', 'optionalDependencies'];
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

const rootManifest = readFileSync(join(ws, 'package.json'));
const lock = readJson(join(ws, 'package-lock.json'));
const api = readJson(join(ws, 'api/package.json'));

// Candidate workspaces: exactly the manifests copied into this stage.
const candidates = new Map(); // package name -> { dir, manifest }
for (const dir of readdirSync(join(ws, 'packages'))) {
  const manifest = readJson(join(ws, 'packages', dir, 'package.json'));
  candidates.set(manifest.name, { dir: `packages/${dir}`, manifest });
}

// Runtime dependency closure of the api workspace over the present candidates:
// a workspace ships in this image only when something that ships depends on it
// at runtime. Workspace references in devDependencies and peerDependencies do
// not extend the closure: build-time needs are covered by each workspace's own
// registry devDependencies (kept in the lock walk below), and today's image
// already runs chat-core with its optional chat-ui peer unsatisfied.
const closure = new Map(); // package name -> workspace dir
const queue = [api];
while (queue.length > 0) {
  const manifest = queue.pop();
  for (const section of closureSections) {
    for (const name of Object.keys(manifest[section] || {})) {
      const candidate = candidates.get(name);
      if (candidate && !closure.has(name)) {
        closure.set(name, candidate.dir);
        queue.push(candidate.manifest);
      }
    }
  }
}
// packages/skills source is bundled into the api build via relative imports and
// exercised by the api test suites; isolated-vm and gray-matter resolve only
// through its manifest, so it stays an installed workspace of this image.
// The remaining members are the workspaces this image compiles: each
// `npm --workspace X run build` in the base stage needs X's manifest present
// and X's registry devDependencies installed (e.g. @sentropic/artifacts, which
// nothing requires at runtime — cluster-mesh only peers on it).
const buildWorkspaces = [
  '@sentropic/artifacts', '@sentropic/auth-client', '@sentropic/auth-hono',
  '@sentropic/chat-core', '@sentropic/chat-server', '@sentropic/cluster-mesh',
  '@sentropic/comments', '@sentropic/connector-host', '@sentropic/contracts',
  '@sentropic/events', '@sentropic/flow', '@sentropic/llm-gateway',
  '@sentropic/llm-mesh', '@sentropic/mcp-auth', '@sentropic/mcp-connector-google',
  '@sentropic/mcp-platform', '@sentropic/oauth-verify', '@sentropic/ubo-contracts',
  '@sentropic/skills',
];
for (const name of buildWorkspaces) {
  const candidate = candidates.get(name);
  if (candidate) closure.set(name, candidate.dir);
}
const workspaceDirs = new Set(closure.values());
const rootName = JSON.parse(rootManifest).name;

// Prune the committed lock to the closure's dependency set. Entries are copied
// verbatim: resolved versions stay exactly what the committed lock pinned.
const keep = new Set(['', 'api', ...workspaceDirs]);
const pending = [...keep];
// npm links every installed workspace into the root node_modules; keep those
// link entries so the pruned lock matches the ideal tree of the -w selection.
for (const [name, dir] of [...closure, [api.name, 'api'], [rootName, '']]) {
  const key = `node_modules/${name}`;
  const entry = lock.packages[key];
  if (entry && entry.link && entry.resolved === dir) keep.add(key);
}
const resolve = (from, name, required) => {
  let dir = from;
  for (;;) {
    const key = (dir ? `${dir}/` : '') + `node_modules/${name}`;
    const entry = lock.packages[key];
    if (entry) {
      if (entry.link && entry.resolved) {
        // Workspace link: resolve only shipped workspaces; a build-time or peer
        // reference to a workspace this image does not ship stays unsatisfied,
        // exactly as in the full build (e.g. chat-core's optional chat-ui peer).
        if (workspaceDirs.has(entry.resolved)) {
          if (!keep.has(key)) { keep.add(key); pending.push(key); }
          if (!keep.has(entry.resolved)) { keep.add(entry.resolved); pending.push(entry.resolved); }
          return;
        }
        if (!required) {
          // Keep the lock's link and target entries so npm ci resolves the slot
          // from the committed lock (e.g. chat-core's devDependency on chat-ui):
          // the link ends up dangling — the target manifest is not shipped —
          // which is exactly how the full build satisfies that slot today.
          keep.add(key);
          if (lock.packages[entry.resolved]) keep.add(entry.resolved);
          return;
        }
        break;
      }
      if (!keep.has(key)) { keep.add(key); pending.push(key); }
      return;
    }
    if (dir === '') break;
    dir = dir.lastIndexOf('/') === -1 ? '' : dir.slice(0, dir.lastIndexOf('/'));
  }
  if (required) {
    console.error(`prune-lock: ${name} (required by ${from || '(root)'}) has no lock entry in the shipped closure`);
    process.exit(1);
  }
};
while (pending.length > 0) {
  const from = pending.pop();
  const entry = lock.packages[from];
  for (const section of walkSections) {
    for (const name of Object.keys(entry[section] || {})) {
      resolve(from, name, section !== 'devDependencies');
    }
  }
  for (const name of Object.keys(entry.peerDependencies || {})) {
    resolve(from, name, false);
  }
}

// Rebuild the lock in the original key order for byte-stable output.
const packages = {};
for (const key of Object.keys(lock.packages)) {
  if (keep.has(key)) packages[key] = lock.packages[key];
}
mkdirSync(join(out, 'api'), { recursive: true });
// --legacy-peer-deps (required: with the ui workspace gone, npm would
// re-resolve chat-core's @sentropic/chat-ui peer from the registry and drag
// the whole UI dependency stack back in) also drops peer-only lock entries.
// The shipped workspaces' only such entry is jose (peer of oauth-verify,
// auth-client, auth-hono, mcp-auth); declare it as a regular dependency of
// the derived root so the pinned lock version still installs. Range comes
// from oauth-verify's own peer declaration.
const rootManifestJson = JSON.parse(rootManifest);
const joseRange = JSON.parse(readFileSync(join(ws, 'packages/oauth-verify/package.json'))).peerDependencies?.jose;
if (joseRange) {
  rootManifestJson.dependencies = { ...(rootManifestJson.dependencies || {}), jose: joseRange };
}
writeFileSync(join(out, 'package.json'), `${JSON.stringify(rootManifestJson, null, 2)}\n`);
if (joseRange && packages['']) {
  packages[''].dependencies = { ...(packages[''].dependencies || {}), jose: joseRange };
}
writeFileSync(join(out, 'package-lock.json'), `${JSON.stringify({ ...lock, packages }, null, 2)}\n`);
writeFileSync(join(out, 'api/package.json'), readFileSync(join(ws, 'api/package.json')));
for (const dir of [...workspaceDirs].sort()) {
  mkdirSync(join(out, dir), { recursive: true });
  writeFileSync(join(out, dir, 'package.json'), readFileSync(join(ws, dir, 'package.json')));
}
console.log(`prune-lock: kept ${Object.keys(packages).length} of ${Object.keys(lock.packages).length} lock entries; workspaces: api, ${[...workspaceDirs].sort().join(', ')}`);
EOF
node /tmp/prune-lock.mjs
PRUNE
FROM ghcr.io/rhanka/base/node-dev:26@sha256:c5040cd55a12d3a71cda6e9cdab192daf9df12f084959d41b5cde687e2fc5b51 AS dependencies
# The node-dev base already pins npm and its bundled dependency tree, so the
# Alpine npm repin and the seven CVE patches that followed (brace-expansion,
# undici, http-cache-semantics, glob, tar, minimatch, picomatch) are owned by
# the base image now, not by this Dockerfile. Only the tool catalog stays.
COPY --chown=65532 scripts/ci/locked-tools.mjs scripts/ci/tool-locks.json /opt/ci-tools/
WORKDIR /workspace
# Install only the api dependency closure (20 workspaces), lockfile-exact from
# the pruned lock derived above: no ui, no chat-ui, no unrelated workspace deps.
# --legacy-peer-deps keeps the install lockfile-exact: with the ui workspace
# gone, nothing satisfies chat-core's optional @sentropic/chat-ui peer and npm
# would re-resolve it from the registry (EUSAGE) instead of trusting the
# committed lock; every non-optional peer of the installed set still resolves
# from the lock. The cache mount keeps the npm download cache out of the layer
# stack so re-installs after unrelated workspace bumps hit the warm cache.
COPY --chown=65532 --from=deps-manifests /tmp/out/package.json /tmp/out/package-lock.json ./
COPY --chown=65532 --from=deps-manifests /tmp/out/api/package.json ./api/package.json
COPY --chown=65532 --from=deps-manifests /tmp/out/packages ./packages
RUN --mount=type=cache,target=/tmp/npm-cache,uid=65532,gid=65532 \
    npm_config_cache=/tmp/npm-cache npm ci --legacy-peer-deps --include-workspace-root \
      -w api \
      -w @sentropic/artifacts \
      -w @sentropic/auth-client \
      -w @sentropic/auth-hono \
      -w @sentropic/chat-core \
      -w @sentropic/chat-server \
      -w @sentropic/cluster-mesh \
      -w @sentropic/comments \
      -w @sentropic/connector-host \
      -w @sentropic/contracts \
      -w @sentropic/events \
      -w @sentropic/flow \
      -w @sentropic/llm-gateway \
      -w @sentropic/llm-mesh \
      -w @sentropic/mcp-auth \
      -w @sentropic/mcp-connector-google \
      -w @sentropic/mcp-platform \
      -w @sentropic/oauth-verify \
      -w @sentropic/skills \
      -w @sentropic/ubo-contracts
# Security: audit production deps for HIGH/CRITICAL. Exception-aware gate
# (GHSA allowlist + expiry) — see .security/audit-gate.mjs + vulnerability-register.yaml.
COPY --chown=65532 .security/audit-gate.mjs .security/audit-allowlist.json ./.security/
RUN node .security/audit-gate.mjs --omit=dev --workspaces --include-workspace-root

FROM ${BASE_FROM} AS base
# Explicit production inputs only (fix/api-image-canonical-artifact): no blind
# `COPY . .`, so unhashed sources (ui/**, e2e suites, non-consumed packages)
# can never perturb the canonical tag. Every source below is hashed into
# API_VERSION; the regression suite fails on any COPY/hash divergence.
COPY --chown=65532 api ./api
COPY --chown=65532 packages/artifacts ./packages/artifacts
COPY --chown=65532 packages/auth-client ./packages/auth-client
COPY --chown=65532 packages/auth-hono ./packages/auth-hono
COPY --chown=65532 packages/chat-core ./packages/chat-core
COPY --chown=65532 packages/chat-server ./packages/chat-server
COPY --chown=65532 packages/cluster-mesh ./packages/cluster-mesh
COPY --chown=65532 packages/comments ./packages/comments
COPY --chown=65532 packages/connector-host ./packages/connector-host
COPY --chown=65532 packages/contracts ./packages/contracts
COPY --chown=65532 packages/events ./packages/events
COPY --chown=65532 packages/flow ./packages/flow
COPY --chown=65532 packages/llm-gateway ./packages/llm-gateway
COPY --chown=65532 packages/llm-mesh ./packages/llm-mesh
COPY --chown=65532 packages/mcp-auth ./packages/mcp-auth
COPY --chown=65532 packages/mcp-connector-google ./packages/mcp-connector-google
COPY --chown=65532 packages/mcp-platform ./packages/mcp-platform
COPY --chown=65532 packages/oauth-verify ./packages/oauth-verify
COPY --chown=65532 packages/skills ./packages/skills
COPY --chown=65532 packages/ubo-contracts ./packages/ubo-contracts
COPY --chown=65532 apps/auth-idp ./apps/auth-idp
COPY --chown=65532 apps/artifact-content ./apps/artifact-content
COPY --chown=65532 apps/sandbox-node/src/contract.ts ./apps/sandbox-node/src/contract.ts
COPY --chown=65532 apps/llm-gateway ./apps/llm-gateway
COPY --chown=65532 e2e/package.json e2e/package-lock.json ./e2e/
COPY --chown=65532 e2e/tests/fixtures ./e2e/tests/fixtures
RUN npm --workspace @sentropic/llm-mesh run build
RUN npm --workspace @sentropic/oauth-verify run build
RUN npm --workspace @sentropic/mcp-auth run build
RUN npm --workspace @sentropic/auth-hono run build
RUN npm --workspace @sentropic/llm-gateway run build
RUN npm --workspace @sentropic/auth-client run build
RUN npm --workspace @sentropic/contracts run build
RUN npm --workspace @sentropic/events run build
# Compile runtime declarations against published neutral UI contracts.
RUN set -eu; \
    peer_dir="$(mktemp -d)"; \
    trap 'rm -rf "$peer_dir" packages/chat-core/node_modules/@sentropic/chat-ui' EXIT; \
    node /opt/ci-tools/locked-tools.mjs --prefix "$peer_dir" --ignore-scripts --no-audit --no-fund @sentropic/chat-ui@0.34.1 svelte@5.55.7; \
    mkdir -p packages/chat-core/node_modules/@sentropic; \
    rm -rf packages/chat-core/node_modules/@sentropic/chat-ui; \
    ln -s "$peer_dir/node_modules/@sentropic/chat-ui" packages/chat-core/node_modules/@sentropic/chat-ui; \
    npm --workspace @sentropic/chat-core run build
RUN npm --workspace @sentropic/chat-server run build
RUN npm --workspace @sentropic/mcp-platform run build
RUN npm --workspace @sentropic/artifacts run build
RUN npm --workspace @sentropic/comments run build
RUN npm --workspace @sentropic/cluster-mesh run build
RUN npm --workspace @sentropic/flow run build
RUN npm --workspace @sentropic/connector-host run build
RUN npm --workspace @sentropic/mcp-connector-google run build
RUN npm --workspace @sentropic/ubo-contracts run build

FROM base AS development
WORKDIR /workspace/api
CMD ["npm", "run", "dev"]

# Retain legacy esbuild interfaces while rebuilding their embedded Go runtime.
FROM golang:1.26.10-alpine3.23@sha256:a07f231c19b03e6106cf442f02a5bcf262147e744d15b7b5e4b6d81d420c70a0 AS ci-esbuild
# Static Go binaries: ci-tool-base executes these esbuild ELFs on the glibc node-dev
# stage, so the musl toolchain must not leave a dynamically linked build.
ENV CGO_ENABLED=0
RUN mkdir -p /patched && \
    GOBIN=/patched go install github.com/evanw/esbuild/cmd/esbuild@v0.19.12 && \
    mv /patched/esbuild /patched/esbuild-0.19.12 && \
    GOBIN=/patched go install github.com/evanw/esbuild/cmd/esbuild@v0.18.20 && \
    mv /patched/esbuild /patched/esbuild-0.18.20

# CI runners retain npm, devDependencies, test sources and built workspaces.
# This target is a toolbox only; the production target is the shipped SUT.
# Keep npm/esbuild preparation independent of source-dependent workspace builds.
FROM dependencies AS ci-tool-base
# Staged under /tmp: this stage is uid 65532, and removing a directory under / needs
# write access on /, which it never has. /tmp is 1777 on node-dev.
COPY --chown=65532 --from=ci-esbuild /tmp/patched /tmp/patched
RUN test "$(node -p "require('/workspace/node_modules/esbuild/package.json').version")" = 0.19.12 && \
    test "$(node -p "require('/workspace/node_modules/@esbuild-kit/core-utils/node_modules/esbuild/package.json').version")" = 0.18.20 && \
    architecture="$(node -p 'process.arch')" && \
    cp /tmp/patched/esbuild-0.19.12 /workspace/node_modules/@esbuild/linux-${architecture}/bin/esbuild && \
    cp /tmp/patched/esbuild-0.19.12 /workspace/node_modules/esbuild/bin/esbuild && \
    cp /tmp/patched/esbuild-0.18.20 /workspace/node_modules/@esbuild-kit/core-utils/node_modules/@esbuild/linux-${architecture}/bin/esbuild && \
    cp /tmp/patched/esbuild-0.18.20 /workspace/node_modules/@esbuild-kit/core-utils/node_modules/esbuild/bin/esbuild && \
    /workspace/node_modules/esbuild/bin/esbuild --version | grep -qx '0.19.12' && \
    /workspace/node_modules/@esbuild-kit/core-utils/node_modules/esbuild/bin/esbuild --version | grep -qx '0.18.20' && \
    rm -rf /tmp/patched
# SECDAILY-EX6 (ACT-L04): pin the native ast-grep release asset by sha256. Prebuilt ELF
# bytes only; no package-manager install and no install hooks. The gnu binary is executed
# on the glibc-pinned Node lane, never at build time on this stage.
# node-dev ships no wget/curl, so the asset is fetched with node's own fetch and hashed
# in-process; /opt is root-owned, so this one step keeps root and the stage reverts after.
USER root
RUN node -e "\
const { createHash } = require('node:crypto');\
const { writeFileSync } = require('node:fs');\
const [url, dest, want] = process.argv.slice(1);\
(async () => {\
  const res = await fetch(url);\
  if (!res.ok) { console.error('ast-grep download failed: ' + res.status); process.exit(1); }\
  const bytes = Buffer.from(await res.arrayBuffer());\
  const got = createHash('sha256').update(bytes).digest('hex');\
  if (got !== want) { console.error('ast-grep sha256 mismatch: ' + got); process.exit(1); }\
  writeFileSync(dest, bytes);\
  console.log('ast-grep asset pinned: ' + got);\
})();" \
      https://github.com/ast-grep/ast-grep/releases/download/0.51.0/app-x86_64-unknown-linux-gnu.zip \
      /tmp/ast-grep.zip \
      a7eead5552d3a8daad70f5d50d935da44bd0c138e946b5b0a96b1d38169fa639 && \
    mkdir -p /opt/ast-grep && \
    unzip -q -o /tmp/ast-grep.zip -d /opt/ast-grep && \
    rm -f /tmp/ast-grep.zip && \
    test -x /opt/ast-grep/sg && test -x /opt/ast-grep/ast-grep
USER 65532

# Non-browser API checks need no Chromium or duplicate Playwright installation.
# The screen smoke uses the separately qualified E2E image's browser instead.
FROM ghcr.io/rhanka/base/node-dev:26@sha256:c5040cd55a12d3a71cda6e9cdab192daf9df12f084959d41b5cde687e2fc5b51 AS ci-tool-deps
WORKDIR /workspace
# Dependency-only toolbox image: keyed solely by lockfiles, manifests, tool locks and
# this Dockerfile, so main publishes it once and every PR run pulls it by digest.
# Copy the prepared filesystem, not the install/cache history of its layers.
# npm itself is no longer transplanted: ci-tool-base and this stage share node-dev's
# own pinned npm, so there is nothing to replace.
COPY --chown=65532 --from=ci-tool-base /workspace /workspace
COPY --chown=65532 --from=ci-tool-base /opt/ci-tools /opt/ci-tools
COPY --chown=65532 --from=ci-tool-base /opt/ast-grep /opt/ast-grep

# Thin source layer: workspace sources and their builds on top of the dependency image.
FROM ${TOOL_DEPS_IMAGE} AS ci-tools
# The Alpine busybox/libcrypto3/libssl3 CVE pins that used to live here are gone with
# the Alpine base: node-dev is an apko/Wolfi image whose package set the base-images
# lane scans and pins (0 High/Critical at this digest). Restating Alpine package
# versions here would not even resolve on Wolfi.
COPY --chown=65532 apps/sandbox-node ./apps/sandbox-node
COPY --chown=65532 --from=base /workspace/api /workspace/api
COPY --chown=65532 --from=base /workspace/packages /workspace/packages
COPY --chown=65532 --from=base /workspace/apps /workspace/apps
COPY --chown=65532 --from=base /workspace/e2e /workspace/e2e
WORKDIR /workspace/api
CMD ["npm", "run", "dev"]

# BR-39 deploy (D4-a) — IdP screens build stage. Self-contained, mirrors
# apps/auth-idp/web/Dockerfile (NOT a root workspace member; pulls @sentropic/auth-ui
# via the relative `file:` dependency). Output: apps/auth-idp/web/build, COPYed into
# the production stage so the SAME api image can serve the IdP login/consent screens.
FROM ghcr.io/rhanka/base/node-dev:26@sha256:c5040cd55a12d3a71cda6e9cdab192daf9df12f084959d41b5cde687e2fc5b51 AS idp-web-build
WORKDIR /workspace
COPY --chown=65532 packages/auth-ui ./packages/auth-ui
COPY --chown=65532 apps/auth-idp/web/package.json apps/auth-idp/web/package-lock.json* ./apps/auth-idp/web/
WORKDIR /workspace/apps/auth-idp/web
RUN npm ci
# Security: audit production dependencies for HIGH/CRITICAL vulnerabilities.
RUN npm audit --audit-level=high --omit=dev
COPY --chown=65532 apps/auth-idp/web ./
RUN npm run build
# Build assertion: the SPA fallback must exist or the IdP degrades to a JSON stub
# (no login page) at runtime. Fail the image build instead of failing silently.
RUN test -f build/404.html || (echo "IdP screens build missing SPA fallback 404.html" && exit 1)

FROM base AS build
WORKDIR /workspace/api
RUN npm run build
# BR-39 deploy (D4-a) — also compile the standalone IdP entrypoint so the SAME
# api image can run the IdP via a k8s `command:` override. esbuild bundles
# apps/auth-idp/index.ts (which only imports ../../api/src + hono + node stdlib)
# with the SAME externals as the api build, so runtime deps resolve from the
# pruned production node_modules; hono is inlined (it is a devDependency removed
# by `npm prune --omit=dev`). The api default CMD is unchanged.
RUN npx --no-install esbuild ../apps/auth-idp/index.ts \
    --bundle --platform=node --target=node20 --format=esm \
    --outfile=../apps/auth-idp/dist/index.js \
    --external:pg --external:drizzle-orm --external:pino --external:pino-pretty \
    --external:officeparser --external:exceljs --external:events --external:stream \
    --external:util --external:url --external:net --external:tls --external:crypto \
    --external:fs --external:path --external:buffer --external:gray-matter \
    --external:isolated-vm --external:docx --external:pptxgenjs --external:zod \
    --external:@aws-sdk/* --external:@smithy/* --sourcemap

# The content role shares the canonical artifact and pruned workspace dependencies.
# Keep artifacts external: its SQL assets resolve relative to the installed package.
RUN npx --no-install esbuild ../apps/artifact-content/src/index.ts \
    --bundle --platform=node --target=node20 --format=esm \
    --outfile=../apps/artifact-content/dist/index.js \
    --external:@sentropic/artifacts --external:pg --external:@aws-sdk/* --external:@smithy/* --sourcemap

FROM base AS production-dependencies
WORKDIR /workspace
ENV NODE_ENV=production
RUN npm prune --omit=dev --workspaces --include-workspace-root
# Exception-aware gate (inherits .security/ from the base stage's COPY . .).
RUN node .security/audit-gate.mjs --omit=dev --workspaces --include-workspace-root

# A fresh runtime omits deleted devDependencies and npm download-cache layers.
# base/node ships no shell, no package manager and no npm, so this stage runs no
# RUN at all: the payload arrives by COPY, and the Alpine CVE pins plus the npm
# removal that used to live here are the base image's own contract now.
FROM ghcr.io/rhanka/base/node:26@sha256:f1c4092f4e76e2aabea0e664a63e2f87be4939e8ac9d68e40d420adda87ccaf0 AS production
WORKDIR /workspace
ENV NODE_ENV=production
COPY --chown=65532 --from=production-dependencies /workspace /workspace
# Retained input (canonical contract): /workspace/ui/package.json ships in the
# production image because it is hashed into API_VERSION; the runtime never
# imports the ui workspace, whose dependencies are no longer installed here.
COPY --chown=65532 ui/package.json ./ui/package.json
COPY --chown=65532 --from=build /workspace/api/dist /workspace/api/dist
# BR-39 deploy (D4-a) — bundle the standalone IdP entrypoint + its login/consent
# screens into the SAME image. The api runtime is untouched (default CMD below);
# the IdP is selected by a k8s `command: ["node","apps/auth-idp/dist/index.js"]`
# override run from /workspace (so IDP_WEB_BUILD_DIR=apps/auth-idp/web/build
# resolves relative to that cwd). Content uses its own Node command in the same image.
COPY --chown=65532 --from=build /workspace/apps/auth-idp/dist /workspace/apps/auth-idp/dist
COPY --chown=65532 --from=build /workspace/apps/artifact-content/dist /workspace/apps/artifact-content/dist
COPY --chown=65532 --from=idp-web-build /workspace/apps/auth-idp/web/build /workspace/apps/auth-idp/web/build
WORKDIR /workspace/api
# base/node declares ENTRYPOINT ["/usr/bin/node"]; clearing it keeps the CMD below a
# single node invocation (otherwise compose's `command: [node, dist/index.js]` and
# this CMD would both be prefixed by the entrypoint and run `node node …`). k8s
# manifests override `command:`, which already replaces the entrypoint.
ENTRYPOINT []
CMD ["node", "dist/index.js"]
