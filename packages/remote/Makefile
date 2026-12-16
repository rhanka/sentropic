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

# RC4 deployment gates: manifest renders, contract suites, the real
# migration-Job database witness and the production-equivalent image.
REPO_ROOT := $(abspath $(dir $(lastword $(MAKEFILE_LIST)))../..)
ENV ?= test-remote-rc4
KUSTOMIZE ?= kubectl kustomize

REMOTE_PG_IMAGE := postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73
REMOTE_PG_PORT ?= 55497
REMOTE_JOB_RUN_DIR := .tmp/remote-job-run
REMOTE_RENDER_DIR := .tmp/remote-manifests
REMOTE_TOOLS_DIR := $(REPO_ROOT)/.tmp/remote-tools
# Test Node runs in a container: the host Node may lack TypeScript stripping
# (Ubuntu builds), and the monorepo convention is containerized test runs.
NODE_IMAGE ?= node:24-bookworm-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c
REMOTE_DB_TESTS := packages/remote/tests/audit-pg.test.ts packages/remote/tests/step-up-pg.test.ts packages/remote/tests/control-state-schema-pg.test.ts packages/remote/tests/migration-job-pg.test.ts
# Exact TAP pass total of the DB leg, pinned so a silently skipped suite
# cannot read green. Update together with any test change.
REMOTE_DB_EXPECTED_PASS := 45

.PHONY: check-env deps render-remote-manifests test-remote-manifests test-remote-image
.PHONY: test-remote-db

check-env:
	@command -v docker >/dev/null || { echo "docker is required" >&2; exit 1; }
	@command -v node >/dev/null || { echo "node is required" >&2; exit 1; }
	@command -v $(KUSTOMIZE) >/dev/null 2>&1 || command -v kubectl >/dev/null || { echo "kustomize (kubectl kustomize) is required" >&2; exit 1; }

# Install the standalone lock into a scratch tools dir (outside the
# workspace globs, so npm keeps the per-package lock authoritative) and
# symlink every package into packages/remote/node_modules.
deps: check-env
	@set -e; \
	stamp=$$(sha256sum "$(REPO_ROOT)/packages/remote/package-lock.json" | cut -d' ' -f1); \
	if [ -f "$(REMOTE_TOOLS_DIR)/.deps-stamp" ] && [ "$$(cat "$(REMOTE_TOOLS_DIR)/.deps-stamp" 2>/dev/null)" = "$$stamp" ] && [ -f "$(REPO_ROOT)/packages/remote/node_modules/yaml/package.json" ]; then \
		echo "remote deps cached (lock stamp match)"; \
	else \
	mkdir -p "$(REMOTE_TOOLS_DIR)" "$(REPO_ROOT)/packages/remote/node_modules"; \
	cp "$(REPO_ROOT)/packages/remote/package.json" "$(REPO_ROOT)/packages/remote/package-lock.json" "$(REMOTE_TOOLS_DIR)/"; \
	cd "$(REMOTE_TOOLS_DIR)" && npm ci --ignore-scripts --no-audit --no-fund && \
	npm install --no-save --ignore-scripts --no-audit --no-fund yaml@2.9.1; \
	for d in "$(REMOTE_TOOLS_DIR)"/node_modules/*; do \
		name=$$(basename "$$d"); \
		case "$$name" in .package-lock.json) continue;; esac; \
		case "$$name" in @*) continue;; esac; \
		ln -sfn "../../../.tmp/remote-tools/node_modules/$$name" "$(REPO_ROOT)/packages/remote/node_modules/$$name"; \
	done; \
	for d in "$(REMOTE_TOOLS_DIR)"/node_modules/@*/*; do \
		[ -d "$$d" ] || continue; \
		scope=$$(basename "$$(dirname "$$d")"); \
		mkdir -p "$(REPO_ROOT)/packages/remote/node_modules/$$scope"; \
		ln -sfn "../../../../.tmp/remote-tools/node_modules/$$scope/$$(basename "$$d")" "$(REPO_ROOT)/packages/remote/node_modules/$$scope/$$(basename "$$d")"; \
	done; \
	printf '%s' "$$stamp" > "$(REMOTE_TOOLS_DIR)/.deps-stamp"; \
	fi

render-remote-manifests: check-env
	@set -e; cd "$(REPO_ROOT)"; mkdir -p "$(REMOTE_RENDER_DIR)"; \
	for tier in preprod prod; do \
		$(KUSTOMIZE) "$(REPO_ROOT)/packages/remote/deploy/k8s/overlays/$$tier" > "$(REMOTE_RENDER_DIR)/$$tier.yaml"; \
	done; echo "rendered preprod/prod to $(REMOTE_RENDER_DIR)"

test-remote-manifests: deps render-remote-manifests
	@set -e; cd "$(REPO_ROOT)"; \
	docker run --rm --user "$$(id -u):$$(id -g)" -e HOME=/tmp \
		-e REMOTE_RENDERED_MANIFESTS=/repo/$(REMOTE_RENDER_DIR) \
		-v "$(REPO_ROOT):/repo" -w /repo "$(NODE_IMAGE)" \
		node --disable-warning=ExperimentalWarning --test \
		packages/remote/tests/image-contract.test.ts \
		packages/remote/tests/overlay-contract.test.ts \
		packages/remote/tests/manifests.test.ts \
		packages/remote/tests/role-names.test.ts

# The migration Job's REAL script runs end to end against a disposable
# database here — never a TypeScript mirror of its probes. The setup runner
# extracts the script from the rendered manifests, materializes the /sql
# files from the rendered generated ConfigMap, writes the script plus
# credential files, and creates the script-phase database with the canonical
# platform roles; the recipe executes the script twice inside the database
# container (real sh under the Job's -e flag, real psql, ConfigMap-sourced
# /sql mount) — first apply plus replay against the already-migrated
# database in the retry posture — then drops the script-phase objects and
# runs the node witness second layer (per-role probes on real connections).
# A failing script fails the target before the node suite runs.
# Replay proof: the second run executes the same script against the same
# script-phase database, in the posture the platform request stages for
# a retried Job (objects already migrated, same roles). Both runs must
# exit 0 before the script-phase objects are dropped below. Sourcing
# under `sh -ec` executes the extracted text with the Job's `-e` flag
# (the Job runs `sh -ec` with the script as its command string).
test-remote-db: deps check-env
	@set -e; cd "$(REPO_ROOT)"; c="sentropic-remote-$(ENV)-pg"; \
	docker rm -f "$$c" >/dev/null 2>&1 || true; \
	mkdir -p "$(REMOTE_JOB_RUN_DIR)/renders" "$(REMOTE_JOB_RUN_DIR)/sql"; \
	cid=$$(docker run -d --name "$$c" --hostname remote-pg \
		-p 127.0.0.1:$(REMOTE_PG_PORT):5432 \
		-e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=postgres \
		--mount "type=bind,source=$(REPO_ROOT)/$(REMOTE_JOB_RUN_DIR)/sql,target=/sql,readonly" \
		--mount "type=bind,source=$(REPO_ROOT)/$(REMOTE_JOB_RUN_DIR),target=/jobrun,readonly" \
		$(REMOTE_PG_IMAGE)); [ -n "$$cid" ] || { echo "remote-pg did not start" >&2; exit 1; }; \
	trap 'docker rm -f "$$c" >/dev/null 2>&1' EXIT; \
	ready=; for i in $$(seq 1 60); do \
		[ "$$(docker exec -e PGPASSWORD=postgres "$$c" psql -h 127.0.0.1 -U postgres -d postgres -v ON_ERROR_STOP=1 -tA -c 'SELECT 1;' 2>/dev/null)" = "1" ] && ready=1 && break; \
		sleep 2; \
	done; \
	[ -n "$$ready" ] || { echo "remote-pg not ready" >&2; exit 1; }; \
	$(KUSTOMIZE) "$(REPO_ROOT)/packages/remote/deploy/k8s/overlays/preprod" > "$(REMOTE_JOB_RUN_DIR)/renders/preprod.yaml"; \
	$(KUSTOMIZE) "$(REPO_ROOT)/packages/remote/deploy/k8s/overlays/prod" > "$(REMOTE_JOB_RUN_DIR)/renders/prod.yaml"; \
	docker run --rm --network "container:$$c" --user "$$(id -u):$$(id -g)" -e HOME=/tmp \
		--env DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres \
		--env REMOTE_JOB_RUN_DIR=/repo/$(REMOTE_JOB_RUN_DIR) \
		-v "$(REPO_ROOT):/repo" -w /repo "$(NODE_IMAGE)" \
		node --disable-warning=ExperimentalWarning packages/remote/tests/fixtures/migration-job-runner.ts; \
	docker exec --env MIGRATION_URL_FILE=/jobrun/REMOTE_DB_MIGRATION_URL --env AUDIT_WRITER_URL_FILE=/jobrun/REMOTE_AUDIT_APPEND_URL --env APP_URL_FILE=/jobrun/REMOTE_DB_URL \
		"$$c" sh -ec '. /jobrun/job.sh'; \
	docker exec --env MIGRATION_URL_FILE=/jobrun/REMOTE_DB_MIGRATION_URL --env AUDIT_WRITER_URL_FILE=/jobrun/REMOTE_AUDIT_APPEND_URL --env APP_URL_FILE=/jobrun/REMOTE_DB_URL \
		"$$c" sh -ec '. /jobrun/job.sh'; \
	docker exec -e PGPASSWORD=postgres "$$c" psql -h 127.0.0.1 -U postgres -d postgres -v ON_ERROR_STOP=1 -q \
		-c 'drop database if exists remote_migration_job_run with (force)' \
		-c 'drop role if exists remote_migration' -c 'drop role if exists remote_app' \
		-c 'drop role if exists remote_audit_writer' -c 'drop role if exists remote_owner' \
		-c 'drop role if exists audit_owner' >/dev/null; \
	present=""; for f in $(REMOTE_DB_TESTS); do [ -f "$$f" ] && present="$$present $$f"; done; \
	[ -n "$$present" ] || { echo "test-remote-db selection is empty" >&2; exit 1; }; \
	status=0; out=$$(docker run --rm --network "container:$$c" --user "$$(id -u):$$(id -g)" -e HOME=/tmp \
		--env REMOTE_DB_SERVER_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres \
		--env DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres \
		-v "$(REPO_ROOT):/repo" -w /repo "$(NODE_IMAGE)" \
		node --disable-warning=ExperimentalWarning --test --test-reporter=tap --test-concurrency=1 --test-timeout=300000 -- $$present 2>&1) || status=$$?; \
	printf '%s\n' "$$out"; \
	[ $$status -eq 0 ] && printf '%s\n' "$$out" | grep -q "^# pass $(REMOTE_DB_EXPECTED_PASS)$$" && \
	printf '%s\n' "$$out" | grep -q '^# skipped 0$$' && printf '%s\n' "$$out" | grep -q '^# fail 0$$'

# Pipeline + workflow contract suites (vendored linter, fixture-driven).
.PHONY: test-remote-pipeline
test-remote-pipeline: deps check-env
	@set -e; cd "$(REPO_ROOT)"; \
	docker run --rm --user "$$(id -u):$$(id -g)" -e HOME=/tmp \
		-v "$(REPO_ROOT):/repo" -w /repo "$(NODE_IMAGE)" \
		node --disable-warning=ExperimentalWarning --test \
		packages/remote/tests/pipeline.test.ts \
		packages/remote/tests/workflow-contract.test.ts

# Production-equivalent image: builds the standalone Remote image from the
# repo-root context (the Dockerfile COPY paths are repo-relative).
test-remote-image: check-env
	@set -e; cd "$(REPO_ROOT)"; \
	docker build -f packages/remote/Dockerfile -t sentropic-remote:rc4-candidate .; \
	docker image inspect sentropic-remote:rc4-candidate --format '{{.Id}} {{.Config.User}} {{json .Config.Cmd}}'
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
