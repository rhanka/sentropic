# Package-local gates for @sentropic/remote (RC1 atomic import).
# Run from the repository root:
#   make -f packages/remote/Makefile build-remote ENV=test-rc-mesh
#   make -f packages/remote/Makefile typecheck-remote ENV=test-rc-mesh
#   make -f packages/remote/Makefile lint-remote ENV=test-rc-mesh
#   make -f packages/remote/Makefile test-remote [SCOPE="tests/x.test.ts"] ENV=test-rc-mesh
# The root Makefile is out of scope for this branch and exposes no generic
# per-package build/typecheck/test target, so the package carries its own gates
# on the same pattern as packages/cluster-mesh/packaging.mk and
# packages/live-speech/verify.mk: pinned Node image, no host npm/Node, the
# package tree copied into container scratch so the worktree stays clean.
REMOTE_NODE_IMAGE ?= node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00
ENV ?= test
SCOPE ?=
REMOTE_PACKAGE_DIR := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
# B6 loopback: the integration test imports the cluster-mesh upgrade bridge
# from the sibling workspace sources, mounted read-only at /cluster-mesh.
CLUSTER_MESH_DIR := $(abspath $(REMOTE_PACKAGE_DIR)/../cluster-mesh)
REMOTE_RUN = docker run --rm -i -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -e SCOPE="$(SCOPE)" \
	--tmpfs /work:mode=1777,exec -w /work \
	--mount "type=bind,source=$(REMOTE_PACKAGE_DIR),target=/pkg,readonly" \
	--mount "type=bind,source=$(CLUSTER_MESH_DIR),target=/cluster-mesh,readonly" $(REMOTE_NODE_IMAGE)
REMOTE_WORKSPACE = set -eu; tar -C /pkg -cf - . | tar -C /work -xf -; cd /work; npm ci --no-audit --no-fund --loglevel=error >/dev/null

.PHONY: check-remote-env
check-remote-env:
	@case "$(ENV)" in test-*|e2e-*) ;; *) echo 'A dedicated test ENV is required (ENV=test-remote-*)' >&2; exit 1;; esac

.PHONY: build-remote typecheck-remote lint-remote
build-remote typecheck-remote lint-remote: check-remote-env
	@$(REMOTE_RUN) sh -ec '$(REMOTE_WORKSPACE); npm run $(firstword $(subst -, ,$@))'

.PHONY: test-remote
test-remote: check-remote-env
	@$(REMOTE_RUN) sh -ec '$(REMOTE_WORKSPACE); \
		mkdir -p .cm/hono .cm/runtime; \
		cp /cluster-mesh/src/hono/upgrade-bridge.ts /cluster-mesh/src/hono/mounts.ts .cm/hono/; \
		cp /cluster-mesh/src/runtime/namespace-registry.ts .cm/runtime/; \
		sed -i "s/\.js'\''/\.ts'\''/g; s/\.js\"/\.ts\"/g" .cm/hono/*.ts .cm/runtime/*.ts; \
		if [ -n "$$SCOPE" ]; then set -f; set -- $$SCOPE; set +f; \
		node --disable-warning=ExperimentalWarning --test -- "$$@"; else npm run test; fi'

# RC2: the package declares @sentropic/cluster-mesh (namespace contract types).
# The standalone lock is authored in the container, like the cluster-mesh and
# Pages locks, and written back to the package; never hand-edited.
REMOTE_LOCK_RUN = docker run --rm -i -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache \
	--mount "type=bind,source=$(REMOTE_PACKAGE_DIR),target=/pkg" -w /pkg $(REMOTE_NODE_IMAGE)

.PHONY: lock-remote
lock-remote: check-remote-env
	@$(REMOTE_LOCK_RUN) sh -ec 'npm install --package-lock-only --no-audit --no-fund --loglevel=error'
