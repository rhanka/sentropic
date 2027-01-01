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
# Compile the workspace Auth Hono candidate in standalone scratch as well.
# Three installation topologies, one suite:
#   standalone  the committed package lock, registry packages only;
#   workspace   the committed root lock, hoisting and root overrides applied;
#   packed      the package lock re-resolved with the packed contracts and
#               cluster-mesh candidates of this commit, before publication.
REMOTE_NODE_IMAGE ?= node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00
# The root lock is authored and installed with the Node 24 npm, as every CI lane
# does; the npm 10 of the product image crashes while reading it.
REMOTE_WORKSPACE_NODE_IMAGE ?= node:24-bookworm-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c
ENV ?= test
SCOPE ?=
REMOTE_PACKAGE_DIR := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
REMOTE_REPO_DIR := $(abspath $(REMOTE_PACKAGE_DIR)/../..)
# The published cluster-mesh 0.30.18 has no upgrade bridge export yet. The two
# registry topologies and the deployment gates resolve `#cluster-mesh/upgrade-bridge`
# (package.json, "imports") to the sibling sources mounted at /cluster-mesh, under
# the `cluster-mesh-sources` condition. The packed topology and the image never set
# that condition: they run the export of the packed candidate.
CLUSTER_MESH_DIR := $(abspath $(REMOTE_PACKAGE_DIR)/../cluster-mesh)
CHAT_SERVER_DIR := $(abspath $(REMOTE_PACKAGE_DIR)/../chat-server)
# A failed assertion can print a whole page and take the memory of the host: the container ends first.
# /work is in memory too, and counts. A target that needs more names its own limit, measured.
REMOTE_MEMORY = 3g
REMOTE_CONTAINER_USER = -u "$$(id -u):$$(id -g)"
REMOTE_CONTAINER = docker run --rm --init -i --memory=$(REMOTE_MEMORY) --memory-swap=$(REMOTE_MEMORY) \
	$(REMOTE_CONTAINER_USER) -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache \
	-e SCOPE="$(patsubst packages/remote/%,%,$(SCOPE))" --tmpfs /work:mode=1777,exec -w /work
REMOTE_HEADER_MOUNT = --mount "type=bind,source=$(REMOTE_REPO_DIR)/packages/site-header,target=/work/site-header,readonly" \
	--mount "type=bind,source=$(CLUSTER_MESH_DIR)/ui,target=/work/cluster-mesh/ui,readonly" \
	--mount "type=bind,source=$(REMOTE_REPO_DIR)/packages/llm-mesh/src/speech,target=/work/llm-mesh/src/speech,readonly"
REMOTE_RUN = $(REMOTE_CONTAINER) $(REMOTE_HEADER_MOUNT) $(REMOTE_PAGE_MOUNT) \
	--mount "type=bind,source=$(REMOTE_PACKAGE_DIR),target=/pkg,readonly" \
	--mount "type=bind,source=$(CHAT_SERVER_DIR),target=/chat-server,readonly" \
	--mount "type=bind,source=$(REMOTE_PACKAGE_DIR)/../auth-hono,target=/auth-hono,readonly" \
	--mount "type=bind,source=$(CLUSTER_MESH_DIR),target=/cluster-mesh,readonly" $(REMOTE_NODE_IMAGE)
REMOTE_REPO_RUN = $(REMOTE_CONTAINER) \
	--mount "type=bind,source=$(REMOTE_REPO_DIR),target=/repo,readonly"
# GNU tar restores the mode of the archive root, which fails on the root-owned
# /work tmpfs: the closure extracts into a directory the container user owns.
REMOTE_PAGE_INPUTS = --mount "type=bind,source=$(REMOTE_REPO_DIR)/packages/chat-ui/package.json,target=/chat-ui.json,readonly" \
	--mount "type=bind,source=$(REMOTE_REPO_DIR)/scripts/ci,target=/ci,readonly"
REMOTE_PAGE_MOUNT = $(REMOTE_PAGE_INPUTS) --mount "type=bind,source=$(REMOTE_CANDIDATES_DIR)/page,target=/candidates/page,readonly"
REMOTE_PAGE_VERIFY = node /ci/remote-chat-ui.mjs /chat-ui.json package.json /candidates/page
REMOTE_PAGE = $(REMOTE_PAGE_VERIFY) node_modules/@sentropic/chat-ui
REMOTE_STANDALONE = $(REMOTE_SERVER_TOOLS); $(REMOTE_PAGE)
REMOTE_SERVER_TOOLS = set -eu; mkdir /work/pkg; tar -C "$$pkg" --exclude=./node_modules -cf - . | tar -C /work/pkg -xf -; cd /work/pkg; \
	npm ci --no-audit --no-fund --loglevel=error >/dev/null; mesh=/cluster-mesh; $(REMOTE_BRIDGE_SOURCES); \
	mkdir .auth; cp -R /auth-hono/dist /auth-hono/package.json /auth-hono/assets .auth/; rm -rf node_modules/@sentropic/auth-hono; ln -s ../../.auth node_modules/@sentropic/auth-hono
# The bridge uses type stripping. Emit the pinned trunk entry point and declarations
# in scratch space. The mesh package gates typecheck it and packed Remote consumes
# the same commit through the real public export without this source condition.
REMOTE_BRIDGE_SOURCES = mkdir -p .cm/hono .cm/runtime; \
	chat=/chat-server; if [ ! -d "$$chat" ]; then chat=/repo/packages/chat-server; fi; \
	test "$$(node -p "require(\"./package.json\").config.chatServerCandidate")" = "$$(node -p "require(\"$$chat/package.json\").version")"; \
	cp "$$chat/src/index.ts" .cm/chat-server.ts; \
	cp "$$mesh/src/hono/upgrade-bridge.ts" "$$mesh/src/hono/mounts.ts" .cm/hono/; \
	cp "$$mesh/src/runtime/namespace-registry.ts" .cm/runtime/; \
	sed -i "s/\.js'\''/\.ts'\''/g; s/\.js\"/\.ts\"/g" .cm/hono/*.ts .cm/runtime/*.ts; \
	test "$$(node -p "require(\"./package.json\").config.clusterMeshCandidate")" = "$$(node -p "require(\"$$mesh/package.json\").version")"; \
	node "$$(node -p "require.resolve(\"typescript/bin/tsc\")")" --target ES2022 --module ESNext --declaration --noCheck \
		--allowJs --rootDir "$$mesh/src" --outDir .cm "$$mesh/src/trunk/index.ts" \
		"$$mesh/src/workstation/local/h2a/runtime/remote-agent/index.ts"; \
	export NODE_OPTIONS=--conditions=cluster-mesh-sources
REMOTE_SUITE = node build.mjs --test-shell; if [ -n "$$SCOPE" ]; then set -f; set -- $$SCOPE; set +f; \
	node --disable-warning=ExperimentalWarning --test --test-concurrency=2 -- "$$@"; else npm run test; fi

.PHONY: remote-auth-candidate
remote-auth-candidate: check-remote-env remote-page-candidate
	@$(MAKE) --no-print-directory -C "$(REMOTE_REPO_DIR)" -f Makefile build-auth-hono ENV=$(ENV)

build-remote typecheck-remote lint-remote test-remote test-remote-manifests test-remote-db test-remote-copy test-remote-pipeline \
	test-remote-image test-remote-login test-remote-browser test-remote-interop render-remote-preprod: remote-auth-candidate

.PHONY: check-remote-env
check-remote-env:
	@case "$(ENV)" in test-*|e2e-*) ;; *) echo 'A dedicated test ENV is required (ENV=test-remote-*)' >&2; exit 1;; esac

.PHONY: build-remote typecheck-remote lint-remote
build-remote typecheck-remote lint-remote: check-remote-env
	@$(REMOTE_RUN) sh -ec 'pkg=/pkg; $(REMOTE_STANDALONE); npm run $(firstword $(subst -, ,$@))'

# Install Git in test containers only, then run the suite as the caller.
REMOTE_GIT_TEST_USER = -u 0:0 -e REMOTE_TEST_UID="$$(id -u)" -e REMOTE_TEST_GID="$$(id -g)"
REMOTE_GIT_TEST_ID = printf "%s\n" a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1 > /etc/machine-id
REMOTE_GIT_TEST_ALPINE = apk add --no-cache git su-exec >/dev/null; $(REMOTE_GIT_TEST_ID); \
	exec su-exec "$$REMOTE_TEST_UID:$$REMOTE_TEST_GID" sh -ec "$$1"
REMOTE_GIT_TEST_DEBIAN = apt-get update -qq; apt-get install -y -qq --no-install-recommends git util-linux >/dev/null; $(REMOTE_GIT_TEST_ID); \
	exec setpriv --reuid "$$REMOTE_TEST_UID" --regid "$$REMOTE_TEST_GID" --clear-groups sh -ec "$$1"

.PHONY: test-remote
test-remote: private REMOTE_CONTAINER_USER = $(REMOTE_GIT_TEST_USER)
test-remote: check-remote-env
	@$(REMOTE_RUN) sh -ec '$(REMOTE_GIT_TEST_ALPINE)' sh 'pkg=/pkg; $(REMOTE_STANDALONE); $(REMOTE_SUITE)'

# Workspace topology: the committed root lock installs this member (hoisted
# dependencies, root overrides, nested exact pins) and the linked events and
# auth-hono siblings resolve to their own builds. No Pages package takes part.
.PHONY: test-remote-workspace
test-remote-workspace: private REMOTE_CONTAINER_USER = $(REMOTE_GIT_TEST_USER)
test-remote-workspace: check-remote-env remote-page-candidate
	@$(REMOTE_REPO_RUN) $(REMOTE_PAGE_MOUNT) $(REMOTE_WORKSPACE_NODE_IMAGE) sh -ec '$(REMOTE_GIT_TEST_DEBIAN)' sh 'set -eu; cd /repo; \
		tar --exclude=node_modules --exclude=dist -cf - package.json package-lock.json api/package.json ui/package.json \
			apps/llm-gateway/package.json packages/*/package.json packages/remote packages/site-header packages/cluster-mesh/ui packages/llm-mesh/src/speech packages/contracts packages/events packages/oauth-verify packages/auth-hono \
			| tar -C /work -xf -; \
		cd /work; npm ci --workspace @sentropic/remote --include-workspace-root --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null; \
		for sibling in contracts events oauth-verify auth-hono; do node_modules/.bin/tsc -p packages/$$sibling/tsconfig.json; done; \
		mesh=/repo/packages/cluster-mesh; cd packages/remote; $(REMOTE_BRIDGE_SOURCES); $(REMOTE_PAGE); npm run typecheck; $(REMOTE_SUITE)'

# The archives this commit would publish, shared by the packed topology and the
# production image: both must run the same candidates. Include the LLM peers
# whose current versions are workspace links in the root lock.
REMOTE_CANDIDATES_DIR := $(REMOTE_REPO_DIR)/tmp/remote-candidates
.PHONY: pack-remote-candidates remote-page-candidate
remote-page-candidate: check-remote-env
	@mkdir -p "$(REMOTE_CANDIDATES_DIR)/page"
	@rm -f "$(REMOTE_CANDIDATES_DIR)"/page/sentropic-chat-ui-*.tgz
	@$(MAKE) --no-print-directory -C "$(REMOTE_REPO_DIR)" -f Makefile pack-chat-ui PACK_DESTINATION="$(REMOTE_CANDIDATES_DIR)/page" ENV=$(ENV)

pack-remote-candidates: check-remote-env remote-page-candidate
	@$(MAKE) --no-print-directory -C "$(REMOTE_REPO_DIR)" -f Makefile build-contracts build-cluster-mesh build-auth-hono build-llm-gateway ENV=$(ENV)
	@mkdir -p "$(REMOTE_CANDIDATES_DIR)"
	@$(REMOTE_REPO_RUN) $(REMOTE_PAGE_INPUTS) --mount "type=bind,source=$(REMOTE_CANDIDATES_DIR),target=/candidates" $(REMOTE_NODE_IMAGE) sh -ec 'rm -f /candidates/*.tgz; \
		for sibling in contracts cluster-mesh auth-hono llm-mesh llm-gateway; do (cd /repo/packages/$$sibling && npm pack --silent --pack-destination /candidates >/dev/null); done; \
		cp -R /repo/packages/chat-server /work/chat-server; ln -s /repo/node_modules /work/node_modules; \
		(cd /work/chat-server && /work/node_modules/.bin/tsc -p tsconfig.json && npm pack --silent --pack-destination /candidates >/dev/null); \
		cd /repo/packages/remote; $(REMOTE_PAGE_VERIFY); sha256sum /candidates/*.tgz /candidates/page/*.tgz'

# Packed-consumer topology: npm resolves the exact archives this commit would
# publish, together, into an isolated copy of Remote; every other package comes
# from the committed locks (scripts/ci/locked-consumer.mjs). The verifier proves
# that resolution before the build. The suite then reads the committed manifests
# (exact registry pins) over the resolved tree, and the mesh host runs on the
# packaged `./hono/upgrade-bridge` export, whose types are checked first.
# Match the image for tarballs already pinned by the standalone lock. Rewriting
# those URLs to the solver's registry loses Remote-only versions (Elements dependencies).
.PHONY: test-remote-packed
test-remote-packed: private REMOTE_CONTAINER_USER = $(REMOTE_GIT_TEST_USER)
test-remote-packed: pack-remote-candidates
	@$(REMOTE_REPO_RUN) $(REMOTE_HEADER_MOUNT) $(REMOTE_PAGE_INPUTS) -e npm_config_replace_registry_host=never --mount "type=bind,source=$(REMOTE_CANDIDATES_DIR),target=/candidates,readonly" $(REMOTE_NODE_IMAGE) sh -ec '$(REMOTE_GIT_TEST_ALPINE)' sh ' \
		pkg=/repo/packages/remote; mkdir /work/pkg; tar -C "$$pkg" --exclude=./node_modules -cf - . | tar -C /work/pkg -xf -; cd /work/pkg; \
		node /repo/scripts/ci/locked-consumer.mjs --loglevel=error /candidates/*.tgz; \
		node scripts/verify-packed-consumer.mjs /work/pkg /candidates/*.tgz; \
		$(REMOTE_PAGE); npm run build; node_modules/.bin/tsc -p tsconfig.packed.json; \
		cp "$$pkg/package.json" "$$pkg/package-lock.json" .; $(REMOTE_SUITE)'

# The standalone lock, and the lock of the h2a client of the interoperability gate,
# are authored in the container through the single guarded authoring command and
# written back to the package; never hand-edited.
.PHONY: lock-remote
lock-remote: check-remote-env
	@test -z "$${CI:-}" || { echo 'Lock authoring is forbidden in CI'; exit 1; }
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e CI -e npm_config_cache=/tmp/npm-cache \
		-v "$(REMOTE_REPO_DIR):/workspace" -w /workspace $(REMOTE_NODE_IMAGE) \
		sh -ec 'for locked in packages/remote packages/remote/tests/interop-gate/h2a-client; do \
			node scripts/ci/lock-authoring.mjs --write-locks lock --prefix "/workspace/$$locked" --no-workspaces; done'

# RC4 deployment gates: manifest renders, contract suites, the real
# migration-Job database witness and the production-equivalent image. Every Node
# command runs in a pinned container on the locked closure: no host npm or Node.
KUSTOMIZE ?= kubectl kustomize

REMOTE_PG_IMAGE := postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73
REMOTE_JOB_RUN_DIR := $(REMOTE_REPO_DIR)/tmp/remote-job-run-$(ENV)
REMOTE_RENDER_DIR := $(REMOTE_REPO_DIR)/tmp/remote-manifests
REMOTE_MANIFEST_TESTS := tests/activation-render.test.ts tests/copy-manifests.test.ts tests/credential-projection.test.ts tests/image-contract.test.ts tests/overlay-contract.test.ts tests/manifests.test.ts tests/role-names.test.ts
# Exact pass total, as for the database legs. Update with any test change.
REMOTE_MANIFEST_EXPECTED_PASS := 123
REMOTE_PIPELINE_TESTS := tests/pipeline.test.ts tests/workflow-contract.test.ts
# Both functions in one pod (deploy/k8s/joint).
REMOTE_MANIFEST_TESTS += tests/joint-manifests.test.ts
# Suites that read the repository outside this package. Their name does not match
# the package test glob, so the three installation topologies never select them.
REMOTE_REPOSITORY_TESTS := tests/repository/ci-workflow.repo-test.ts
# The migration file includes real crash and lease waits. Keep it apart
# from the heartbeat fault campaign, and keep copy on its old/new pair.
REMOTE_DB_migration := tests/audit-pg.test.ts tests/step-up-pg.test.ts tests/control-state-schema-pg.test.ts tests/migration-job-pg.test.ts tests/session-revocation-pg.test.ts
REMOTE_DB_heartbeat := tests/migration-job-heartbeat-pg.test.ts tests/migration-job-linkquery-pg.test.ts
REMOTE_DB_TESTS := $(REMOTE_DB_migration) $(REMOTE_DB_heartbeat)
# Node applies the timeout to the whole file. The six server crash cases
# include a real 60 s database lock on top of the real lease waits.
# Exact TAP pass total of the DB leg, pinned so a silently skipped suite
# cannot read green. Update together with any test change.
REMOTE_DB_EXPECTED_PASS := 151
ifeq ($(REMOTE_DB_SHARD),migration)
REMOTE_DB_TESTS := $(REMOTE_DB_migration)
REMOTE_DB_EXPECTED_PASS := 104
else ifeq ($(REMOTE_DB_SHARD),heartbeat)
REMOTE_DB_TESTS := $(REMOTE_DB_heartbeat)
REMOTE_DB_EXPECTED_PASS := 47
else ifneq ($(REMOTE_DB_SHARD),)
$(error Unknown REMOTE_DB_SHARD, expected migration or heartbeat)
endif
# Published workstation runners use the DB gate's locked dependencies. Verify
# the release archives before unpacking either one into container scratch.
REMOTE_WORKSTATIONS = for version in 0.48.3 0.48.5 0.51.0; do \
	case "$$version" in \
	  0.48.3) hash=2d2586798125760199d63e9ceb78a31d911536838b6398b1124071437aceac1025c0a33357da149e5bc264f94a840d0aadb1a23020ff1ca745aba587fbdd2ed2;; \
	  0.48.5) hash=55ad0d0554543da15fcfb7475255ef955793a35f8e24fe7bb3be3a61f666e7c92547c8a343ce19cf87b89a17b2472bb05455b2e5d52de877a0ccd9b4703a64f8;; \
	  0.51.0) hash=d2b0633835abd86e3af7bf4f148be9dd3db181c5f028000007d1c7129478d721ab75d016861479d67824d3ce4eda09d79c35c3eb6a33295c0594bb1209e6de78;; \
	esac; file=$$(npm pack --ignore-scripts --silent "@sentropic/cluster-mesh@$$version"); \
	echo "$$hash  $$file" | sha512sum -c - >/dev/null; \
	mkdir ".desk-$$version"; tar -xzf "$$file" -C ".desk-$$version"; done
REMOTE_GATE_RUN = $(REMOTE_CONTAINER) $(REMOTE_HEADER_MOUNT) $(REMOTE_PAGE_MOUNT) --mount "type=bind,source=$(REMOTE_PACKAGE_DIR),target=/pkg,readonly" \
	--mount "type=bind,source=$(CHAT_SERVER_DIR),target=/chat-server,readonly" \
	--mount "type=bind,source=$(REMOTE_PACKAGE_DIR)/../auth-hono,target=/auth-hono,readonly" \
	--mount "type=bind,source=$(CLUSTER_MESH_DIR),target=/cluster-mesh,readonly"
REMOTE_NODE_TEST = node --disable-warning=ExperimentalWarning --test

.PHONY: check-env render-remote-manifests test-remote-manifests
.PHONY: test-remote-db

check-env: check-remote-env
	@command -v docker >/dev/null || { echo "docker is required" >&2; exit 1; }
	@command -v $(firstword $(KUSTOMIZE)) >/dev/null || { echo "$(KUSTOMIZE) is required" >&2; exit 1; }

render-remote-manifests: check-env
	@set -e; mkdir -p "$(REMOTE_RENDER_DIR)"; \
	for tier in preprod prod joint-preprod joint-prod; do \
		$(KUSTOMIZE) "$(REMOTE_PACKAGE_DIR)/deploy/k8s/overlays/$$tier" > "$(REMOTE_RENDER_DIR)/$$tier.yaml"; \
		for activation in 1 2; do KUSTOMIZE="$(KUSTOMIZE)" sh "$(REMOTE_PACKAGE_DIR)/scripts/render-activation.sh" "$$tier" \
			"$(REMOTE_PACKAGE_DIR)/tests/fixtures/manifests/activation-$$activation.env" "$(REMOTE_RENDER_DIR)/activation-$$activation/$$tier.yaml"; done; \
	done; \
	for copy in preprod/forward preprod/return prod/test prod/forward prod/return; do mkdir -p "$(REMOTE_RENDER_DIR)/copy/$${copy%/*}"; \
		$(KUSTOMIZE) "$(REMOTE_PACKAGE_DIR)/deploy/k8s/copy/overlays/$$copy" > "$(REMOTE_RENDER_DIR)/copy/$$copy.yaml"; \
	done; echo "rendered preprod/prod to $(REMOTE_RENDER_DIR)"

# One deployment of a tier, with the values its receipt issues (deploy/README.md):
#   make -f packages/remote/Makefile render-remote-activation TIER=preprod ACTIVATION=<values file> ENV=test-...
TIER ?=
ACTIVATION ?=
.PHONY: render-remote-activation
render-remote-activation: check-env
	@KUSTOMIZE="$(KUSTOMIZE)" sh "$(REMOTE_PACKAGE_DIR)/scripts/render-activation.sh" "$(TIER)" "$(ACTIVATION)" "$(REMOTE_REPO_DIR)/tmp/remote-activation/$(TIER).yaml"

test-remote-manifests: render-remote-manifests
	@status=0; out=$$($(REMOTE_GATE_RUN) -e REMOTE_RENDERED_MANIFESTS=/render \
		--mount "type=bind,source=$(REMOTE_RENDER_DIR),target=/render,readonly" $(REMOTE_NODE_IMAGE) \
		sh -ec 'pkg=/pkg; $(REMOTE_STANDALONE); $(REMOTE_NODE_TEST) --test-reporter=tap --test-concurrency=2 $(REMOTE_MANIFEST_TESTS)' 2>&1) || status=$$?; printf '%s\n' "$$out"; \
	[ $$status -eq 0 ] && printf '%s\n' "$$out" | grep -q "^# pass $(REMOTE_MANIFEST_EXPECTED_PASS)$$" && printf '%s\n' "$$out" | grep -q "^# skipped 0$$" && printf '%s\n' "$$out" | grep -q "^# fail 0$$"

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
# The throwaway data directory stays in memory: on a host with a saturated disk,
# closing sessions can outlast the 5 s PostgreSQL waits before it gives up the
# removal of a witness database.
REMOTE_JOB_EXEC = docker exec --env MIGRATION_URL_FILE=/jobrun/REMOTE_DB_MIGRATION_URL --env AUDIT_WRITER_URL_FILE=/jobrun/REMOTE_AUDIT_DB_URL --env APP_URL_FILE=/jobrun/REMOTE_DB_URL
REMOTE_DB_SUPERUSER_URL := postgres://postgres:postgres@127.0.0.1:5432/postgres
test-remote-db: check-env $(if $(filter heartbeat,$(REMOTE_DB_SHARD)),,test-remote-copy)
	@set -e; c="sentropic-remote-$(ENV)-pg"; \
	docker rm -f "$$c" >/dev/null 2>&1 || true; \
	mkdir -p "$(REMOTE_JOB_RUN_DIR)/renders" "$(REMOTE_JOB_RUN_DIR)/sql"; \
	cid=$$(docker run --init -d --name "$$c" --hostname remote-pg --tmpfs /var/lib/postgresql/data \
		-e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=postgres \
		--mount "type=bind,source=$(REMOTE_JOB_RUN_DIR)/sql,target=/sql,readonly" \
		--mount "type=bind,source=$(REMOTE_JOB_RUN_DIR),target=/jobrun,readonly" \
		$(REMOTE_PG_IMAGE)); [ -n "$$cid" ] || { echo "remote-pg did not start" >&2; exit 1; }; \
	trap 'docker rm -f "$$c" >/dev/null 2>&1' EXIT; \
	ready=; for i in $$(seq 1 60); do \
		[ "$$(docker exec -e PGPASSWORD=postgres "$$c" psql -h 127.0.0.1 -U postgres -d postgres -v ON_ERROR_STOP=1 -tA -c 'SELECT 1;' 2>/dev/null)" = "1" ] && ready=1 && break; \
		sleep 2; \
	done; \
	[ -n "$$ready" ] || { echo "remote-pg not ready" >&2; exit 1; }; \
	$(KUSTOMIZE) "$(REMOTE_PACKAGE_DIR)/deploy/k8s/overlays/preprod" > "$(REMOTE_JOB_RUN_DIR)/renders/preprod.yaml"; \
	$(KUSTOMIZE) "$(REMOTE_PACKAGE_DIR)/deploy/k8s/overlays/prod" > "$(REMOTE_JOB_RUN_DIR)/renders/prod.yaml"; \
	$(REMOTE_GATE_RUN) --network "container:$$c" -e DATABASE_URL=$(REMOTE_DB_SUPERUSER_URL) -e REMOTE_JOB_RUN_DIR=/jobrun \
		--mount "type=bind,source=$(REMOTE_JOB_RUN_DIR),target=/jobrun" $(REMOTE_NODE_IMAGE) \
		sh -ec 'pkg=/pkg; $(REMOTE_STANDALONE); node --disable-warning=ExperimentalWarning tests/fixtures/migration-job-runner.ts'; \
	$(REMOTE_JOB_EXEC) "$$c" sh -ec '. /jobrun/job.sh'; \
	$(REMOTE_JOB_EXEC) "$$c" sh -ec '. /jobrun/job.sh'; \
	docker exec -e PGPASSWORD=postgres "$$c" psql -h 127.0.0.1 -U postgres -d postgres -v ON_ERROR_STOP=1 -q \
		-c 'drop database if exists remote_migration_job_run with (force)' \
		-c 'drop role if exists remote_migration' -c 'drop role if exists remote_app' \
		-c 'drop role if exists remote_audit_writer' -c 'drop role if exists remote_owner' \
		-c 'drop role if exists audit_owner' >/dev/null; \
	status=0; out=$$($(REMOTE_GATE_RUN) --network "container:$$c" \
		-e REMOTE_DB_SERVER_URL=$(REMOTE_DB_SUPERUSER_URL) -e DATABASE_URL=$(REMOTE_DB_SUPERUSER_URL) $(REMOTE_NODE_IMAGE) \
		sh -ec 'pkg=/pkg; $(REMOTE_STANDALONE); $(REMOTE_WORKSTATIONS); $(REMOTE_NODE_TEST) --test-reporter=tap --test-concurrency=1 --test-timeout=480000 -- $(REMOTE_DB_TESTS)' 2>&1) || status=$$?; \
	printf '%s\n' "$$out"; \
	[ $$status -eq 0 ] && printf '%s\n' "$$out" | grep -q "^# pass $(REMOTE_DB_EXPECTED_PASS)$$" && \
	printf '%s\n' "$$out" | grep -q '^# skipped 0$$' && printf '%s\n' "$$out" | grep -q '^# fail 0$$'

# The copy Job of the Pages schemas (deploy/k8s/copy): its REAL script between two
# PostgreSQL servers. The runner is the container of the Job (image, memory limit,
# read-only root, non-root user) and executes the shell files that the suite writes
# in the call directory, one directory per run. The Pages structure comes from the
# installer files of this repository, copied next to Remote's closure, which
# provides their packages. The servers are reached by fixed addresses, because the
# name server of a loaded Docker host times out. The files share the servers, so they
# run one after the other; the time limit is for each file, the pass total for all.
REMOTE_COPY_TESTS := tests/pages-data-copy-pg.test.ts tests/pages-data-copy-refusals-pg.test.ts tests/pages-data-copy-live-pg.test.ts
REMOTE_COPY_EXPECTED_PASS := 41
REMOTE_COPY_SUPERUSER_PASSWORD := postgres-superuser-password
REMOTE_COPY_RUNNER = cd /calls; while :; do for call in *.req; do [ -e "$$call" ] || continue; name="$${call%.req}"; mv "$$call" "$$name.sh"; \
	(code=0; sh "$$name.sh" > "$$name.out" 2>&1 || code=$$?; echo "$$code" > "$$name.tmp"; mv "$$name.tmp" "$$name.code") & done; sleep 0.02; done
.PHONY: test-remote-copy
test-remote-copy: check-env
	@set -e; c="sentropic-remote-$(ENV)-copy"; \
	stop() { docker rm -f "$$c-old" "$$c-new" "$$c-run" >/dev/null 2>&1 || true; docker network rm "$$c" >/dev/null 2>&1 || true; }; \
	stop; trap stop EXIT; mkdir -p "$(REMOTE_REPO_DIR)/tmp"; calls=$$(mktemp -d "$(REMOTE_REPO_DIR)/tmp/remote-copy.XXXXXXXX"); \
	docker network create "$$c" >/dev/null; \
	for server in old:app new:postgres; do \
		docker run --init -d --name "$$c-$${server%:*}" --network "$$c" --tmpfs /var/lib/postgresql/data \
			-e POSTGRES_USER="$${server#*:}" -e POSTGRES_PASSWORD=$(REMOTE_COPY_SUPERUSER_PASSWORD) -e POSTGRES_DB=postgres $(REMOTE_PG_IMAGE) >/dev/null; \
	done; \
	address='{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}'; \
	old=$$(docker inspect -f "$$address" "$$c-old"); new=$$(docker inspect -f "$$address" "$$c-new"); \
	docker run --init -d --name "$$c-run" --network "$$c" --add-host "old-postgres:$$old" --add-host "new-postgres:$$new" -u "$$(id -u):$$(id -g)" --read-only --cap-drop ALL --security-opt no-new-privileges \
		--memory 512m --tmpfs /work:mode=1777,exec --mount "type=bind,source=$(REMOTE_PACKAGE_DIR)/deploy/k8s/copy,target=/copy,readonly" \
		--mount "type=bind,source=$(REMOTE_PACKAGE_DIR)/deploy/k8s/db/base,target=/db,readonly" \
		--mount "type=bind,source=$$calls,target=/calls" --entrypoint sh $(REMOTE_PG_IMAGE) -c '$(REMOTE_COPY_RUNNER)' >/dev/null; \
	for server in old:app new:postgres; do ready=; for i in $$(seq 1 60); do \
		docker exec -e PGPASSWORD=$(REMOTE_COPY_SUPERUSER_PASSWORD) "$$c-run" psql -h "$${server%:*}-postgres" -U "$${server#*:}" -d postgres -tAc 'select 1' >/dev/null 2>&1 \
			&& ready=1 && break; sleep 1; \
	done; [ -n "$$ready" ] || { echo "$${server%:*}-postgres not ready" >&2; exit 1; }; done; \
	status=0; out=$$($(REMOTE_GATE_RUN) --network "$$c" --add-host "old-postgres:$$old" --add-host "new-postgres:$$new" --mount "type=bind,source=$(REMOTE_REPO_DIR)/packages,target=/packages,readonly" \
		--mount "type=bind,source=$$calls,target=/calls" -e PAGES_COPY_CALLS=/calls -e PAGES_COPY_SOURCES=/work/pkg/.pages $(REMOTE_NODE_IMAGE) \
		sh -ec 'pkg=/pkg; $(REMOTE_STANDALONE); mkdir -p .pages node_modules/@sentropic/artifacts; \
			tar -C /packages/pages -cf - server/v1/migrations server/v1/delete-confirmation.ts server/comments/migrate.ts server/comments/driver.ts | tar -C .pages -xf -; \
			cp -R /packages/artifacts/package.json /packages/artifacts/migrations /packages/artifacts/sql node_modules/@sentropic/artifacts/; \
			$(REMOTE_NODE_TEST) --test-reporter=tap --test-concurrency=1 --test-timeout=60000 -- $(REMOTE_COPY_TESTS)' 2>&1) || status=$$?; \
	printf '%s\n' "$$out"; \
	[ $$status -eq 0 ] && printf '%s\n' "$$out" | grep -q "^# pass $(REMOTE_COPY_EXPECTED_PASS)$$" && \
	printf '%s\n' "$$out" | grep -q '^# skipped 0$$' && printf '%s\n' "$$out" | grep -q '^# fail 0$$'

# Pipeline + workflow contract suites (vendored linter, fixture-driven), then
# the repository-dependent suites on the mounted checkout.
.PHONY: test-remote-pipeline
test-remote-pipeline: check-env
	@$(REMOTE_GATE_RUN) --mount "type=bind,source=$(REMOTE_REPO_DIR),target=/repo,readonly" \
		-e REMOTE_REPOSITORY_ROOT=/repo $(REMOTE_NODE_IMAGE) \
		sh -ec 'pkg=/pkg; $(REMOTE_STANDALONE); $(REMOTE_NODE_TEST) --test-concurrency=2 $(REMOTE_PIPELINE_TESTS) $(REMOTE_REPOSITORY_TESTS)'

# The production image, from the repository root context and the packed candidates.
REMOTE_IMAGE ?= sentropic-remote:$(ENV)
.PHONY: build-remote-image
build-remote-image: pack-remote-candidates
	@docker buildx build --load --provenance=false -f "$(REMOTE_PACKAGE_DIR)/Dockerfile" \
		--build-context "candidates=$(REMOTE_CANDIDATES_DIR)" -t "$(REMOTE_IMAGE)" "$(REMOTE_REPO_DIR)"
	@docker image inspect "$(REMOTE_IMAGE)" --format '{{.Id}} {{.Config.User}} {{json .Config.Cmd}}'

# The gates below run REMOTE_IMAGE as built or pulled, never a rebuild: the same
# candidate goes through `build-remote-image` once, then through each gate.
REMOTE_STACK_RUN_DIR := $(REMOTE_REPO_DIR)/tmp/remote-candidate-run
REMOTE_CANDIDATE_GATE = REMOTE_STACK=sentropic-remote-$(ENV) REMOTE_STACK_RUN_DIR="$(REMOTE_STACK_RUN_DIR)-$(ENV)" \
	REMOTE_IMAGE="$(REMOTE_IMAGE)" REMOTE_PG_IMAGE="$(REMOTE_PG_IMAGE)" REMOTE_PACKAGE_DIR="$(REMOTE_PACKAGE_DIR)" \
	CHAT_SERVER_DIR="$(CHAT_SERVER_DIR)" CLUSTER_MESH_DIR="$(CLUSTER_MESH_DIR)" KUSTOMIZE="$(KUSTOMIZE)" REMOTE_STANDALONE='$(REMOTE_SERVER_TOOLS)'

# Node 26 candidate smoke: the rendered pod contract (security context, limits,
# environment, projected credential files) on a database the real Job migrated.
.PHONY: test-remote-image
test-remote-image: check-env
	@$(REMOTE_CANDIDATE_GATE) REMOTE_TOOLS_IMAGE="$(REMOTE_NODE_IMAGE)" sh "$(REMOTE_PACKAGE_DIR)/scripts/candidate-gate.sh" image

# RC3 browser gate: a real Chromium takes control of a real shell through the same
# candidate pod, behind the edge rules of the platform request and with the
# identity provider on its own origin. The challenge and the proof expire for
# real, so it takes about six minutes. The image ships the browsers but no
# playwright package: the lock pins the release that matches its Chromium.
REMOTE_BROWSER_IMAGE ?= mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe
# Exercise the issuer screen and the candidate's static assets without a database.
.PHONY: test-remote-login
test-remote-login: check-remote-env
	@mkdir -p "$(REMOTE_REPO_DIR)/tmp/remote-login-shots"
	@$(subst run --rm,run --init --rm,$(REMOTE_GATE_RUN)) \
		--mount "type=bind,source=$(REMOTE_REPO_DIR)/tmp/remote-login-shots,target=/shots" $(REMOTE_BROWSER_IMAGE) \
		sh -ec 'pkg=/pkg; $(REMOTE_STANDALONE); node build.mjs; nice -n 19 node --disable-warning=ExperimentalWarning --test --test-concurrency=1 tests/browser-gate/login.browser.ts'

# Run with the production page in Git history. Only its assets enter the new server.
.PHONY: test-remote-old-page
test-remote-old-page: check-remote-env remote-auth-candidate
	@set -eu; old=d5e4dedd48ae99787ba2cf6df5fde238329cba2a; \
	git cat-file -e "$$old:packages/remote/src/ui/shell/app.ts"; \
	cid=$$(docker run --pull=never -d --rm --tmpfs /var/lib/postgresql/data -e POSTGRES_PASSWORD=postgres $(REMOTE_PG_IMAGE)); \
	trap 'docker rm -f "$$cid" >/dev/null' EXIT; \
	git archive "$$old:packages/remote" build.mjs package.json src | \
	$(REMOTE_GATE_RUN) --pull=never --network "container:$$cid" -e DATABASE_URL=$(REMOTE_DB_SUPERUSER_URL) $(REMOTE_BROWSER_IMAGE) \
		sh -ec 'mkdir old; tar -C old -xf -; pkg=/pkg; $(REMOTE_STANDALONE); \
		ln -s /work/pkg/node_modules /work/old/node_modules; node /work/old/build.mjs; \
		mkdir -p dist; cp -R /work/old/dist/ui dist/; \
		nice -n 19 $(REMOTE_NODE_TEST) --test-concurrency=1 tests/browser-gate/old-page.browser.ts'

.PHONY: test-remote-browser
# The sign-in window cut from the page that opened it is only seen by the first target:
# the browser gate runs both.
test-remote-browser: check-env test-remote-login
	@$(REMOTE_CANDIDATE_GATE) REMOTE_TOOLS_IMAGE="$(REMOTE_BROWSER_IMAGE)" sh "$(REMOTE_PACKAGE_DIR)/scripts/candidate-gate.sh" browser

# Interoperability gate: the published h2a workstation client, pinned with its
# integrity in tests/interop-gate/h2a-client/package-lock.json, holds the trunk of
# the same candidate pod. Require all 21 cases for release with INTEROP_STRICT=1.
# The browser image only lends openssl.
INTEROP_STRICT ?= 1
.PHONY: test-remote-interop
test-remote-interop: check-env
	@$(REMOTE_CANDIDATE_GATE) REMOTE_TOOLS_IMAGE="$(REMOTE_NODE_IMAGE)" REMOTE_CERTIFICATE_IMAGE="$(REMOTE_BROWSER_IMAGE)" \
		INTEROP_STRICT="$(INTEROP_STRICT)" sh "$(REMOTE_PACKAGE_DIR)/scripts/candidate-gate.sh" interop

# A fresh directory for each issue. No Secret values or cluster access.
# TIER=joint-preprod releases Pages in the same pod (deploy/k8s/joint/README.md).
.PHONY: render-remote-preprod
render-remote-preprod: check-env
	@set -eu; umask 077; \
	: "$${REMOTE_OWNER_USER_ID:?IdP subject required}" "$${REMOTE_PINNED_NODE_ID:?workstation required}" "$${REMOTE_DIGEST:?registry digest required}"; \
	mkdir -p "$(REMOTE_REPO_DIR)/tmp"; \
	dir=$$(mktemp -d "$(REMOTE_REPO_DIR)/tmp/remote-preprod.XXXXXXXX"); \
	trap 'rm -f "$$dir/render.yaml"' EXIT; \
	printf '%s\n' "REMOTE_OWNER_USER_ID=$$REMOTE_OWNER_USER_ID" "REMOTE_AUTH_ALLOWED_USER_IDS=$$REMOTE_OWNER_USER_ID" \
		"REMOTE_PINNED_NODE_ID=$$REMOTE_PINNED_NODE_ID" 'REMOTE_UTC_ERROR_BOUND_MS=100' \
		$${REMOTE_V1_EXPIRES_AT:+"REMOTE_V1_EXPIRES_AT=$$REMOTE_V1_EXPIRES_AT"} > "$$dir/activation.env"; \
	KUSTOMIZE="$(KUSTOMIZE)" sh "$(REMOTE_PACKAGE_DIR)/scripts/render-activation.sh" "$(or $(TIER),preprod)" "$$dir/activation.env" "$$dir/render.yaml"; \
	$(REMOTE_GATE_RUN) -e REMOTE_DIGEST --mount "type=bind,source=$$dir,target=/release" $(REMOTE_NODE_IMAGE) \
		sh -ec 'pkg=/pkg; $(REMOTE_STANDALONE); node --disable-warning=ExperimentalWarning scripts/preprod-release.ts'; \
	echo "Preprod bundle: $$dir (migration.yaml before rollout.yaml)"

.PHONY: export-remote-profile
export-remote-profile:
	@$(REMOTE_CONTAINER) --network none --mount "type=bind,source=$(REMOTE_PACKAGE_DIR),target=/pkg,readonly" \
		$(REMOTE_NODE_IMAGE) node --disable-warning=ExperimentalWarning /pkg/scripts/export-client-profile.mjs
