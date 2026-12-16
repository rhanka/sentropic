# Package-local gates for @sentropic/remote.
# Run from the repository root, ENV last:
#   make -f packages/remote/Makefile build-remote ENV=test-remote-r1
#   make -f packages/remote/Makefile typecheck-remote ENV=test-remote-r1
#   make -f packages/remote/Makefile lint-remote ENV=test-remote-r1
#   make -f packages/remote/Makefile test-remote [SCOPE="tests/x.test.ts"] ENV=test-remote-r1
#   make -f packages/remote/Makefile test-remote-workspace [SCOPE=...] ENV=test-remote-r1
#   make -f packages/remote/Makefile test-remote-packed [SCOPE=...] ENV=test-remote-r1
# The root Makefile exposes no generic per-package build/typecheck/test target,
# so the package carries its own gates on the same pattern as
# packages/cluster-mesh/packaging.mk and packages/live-speech/verify.mk: pinned
# Node image, no host npm/Node, the package tree copied into container scratch
# so the worktree stays clean.
#
# Three installation topologies, one suite:
#   standalone  the committed package lock, registry packages only;
#   workspace   the committed root lock, hoisting and root overrides applied;
#   packed      the standalone closure carrying the packed contracts and
#               cluster-mesh candidates of this commit, before publication.
REMOTE_NODE_IMAGE ?= node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00
# The root lock is authored and installed with the Node 24 npm, as every CI lane
# does; the npm 10 of the product image crashes while reading it.
REMOTE_WORKSPACE_NODE_IMAGE ?= node:24-bookworm-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c
ENV ?= test
SCOPE ?=
REMOTE_PACKAGE_DIR := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
REMOTE_REPO_DIR := $(abspath $(REMOTE_PACKAGE_DIR)/../..)
# B6 loopback: the integration test imports the cluster-mesh upgrade bridge
# from the sibling workspace sources, mounted read-only at /cluster-mesh.
CLUSTER_MESH_DIR := $(abspath $(REMOTE_PACKAGE_DIR)/../cluster-mesh)
REMOTE_CONTAINER = docker run --rm -i -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache \
	-e SCOPE="$(patsubst packages/remote/%,%,$(SCOPE))" --tmpfs /work:mode=1777,exec -w /work
REMOTE_RUN = $(REMOTE_CONTAINER) \
	--mount "type=bind,source=$(REMOTE_PACKAGE_DIR),target=/pkg,readonly" \
	--mount "type=bind,source=$(CLUSTER_MESH_DIR),target=/cluster-mesh,readonly" $(REMOTE_NODE_IMAGE)
REMOTE_REPO_RUN = $(REMOTE_CONTAINER) \
	--mount "type=bind,source=$(REMOTE_REPO_DIR),target=/repo,readonly"
REMOTE_STANDALONE = set -eu; tar -C "$$pkg" --exclude=./node_modules -cf - . | tar -C /work -xf -; cd /work; npm ci --no-audit --no-fund --loglevel=error >/dev/null
# The bridge closure as TypeScript, `.js` specifiers rewritten for type stripping.
REMOTE_BRIDGE_SOURCES = mkdir -p .cm/hono .cm/runtime; \
	cp "$$mesh/src/hono/upgrade-bridge.ts" "$$mesh/src/hono/mounts.ts" .cm/hono/; \
	cp "$$mesh/src/runtime/namespace-registry.ts" .cm/runtime/; \
	sed -i "s/\.js'\''/\.ts'\''/g; s/\.js\"/\.ts\"/g" .cm/hono/*.ts .cm/runtime/*.ts
REMOTE_SUITE = if [ -n "$$SCOPE" ]; then set -f; set -- $$SCOPE; set +f; \
	node --disable-warning=ExperimentalWarning --test -- "$$@"; else npm run test; fi

.PHONY: check-remote-env
check-remote-env:
	@case "$(ENV)" in test-*|e2e-*) ;; *) echo 'A dedicated test ENV is required (ENV=test-remote-*)' >&2; exit 1;; esac

.PHONY: build-remote typecheck-remote lint-remote
build-remote typecheck-remote lint-remote: check-remote-env
	@$(REMOTE_RUN) sh -ec 'pkg=/pkg; $(REMOTE_STANDALONE); npm run $(firstword $(subst -, ,$@))'

.PHONY: test-remote
test-remote: check-remote-env
	@$(REMOTE_RUN) sh -ec 'pkg=/pkg; $(REMOTE_STANDALONE); mesh=/cluster-mesh; $(REMOTE_BRIDGE_SOURCES); $(REMOTE_SUITE)'

# Workspace topology: the committed root lock installs this member (hoisted
# dependencies, root overrides, nested exact pins) and the linked events and
# auth-hono siblings resolve to their own builds. No Pages package takes part.
.PHONY: test-remote-workspace
test-remote-workspace: check-remote-env
	@$(REMOTE_REPO_RUN) $(REMOTE_WORKSPACE_NODE_IMAGE) sh -ec 'set -eu; cd /repo; \
		tar --exclude=node_modules --exclude=dist -cf - package.json package-lock.json api/package.json ui/package.json \
			apps/llm-gateway/package.json packages/*/package.json packages/remote packages/contracts packages/events packages/oauth-verify packages/auth-hono \
			| tar -C /work -xf -; \
		cd /work; npm ci --workspace @sentropic/remote --include-workspace-root --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null; \
		for sibling in contracts events oauth-verify auth-hono; do node_modules/.bin/tsc -p packages/$$sibling/tsconfig.json; done; \
		mesh=/repo/packages/cluster-mesh; cd packages/remote; npm run typecheck; $(REMOTE_BRIDGE_SOURCES); $(REMOTE_SUITE)'

# Packed-consumer topology: the exact archives this commit would publish replace
# the registry copies inside the otherwise unchanged standalone closure, and the
# loopback drives the packaged `./hono/upgrade-bridge` export, not the sources.
.PHONY: test-remote-packed
test-remote-packed: check-remote-env
	@$(MAKE) --no-print-directory -C "$(REMOTE_REPO_DIR)" -f Makefile build-contracts build-cluster-mesh ENV=$(ENV)
	@$(REMOTE_REPO_RUN) $(REMOTE_NODE_IMAGE) sh -ec 'mkdir -p /tmp/packed; \
		for sibling in contracts cluster-mesh; do (cd /repo/packages/$$sibling && npm pack --silent --pack-destination /tmp/packed >/dev/null); done; \
		sha256sum /tmp/packed/*.tgz; \
		pkg=/repo/packages/remote; $(REMOTE_STANDALONE); \
		for sibling in contracts cluster-mesh; do target=node_modules/@sentropic/$$sibling; rm -rf "$$target"; mkdir -p "$$target"; \
			tar -xzf /tmp/packed/sentropic-$$sibling-*.tgz -C "$$target" --strip-components=1; \
			cmp "$$target/package.json" /repo/packages/$$sibling/package.json; done; \
		npm run typecheck; mkdir -p .cm/hono; \
		echo "export * from \"@sentropic/cluster-mesh/hono/upgrade-bridge\";" > .cm/hono/upgrade-bridge.ts; $(REMOTE_SUITE)'

# The standalone lock is authored in the container through the single guarded
# authoring command and written back to the package; never hand-edited.
.PHONY: lock-remote
lock-remote: check-remote-env
	@test -z "$${CI:-}" || { echo 'Lock authoring is forbidden in CI'; exit 1; }
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e CI -e npm_config_cache=/tmp/npm-cache \
		-v "$(REMOTE_REPO_DIR):/workspace" -w /workspace $(REMOTE_NODE_IMAGE) \
		node scripts/ci/lock-authoring.mjs --write-locks lock --prefix /workspace/packages/remote --no-workspaces

# RC3 browser gate: the standalone closure builds the terminal UI and the gate
# server, then a real Chromium (Playwright image) drives the four RC3
# ceremonies against a live TLS deployment — browser → shared mesh → broker →
# trunk → an interactive bash on the container host. The image ships the
# browsers (/ms-playwright) but no playwright npm package, so the pinned
# playwright@1.66.0 — matching the image's chromium build — installs from the
# registry next to the closure.
REMOTE_BROWSER_IMAGE ?= mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe
# GNU tar (the Playwright image) restores the archive root's mode and mtime,
# which fails on the root-owned /work tmpfs — so the closure extracts into a
# user-owned subdirectory, not /work itself.
REMOTE_BROWSER_STANDALONE = set -eu; mkdir -p /work/pkg; tar -C "$$pkg" --exclude=./node_modules -cf - . | tar -C /work/pkg -xf -; cd /work/pkg; npm ci --no-audit --no-fund --loglevel=error >/dev/null
.PHONY: test-remote-browser
test-remote-browser: check-remote-env
	@docker run --rm -i -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache \
		--add-host remote.gate.test:127.0.0.1 \
		--tmpfs /work:mode=1777,exec -w /work \
		--mount "type=bind,source=$(REMOTE_PACKAGE_DIR),target=/pkg,readonly" \
		--mount "type=bind,source=$(CLUSTER_MESH_DIR),target=/cluster-mesh,readonly" \
		$(REMOTE_BROWSER_IMAGE) sh -ec 'pkg=/pkg; $(REMOTE_BROWSER_STANDALONE); mesh=/cluster-mesh; \
		npm install --no-save --no-audit --no-fund --loglevel=error playwright@1.66.0 >/dev/null; \
		$(REMOTE_BRIDGE_SOURCES); npm run build; \
		openssl req -x509 -newkey rsa:2048 -nodes -keyout /tmp/gate.key -out /tmp/gate.crt -days 2 \
			-subj "/CN=remote.gate.test" -addext "subjectAltName=DNS:remote.gate.test,IP:127.0.0.1" >/dev/null 2>&1; \
		GATE_TLS_KEY=/tmp/gate.key GATE_TLS_CRT=/tmp/gate.crt node tests/browser-gate/gate-server.ts & server=$$!; \
		trap "kill $$server 2>/dev/null || true" EXIT; \
		node tests/browser-gate/gate-driver.mjs'
