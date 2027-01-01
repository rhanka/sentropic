SHELL := /bin/bash

-include .env
# Public image namespace is independent of legacy local/Actions configuration.
export REGISTRY := $(if $(filter local ghcr.io/rhanka,$(REGISTRY)),$(REGISTRY),ghcr.io/rhanka)

ENV ?= dev
export COMPOSE_PROJECT_NAME ?= $(ENV)
# BRCHU-EX1: run bind-mount writer services as the host user so container
# outputs are host-owned (no sudo cleanup). Compose interpolates these.
export UID ?= $(shell id -u)
export GID ?= $(shell id -g)
# BRCBO-EX1: single host-user flag set for every workspace-writing `docker run`
# (follow-up of BRCHU-EX1 for raw docker runs and backup writers).
DOCKER_RUN_USER = -u $(UID):$(GID) -e HOME=/tmp
DOCKER_COMPOSE  ?= docker compose
# BR06-EX1: opt in with DISK_HYGIENE_THRESHOLD=90 (empty disables the guard).
export DISK_HYGIENE_THRESHOLD ?=
DISK_HYGIENE_GUARD = bash scripts/check-disk-space.sh
# BR861-EX1: preserve the package recipes while qualifying inside Compose.
ARTIFACTS_RUN = docker run --rm
ARTIFACTS_RUN_IMAGE = $(LLM_MESH_NODE_IMAGE)
ARTIFACTS_COMPOSE = $(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml
ARTIFACTS_NETWORK = --network "$$net"
ARTIFACTS_PLATFORM_BUILD = build-mcp-platform
MANIFEST_PACK_RUN = $(MANIFEST_GUARD_RUN)
MANIFEST_PACK_IMAGE = $(MANIFEST_GUARD_IMAGE)
CM_RUN = docker run --rm --init $(CM_DOCKER_NETWORK)
CM_RUN_IMAGE = $(LLM_MESH_NODE_IMAGE)
LOCKED_INSTALL_MOUNTS = -v "$(CURDIR)/scripts/ci:/workspace/scripts/ci:ro" -v "$(CURDIR)/package-lock.json:/workspace/package-lock.json:ro"
ifneq ($(filter $(ENV),test-861-int test-861-gaps test-e2-int test-mem-batch1 test-mem-e10 test-mem-e10-fin test-mem-e11 test-mem-e11b test-mem-release test-memory-mcp test-artifacts-021 test-artifacts-022 test-llm-judge),)
ARTIFACTS_COMPOSE = $(DOCKER_COMPOSE) -f docker-compose.immo-861.yml
ARTIFACTS_RUN = $(ARTIFACTS_COMPOSE) run --rm --no-deps
ARTIFACTS_RUN_IMAGE = qualification
ARTIFACTS_NETWORK =
ARTIFACTS_PLATFORM_BUILD = immo-861-build-mcp-platform
MANIFEST_PACK_RUN = $(ARTIFACTS_RUN)
MANIFEST_PACK_IMAGE = qualification
CM_RUN = $(ARTIFACTS_COMPOSE) run --rm --no-deps
CM_RUN_IMAGE = qualification
endif
COMPOSE_RUN_UI  := $(DOCKER_COMPOSE) run --rm ui
COMPOSE_RUN_API := $(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm api
CI_PROVIDER_MODE ?= fixture
export CI_PROVIDER_MODE
export CI_PROVIDER_REQUIRE_CALLS ?= 0
export CI_PROVIDER_FIXTURE = $(if $(filter fixture,$(CI_PROVIDER_MODE)),1,0)
export CI_PROVIDER_OPENAI_KEY = $(if $(filter live,$(CI_PROVIDER_MODE)),$(OPENAI_API_KEY),ci-provider-fixture-no-live-credential)
export CI_PROVIDER_MISTRAL_KEY = $(if $(filter live,$(CI_PROVIDER_MODE)),$(MISTRAL_API_KEY),ci-provider-fixture-no-live-credential)
export CI_PROVIDER_TAVILY_KEY = $(if $(filter live,$(CI_PROVIDER_MODE)),$(TAVILY_API_KEY),ci-provider-fixture-no-live-credential)
export CI_PROVIDER_GEMINI_KEY = $(if $(filter live,$(CI_PROVIDER_MODE)),$(GEMINI_API_KEY),)
export CI_PROVIDER_ANTHROPIC_KEY = $(if $(filter live,$(CI_PROVIDER_MODE)),$(ANTHROPIC_API_KEY),)
export CI_PROVIDER_COHERE_KEY = $(if $(filter live,$(CI_PROVIDER_MODE)),$(COHERE_API_KEY),)
export CI_PROVIDER_MUSE_KEY = $(if $(filter live,$(CI_PROVIDER_MODE)),$(MUSE_API_KEY),)
CI_PROVIDER_OVERLAY = -f docker-compose.ci-provider.yml
E2E_COMPOSE = $(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.test.yml $(CI_PROVIDER_OVERLAY)
CI_COMPOSE = $(E2E_COMPOSE) -f docker-compose.ci.yml
API_TEST_CI ?= 0
API_TEST_SUT ?= 0
API_TEST_RUN = $(if $(filter 1,$(API_TEST_CI)),$(CI_COMPOSE) run --rm --no-deps,$(DOCKER_COMPOSE) exec -T)
API_TEST_URL = $(if $(filter 1,$(API_TEST_SUT)),http://api-sut:8787,http://api:8787)

export API_PORT ?= 8787
export UI_PORT ?= 5173
export MAILDEV_UI_PORT ?= 1080
export PLAYWRIGHT_DEV_UI_PORT ?= 5174
export VITE_API_BASE_URL ?= http://localhost:$(API_PORT)/api/v1
export VITE_EXTENSION_PROFILE ?= uat
export VITE_EXTENSION_API_BASE_URL ?= http://localhost:$(API_PORT)/api/v1
export VITE_EXTENSION_APP_BASE_URL ?= http://localhost:$(UI_PORT)
export VITE_EXTENSION_WS_BASE_URL ?=
export VITE_EXTENSION_PROFILE_BUILD ?= prod
export VITE_EXTENSION_API_BASE_URL_BUILD ?= https://sentropic.sent-tech.ca/api/v1
export VITE_EXTENSION_APP_BASE_URL_BUILD ?= https://sentropic.sent-tech.ca
export VITE_EXTENSION_WS_BASE_URL_BUILD ?=
export API_BASE_URL ?= http://localhost:$(API_PORT)
export UI_BASE_URL ?= http://localhost:$(UI_PORT)
export MAILDEV_API_URL ?= http://localhost:$(MAILDEV_UI_PORT)
export PLAYWRIGHT_UI_BASE_URL ?=
export PLAYWRIGHT_API_BASE_URL ?=
export PLAYWRIGHT_MAILDEV_API_URL ?=
export WEBAUTHN_ORIGIN ?= http://localhost:$(UI_PORT)
export WEBAUTHN_RP_ID ?= localhost
export CORS_ALLOWED_ORIGINS ?= http://localhost:$(UI_PORT),http://127.0.0.1:$(UI_PORT),http://ui:5173,https://sentropic.sent-tech.ca,https://auth.sent-tech.ca,https://design-system.sent-tech.ca

export API_VERSION    ?= $(shell echo "package.json package-lock.json packages/artifacts packages/auth-client packages/auth-hono packages/auth-ui packages/chat-core packages/chat-server packages/chat-ui packages/cluster-mesh packages/comments packages/connector-host packages/contracts packages/events packages/flow packages/llm-gateway packages/llm-mesh packages/mcp-auth packages/mcp-connector-google packages/mcp-platform packages/oauth-verify packages/skills packages/ubo-contracts packages/pages packages/remote packages/site-header api apps/auth-idp apps/artifact-content apps/instance apps/llm-gateway apps/sandbox-node e2e/package.json e2e/package-lock.json e2e/tests/fixtures ui/package.json scripts/ci/locked-tools.mjs scripts/ci/tool-locks.json scripts/ci/chat-ui-dist.sh scripts/ci/remote-chat-ui.mjs scripts/ci/publishable-manifests.mjs .security/audit-gate.mjs .security/audit-allowlist.json .dockerignore" | tr ' ' '\n' | xargs -I '{}' find {} -type f ! -path '*/node_modules/*' ! -path '*/dist/*' ! -path '*/build/*' ! -path 'packages/chat-ui/.svelte-kit/*' ! -path 'packages/chat-ui/*.tgz' ! -name 'data.db' | LC_ALL=C sort | xargs cat | sha1sum - | sed 's/\(......\).*/\1/')
export UI_VERSION     ?= $(shell bash scripts/ci/ui-image-version.sh "$(IMAGE_PLATFORM)" "$(VITE_EXTENSION_PROFILE_BUILD)" "$(VITE_EXTENSION_API_BASE_URL_BUILD)" "$(VITE_EXTENSION_APP_BASE_URL_BUILD)" "$(VITE_EXTENSION_WS_BASE_URL_BUILD)" "$(LLM_MESH_NODE_IMAGE)")
export E2E_VERSION    ?= $(shell echo "e2e/tests e2e/helpers e2e/global.setup.ts e2e/package.json e2e/package-lock.json e2e/npm-toolchain e2e/Dockerfile e2e/playwright.config.ts" | tr ' ' '\n' | xargs -I '{}' find {} -type f | LC_ALL=C sort | xargs cat | sha1sum - | sed 's/\(......\).*/\1/')
# BR92-EX1: GNU Make 4.4 expands every exported variable for each $(shell) call and each
# recipe line, so these three content hashes ran ~100 times per make invocation (~17 s on a
# hosted runner). They stay unexported while parsing; the end of this Makefile computes each
# once, with every input defined, and exports the frozen value (same tag as before).
unexport API_VERSION UI_VERSION E2E_VERSION
export API_IMAGE_NAME ?= sentropic-api
API_IMAGE_RECEIPT ?= .tmp/ci-prod-image/api-image-id
export API_IMAGE_REF ?= $(shell cat $(API_IMAGE_RECEIPT) 2>/dev/null)
export API_TOOL_IMAGE_NAME ?= sentropic-api-tools
# Include source inputs: the toolbox contains test sources and built workspaces.
# Hash paths as well as bytes, so additions, deletions and renames invalidate it.
ifndef API_TOOL_VERSION
API_TOOL_VERSION := tool-$(shell git ls-files --cached --others --exclude-standard --deduplicate -z -- api packages apps ui scripts tools .security package.json package-lock.json .dockerignore e2e/package.json e2e/package-lock.json e2e/tests/fixtures | LC_ALL=C sort -z | while IFS= read -r -d '' file; do if [ -f "$$file" ]; then printf '%s\0' "$$file"; fi; done | xargs -0 -r sha256sum | sha256sum | cut -d' ' -f1)
endif
export API_TOOL_VERSION
# CI10-S4: dependency-only toolbox identity over exactly the build-context files the ci-tool-deps
# stages copy (lock, workspace manifests, tool locks, audit gate, .dockerignore, Dockerfile).
# Release-only workspace fields are normalized: scripts/ci/api-tool-deps-key.mjs.
ifndef API_TOOL_DEPS_VERSION
API_TOOL_DEPS_VERSION := $(shell node scripts/ci/api-tool-deps-key.mjs)
endif
export API_TOOL_DEPS_VERSION
API_TOOL_IMAGE = $(if $(REGISTRY),$(REGISTRY)/)$(API_TOOL_IMAGE_NAME):$(API_TOOL_VERSION)
API_TOOL_DEPS_IMAGE = $(if $(REGISTRY),$(REGISTRY)/)sentropic-api-tool-deps:$(API_TOOL_DEPS_VERSION)
export UI_IMAGE_NAME  ?= sentropic-ui
export E2E_IMAGE_NAME ?= sentropic-e2e
export LLM_MESH_NODE_IMAGE ?= ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd
export FLOW_NODE_IMAGE ?= ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd
# Skills uses isolated-vm@7.0.2 prebuilds (abi137/abi147 glibc+musl, zero Python).
export SKILLS_NODE_IMAGE ?= ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd

.DEFAULT_GOAL := help

# CISEAT-EX5: credential-free contract checks; live execution requires promoted control.
include scripts/ci/seat-custody/Makefile

.PHONY: help
help:
	@echo "Available targets:"
	@grep -E '^[a-zA-Z0-9_.-]+:.*?##' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[32m%-25s\033[0m %s\n", $$1, $$2}'

.PHONY: ps
ps: ## Show docker compose services status (dev stack)
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml ps

.PHONY: ps-all
ps-all: ## Show docker compose services status (dev + test overrides)
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.test.yml ps

.PHONY: docker-stats
docker-stats: ## Show docker stats (ALL=1 for all running containers)
	@set -euo pipefail; \
	if [ "$(ALL)" = "1" ]; then \
		docker stats --no-stream; \
	else \
		ids="$$(docker ps --filter "label=com.docker.compose.project=$(ENV)" --format '{{.ID}}')"; \
		if [ -z "$$ids" ]; then \
			echo "No running containers for compose project '$(ENV)'."; \
		else \
			docker stats --no-stream $$ids; \
		fi; \
	fi

version:
	@echo "API_VERSION: $(API_VERSION)"
	@echo "UI_VERSION: $(UI_VERSION)"

.PHONY: cloc
cloc: ## Count lines of code (whole repo)
	@cloc --vcs=git --not-match-f='(package.*\.json|.*_snapshot\.json)$$'

CONDUCTOR_LANES ?=
CONDUCTOR_LANES_FILE ?=
CONDUCTOR_AUTO_GLOB ?= tmp/feat-* tmp/fix-*

.PHONY: conductor-agent-report agent-conductor-report conductor-agent-status agent-conductor-status agent-conductore-status
conductor-agent-report: ## Conductor report with done/treated % (UAT-excluded), SLOC and heartbeat/stall (configurable lanes)
	@set -euo pipefail; \
	now="$$(date +%s)"; \
	ts="$$(date '+%Y-%m-%d %H:%M:%S %z')"; \
	total_done=0; total_treated=0; total_all=0; \
	lanes=(); \
	if [ -n "$(CONDUCTOR_LANES)" ]; then \
		IFS=';' read -r -a lanes <<< "$(CONDUCTOR_LANES)"; \
	elif [ -n "$(CONDUCTOR_LANES_FILE)" ] && [ -f "$(CONDUCTOR_LANES_FILE)" ]; then \
		while IFS= read -r raw_line; do \
			line="$${raw_line%%#*}"; \
			line="$$(echo "$$line" | xargs)"; \
			if [ -z "$$line" ]; then \
				continue; \
			fi; \
			lanes+=("$$line"); \
		done < "$(CONDUCTOR_LANES_FILE)"; \
	else \
		auto_i=1; \
		for dir in $(CONDUCTOR_AUTO_GLOB); do \
			if [ ! -d "$$dir" ] || [ ! -f "$$dir/BRANCH.md" ]; then \
				continue; \
			fi; \
			lanes+=("$$(printf 'AUTO%02d|-|%s' "$$auto_i" "$$dir")"); \
			auto_i="$$((auto_i + 1))"; \
		done; \
	fi; \
	if [ "$${#lanes[@]}" -eq 0 ]; then \
		echo "No conductor lanes configured."; \
		echo "Use CONDUCTOR_LANES='BR04|B|tmp/feat-workspace-template-catalog;BR05|C|tmp/feat-vscode-plugin-v1;BR06|D|tmp/feat-chrome-upstream-v1'"; \
		echo "or CONDUCTOR_LANES_FILE=<path> (one 'lane|agent|dir' entry per line)."; \
		exit 1; \
	fi; \
	echo "Conductor report ($$ts)"; \
	echo "lane | agent | branch | done | treated | dirty | head | sloc | heartbeat"; \
	echo "-----|-------|--------|------|---------|-------|------|------|----------"; \
	for lane_row in "$${lanes[@]}"; do \
		IFS='|' read -r lane agent dir <<< "$$lane_row"; \
		file="$$dir/BRANCH.md"; \
		branch="$$(git -C "$$dir" branch --show-current 2>/dev/null || echo '?')"; \
		head="$$(git -C "$$dir" rev-parse --short HEAD 2>/dev/null || echo '?')"; \
		dirty="$$(git -C "$$dir" status --porcelain 2>/dev/null | wc -l | tr -d ' ')"; \
		if [ -f "$$file" ]; then \
			counts="$$(awk '\
				BEGIN { IGNORECASE=1; in_uat=0; done=0; defer=0; total=0 } \
				function is_checkbox(s) { return s ~ /^[[:space:]]*-[[:space:]]*\[( |x|!)\]/ } \
				function is_lot_header(s) { return s ~ /^[[:space:]]*-[[:space:]]*\[( |x|!)\][[:space:]]*\*\*Lot/ } \
				{ \
					line=$$0; \
					if (is_lot_header(line)) { \
						if (line ~ /UAT/) in_uat=1; else in_uat=0; \
					} \
					if (!is_checkbox(line)) next; \
					if (in_uat) next; \
					if (line ~ /UAT/) next; \
					total++; \
					if (line ~ /\[x\]/) done++; \
					else if (line ~ /\[!\]/) defer++; \
				} \
				END { printf "%d|%d|%d", done, defer, total } \
			' "$$file")"; \
			IFS='|' read -r done_count defer_count total_count <<< "$$counts"; \
			mtime="$$(stat -c %Y "$$file" 2>/dev/null || echo 0)"; \
		else \
			done_count=0; defer_count=0; total_count=0; mtime=0; \
		fi; \
		treated_count="$$((done_count + defer_count))"; \
		done_pct="$$(awk -v a="$$done_count" -v b="$$total_count" 'BEGIN{if(b==0){printf "0.0"} else {printf "%.1f",(100*a)/b}}')"; \
		treated_pct="$$(awk -v a="$$treated_count" -v b="$$total_count" 'BEGIN{if(b==0){printf "0.0"} else {printf "%.1f",(100*a)/b}}')"; \
		age="$$((now - mtime))"; \
		if [ "$$age" -gt 60 ]; then hb="STALL($${age}s)"; else hb="ACTIVE($${age}s)"; fi; \
		sloc="$$($(MAKE) --no-print-directory -s -C "$$dir" cloc 2>/dev/null | awk '/^SUM:/{print $$5}' | tail -n1)"; \
		if [ -z "$$sloc" ]; then sloc="n/a"; fi; \
		echo "$$lane | $$agent | $$branch | $$done_count/$$total_count ($$done_pct%) | $$treated_count/$$total_count ($$treated_pct%) | $$dirty | $$head | $$sloc | $$hb"; \
		total_done="$$((total_done + done_count))"; \
		total_treated="$$((total_treated + treated_count))"; \
		total_all="$$((total_all + total_count))"; \
	done; \
	total_done_pct="$$(awk -v a="$$total_done" -v b="$$total_all" 'BEGIN{if(b==0){printf "0.0"} else {printf "%.1f",(100*a)/b}}')"; \
	total_treated_pct="$$(awk -v a="$$total_treated" -v b="$$total_all" 'BEGIN{if(b==0){printf "0.0"} else {printf "%.1f",(100*a)/b}}')"; \
	echo "TOTAL | - | - | $$total_done/$$total_all ($$total_done_pct%) | $$total_treated/$$total_all ($$total_treated_pct%) | - | - | - | -"

agent-conductor-report: conductor-agent-report ## Backward-compatible alias
conductor-agent-status: conductor-agent-report ## Alias used in some workflows
agent-conductor-status: conductor-agent-report ## Alias used in some workflows
agent-conductore-status: conductor-agent-report ## Typo-compatible alias

.PHONY: test-cloc
test-cloc: ## Count lines of code (tests only: api/tests ui/tests e2e/tests)
	@cloc --vcs=git --not-match-f='(package.*\.json|.*_snapshot\.json)$$' api/tests ui/tests e2e/tests

.PHONY: cloc-test
cloc-test: ## (deprecated) Alias for test-cloc
	@$(MAKE) --no-print-directory test-cloc

.PHONY: test-count
test-count: ## Count tests (files + test cases): UI, API, E2E, and package modules
	@TEST_REGEX='(^|[^[:alnum:]_])(test|it)(\.(skip|only|each|concurrent|fails|todo|fixme))*[[:space:]]*[(]'; \
	ui_files=$$(find ui/tests -type f \( -name "*.test.ts" -o -name "*.spec.ts" \) -print | wc -l | tr -d ' '); \
	ui_tests=$$(find ui/tests -type f \( -name "*.test.ts" -o -name "*.spec.ts" \) -print0 | xargs -0r grep -REho "$$TEST_REGEX" | wc -l | tr -d ' '); \
	api_unit_files=$$(find api/tests -type f \( -name "*.test.ts" -o -name "*.spec.ts" \) ! -path "api/tests/ai/*" -print | wc -l | tr -d ' '); \
	api_unit_tests=$$(find api/tests -type f \( -name "*.test.ts" -o -name "*.spec.ts" \) ! -path "api/tests/ai/*" -print0 | xargs -0r grep -REho "$$TEST_REGEX" | wc -l | tr -d ' '); \
	api_ai_files=$$(find api/tests/ai -type f \( -name "*.test.ts" -o -name "*.spec.ts" \) -print 2>/dev/null | wc -l | tr -d ' '); \
	api_ai_tests=$$(find api/tests/ai -type f \( -name "*.test.ts" -o -name "*.spec.ts" \) -print0 2>/dev/null | xargs -0r grep -REho "$$TEST_REGEX" | wc -l | tr -d ' '); \
	e2e_files=$$(find e2e/tests -type f -name "*.spec.ts" ! -path "e2e/tests/fixtures/*" ! -path "e2e/tests/helpers/*" ! -path "e2e/tests/dev/_scratch*" -print | wc -l | tr -d ' '); \
	e2e_tests=$$(find e2e/tests -type f -name "*.spec.ts" ! -path "e2e/tests/fixtures/*" ! -path "e2e/tests/helpers/*" ! -path "e2e/tests/dev/_scratch*" -print0 | xargs -0r grep -REho "$$TEST_REGEX" | wc -l | tr -d ' '); \
	package_files=$$(find packages -path "*/tests/*" -type f \( -name "*.test.ts" -o -name "*.spec.ts" \) -print 2>/dev/null | wc -l | tr -d ' '); \
	package_tests=$$(find packages -path "*/tests/*" -type f \( -name "*.test.ts" -o -name "*.spec.ts" \) -print0 2>/dev/null | xargs -0r grep -REho "$$TEST_REGEX" | wc -l | tr -d ' '); \
	total_files=$$((ui_files + api_unit_files + api_ai_files + e2e_files + package_files)); \
	total_tests=$$((ui_tests + api_unit_tests + api_ai_tests + e2e_tests + package_tests)); \
	echo "📊 Comptage des tests (approx.)"; \
	echo ""; \
	printf "%-28s %10s %10s\n" "Scope" "Fichiers" "Tests"; \
	printf "%-28s %10s %10s\n" "----------------------------" "----------" "----------"; \
	printf "%-28s %10s %10s\n" "UI (unitaires)" "$$ui_files" "$$ui_tests"; \
	printf "%-28s %10s %10s\n" "API (unitaires, sans ai)" "$$api_unit_files" "$$api_unit_tests"; \
	printf "%-28s %10s %10s\n" "API (integration = ai)" "$$api_ai_files" "$$api_ai_tests"; \
	printf "%-28s %10s %10s\n" "E2E (Playwright)" "$$e2e_files" "$$e2e_tests"; \
	printf "%-28s %10s %10s\n" "Packages (modules)" "$$package_files" "$$package_tests"; \
	printf "%-28s %10s %10s\n" "TOTAL" "$$total_files" "$$total_tests"; \
	echo ""; \
	echo "Note: comptage basé sur occurrences de test()/it() (+ .only/.skip/.each/.concurrent/.fails/.todo/.fixme)."

.PHONY: git-stats
git-stats: ## Show git stats (commits, merged PR via merge commits)
	@set -euo pipefail; \
	if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then \
	  echo "❌ Not a git repository"; exit 1; \
	fi; \
	branch="$$(git rev-parse --abbrev-ref HEAD)"; \
	commits="$$(git rev-list --count HEAD)"; \
	merged_pr_merge_commits="$$(git log --merges --grep='Merge pull request #' --pretty=format:%s | wc -l | tr -d ' ')"; \
	merged_pr_union="$$( ( \
	  git log --merges --grep='Merge pull request #' --pretty=format:%s | sed -nE 's/.*#([0-9]+).*/\1/p'; \
	  git log --pretty=format:%s | sed -nE 's/.*\(#([0-9]+)\)\s*$$/\1/p' \
	) | sort -n | uniq | wc -l | tr -d ' ')"; \
	last="$$(git log -1 --pretty=format:'%h %ad %s' --date=short)"; \
	echo "📌 Branche: $$branch"; \
	echo "🧱 Commits (HEAD): $$commits"; \
	echo "🔀 PR mergées (merge commits 'Merge pull request #...'): $$merged_pr_merge_commits"; \
	echo "🧮 PR mergées (approx, PR # uniques détectées): $$merged_pr_union"; \
	echo "🕒 Dernier commit: $$last"; \
	if [ "$$merged_pr_union" != "$$merged_pr_merge_commits" ]; then \
	  echo ""; \
	  echo "Note: les PR squash/rebase ne laissent pas toujours de trace fiable dans git; utiliser l’API GitHub pour un chiffre exact."; \
	fi

.PHONY: commit
commit: ## Create a git commit (MSG="type: message")
	@if [ -z "$(MSG)" ]; then \
		echo "❌ Error: MSG is required (e.g., make commit MSG='docs: update spec')"; \
		exit 1; \
	fi
	@HUSKY=0 git commit -m "$$(printf "%b" "$(MSG)")"

# -----------------------------------------------------------------------------
# Installation & Build
# -----------------------------------------------------------------------------

install-ui:
	@test -z "$${CI:-}" || { echo 'Lock authoring is forbidden in CI'; exit 1; }
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -e CI ui node /workspace/scripts/ci/lock-authoring.mjs --write-locks add --prefix /workspace --workspace ui -- ${NPM_LIB}

install-ui-dev:
	@test -z "$${CI:-}" || { echo 'Lock authoring is forbidden in CI'; exit 1; }
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -e CI ui node /workspace/scripts/ci/lock-authoring.mjs --write-locks add --save-dev --prefix /workspace --workspace ui -- ${NPM_LIB}

install-api:
	@test -z "$${CI:-}" || { echo 'Lock authoring is forbidden in CI'; exit 1; }
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -e CI api node /workspace/scripts/ci/lock-authoring.mjs --write-locks add --prefix /workspace --workspace api -- ${NPM_LIB}

install-api-dev:
	@test -z "$${CI:-}" || { echo 'Lock authoring is forbidden in CI'; exit 1; }
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -e CI api node /workspace/scripts/ci/lock-authoring.mjs --write-locks add --save-dev --prefix /workspace --workspace api -- ${NPM_LIB}

.PHONY: build
build: build-ui build-api ## Build UI and API artifacts

.PHONY: build-ui-image
build-ui-image: ## Build the UI Docker image for production
	@$(DISK_HYGIENE_GUARD)
	TARGET=production $(DOCKER_COMPOSE) -f docker-compose.yml build \
		--build-arg VITE_EXTENSION_PROFILE=$(VITE_EXTENSION_PROFILE_BUILD) \
		--build-arg VITE_EXTENSION_API_BASE_URL=$(VITE_EXTENSION_API_BASE_URL_BUILD) \
		--build-arg VITE_EXTENSION_APP_BASE_URL=$(VITE_EXTENSION_APP_BASE_URL_BUILD) \
		--build-arg VITE_EXTENSION_WS_BASE_URL=$(VITE_EXTENSION_WS_BASE_URL_BUILD) \
		ui

.PHONY: build-ui
build-ui: ## Build the SvelteKit UI (static)
	TARGET=development $(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run ui npm run build

.PHONY: build-ext-chrome
build-ext-chrome: ## Build Chrome extension to ui/chrome-ext/dist
	@echo "📦 Installing UI dependencies from lockfile..."
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps ui sh -lc 'npm ci && npx --no-install svelte-kit sync && npm run build:ext'
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps -u "0:0" -e HOST_UID=$$(id -u) -e HOST_GID=$$(id -g) ui sh -lc 'chown -R "$$HOST_UID:$$HOST_GID" /workspace/ui/chrome-ext/dist'
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps ui sh -lc 'test -f /workspace/ui/chrome-ext/dist/manifest.json && test -f /workspace/ui/chrome-ext/dist/content.js && test -f /workspace/ui/chrome-ext/dist/chrome-ext/popup.html && test -f /workspace/ui/chrome-ext/dist/chrome-ext/sidepanel.html'
	@echo "✅ Extension built in ui/chrome-ext/dist"

.PHONY: dev-ext
dev-ext: up-ui ## Watch build Chrome extension
	@echo "👀 Watching Chrome Extension..."
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -T ui npm run dev:ext

.PHONY: build-ext-vscode
build-ext-vscode: ## Build VSCode extension package to ui/static/vscode-extension
	@echo "📦 Installing UI dependencies from lockfile..."
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps ui sh -lc 'npm ci && npx --no-install svelte-kit sync && npm run build:vscode-ext'
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps -u "0:0" -e HOST_UID=$$(id -u) -e HOST_GID=$$(id -g) ui sh -lc 'chown -R "$$HOST_UID:$$HOST_GID" /workspace/ui/static/vscode-extension /workspace/ui/vscode-ext/dist'
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps ui sh -lc 'test -f /workspace/ui/static/vscode-extension/sentropic-vscode-extension.vsix && test -f /workspace/ui/vscode-ext/dist/extension.cjs'
	@echo "✅ VSCode extension package built in ui/static/vscode-extension"

.PHONY: dev-ext-vscode
dev-ext-vscode: up-ui ## Watch and rebuild VSCode extension package
	@echo "👀 Watching VSCode Extension..."
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -T ui npm run dev:vscode-ext

.PHONY: up-dev-vscode
up-dev-vscode: build-ext-vscode ## Start OpenVSCode mounted dev lane on top of the standard dev stack
	DISABLE_RATE_LIMIT=true $(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml --profile vscode up -d openvscode-dev

.PHONY: down-dev-vscode
down-dev-vscode: ## Stop OpenVSCode mounted dev lane
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml --profile vscode stop openvscode-dev >/dev/null 2>&1 || true
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml --profile vscode rm -f openvscode-dev >/dev/null 2>&1 || true

.PHONY: ps-dev-vscode
ps-dev-vscode: ## Show OpenVSCode mounted dev lane services
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml --profile vscode ps openvscode-dev

.PHONY: logs-dev-vscode
logs-dev-vscode: ## Stream OpenVSCode mounted dev lane logs
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml --profile vscode logs -f openvscode-dev

.PHONY: up-dev-playwright
up-dev-playwright: prepare-node-workspace ## Start or reuse the Playwright dev helper on top of the standard dev stack
	@playwright_ui_port="$${PLAYWRIGHT_DEV_UI_PORT:-5174}"; \
	playwright_ui_base_url="$${PLAYWRIGHT_UI_BASE_URL:-http://host.docker.internal:$$playwright_ui_port}"; \
	playwright_api_base_url="$${PLAYWRIGHT_API_BASE_URL:-http://host.docker.internal:$(API_PORT)}"; \
	playwright_maildev_api_url="$${PLAYWRIGHT_MAILDEV_API_URL:-http://maildev:1080}"; \
	CORS_ALLOWED_ORIGINS="http://localhost:$(UI_PORT),http://127.0.0.1:$(UI_PORT),http://ui:5173,$$playwright_ui_base_url,https://sentropic.sent-tech.ca,https://auth.sent-tech.ca,https://design-system.sent-tech.ca" \
	DISABLE_RATE_LIMIT=true \
	PLAYWRIGHT_DEV_UI_PORT="$$playwright_ui_port" \
	UI_BASE_URL="$$playwright_ui_base_url" \
	API_BASE_URL="$$playwright_api_base_url" \
	MAILDEV_API_URL="$$playwright_maildev_api_url" \
	VITE_API_BASE_URL="$$playwright_api_base_url/api/v1" \
	VITE_EXTENSION_API_BASE_URL="$$playwright_api_base_url/api/v1" \
	VITE_EXTENSION_APP_BASE_URL="$$playwright_ui_base_url" \
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml --profile playwright up -d api ui-playwright-dev playwright-dev

.PHONY: down-dev-playwright
down-dev-playwright: ## Stop Playwright dev helper
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml --profile playwright stop ui-playwright-dev playwright-dev >/dev/null 2>&1 || true
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml --profile playwright rm -f ui-playwright-dev playwright-dev >/dev/null 2>&1 || true

.PHONY: ps-dev-playwright
ps-dev-playwright: ## Show Playwright dev helper
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml --profile playwright ps playwright-dev

.PHONY: logs-dev-playwright
logs-dev-playwright: ## Stream Playwright dev helper logs
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml --profile playwright logs -f playwright-dev

.PHONY: shell-dev-playwright
shell-dev-playwright: up-dev-playwright ## Open a shell inside the Playwright dev helper
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml --profile playwright exec playwright-dev sh

.PHONY: exec-playwright-dev
exec-playwright-dev: up-dev-playwright ## Exec a command in the Playwright dev helper with the live-debug lane bootstrapped
	@if [ -z "$$CMD" ]; then \
	  echo "Usage: make exec-playwright-dev CMD=\"<command>\" API_PORT=<api> UI_PORT=<ui> MAILDEV_UI_PORT=<maildev> REGISTRY=local ENV=dev"; \
	  exit 2; \
	fi
	@ui_base_url="$${PLAYWRIGHT_UI_BASE_URL:-http://host.docker.internal:$${PLAYWRIGHT_DEV_UI_PORT:-5174}}"; \
	api_base_url="$${PLAYWRIGHT_API_BASE_URL:-http://host.docker.internal:$(API_PORT)}"; \
	maildev_api_url="$${PLAYWRIGHT_MAILDEV_API_URL:-http://maildev:1080}"; \
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml --profile playwright exec -T \
	  -e UI_BASE_URL="$$ui_base_url" \
	  -e API_BASE_URL="$$api_base_url" \
	  -e MAILDEV_API_URL="$$maildev_api_url" \
	  playwright-dev sh -lc "$$CMD"

.PHONY: record-dev-playwright-auth
record-dev-playwright-auth: up-dev-playwright ## Record a reusable Playwright storageState against ENV=dev
	@ui_base_url="$${PLAYWRIGHT_UI_BASE_URL:-http://host.docker.internal:$${PLAYWRIGHT_DEV_UI_PORT:-5174}}"; \
	api_base_url="$${PLAYWRIGHT_API_BASE_URL:-http://host.docker.internal:$(API_PORT)}"; \
	maildev_api_url="$${PLAYWRIGHT_MAILDEV_API_URL:-http://maildev:1080}"; \
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml --profile playwright exec -T \
	  -e UI_BASE_URL="$$ui_base_url" \
	  -e API_BASE_URL="$$api_base_url" \
	  -e MAILDEV_API_URL="$$maildev_api_url" \
	  playwright-dev sh -lc ' \
	  email="$${DEV_PLAYWRIGHT_AUTH_EMAIL:-admin@sent-tech.ca}"; \
	  echo "▶ Recording Playwright dev auth for $$email"; \
	  npx --no-install playwright test --config playwright.dev.config.ts tests/dev/00-record-auth.spec.ts --workers=1 --retries=0 --reporter=list --grep "$$email"; \
	'

.PHONY: test-e2e-dev
test-e2e-dev: up-dev-playwright ## Run scoped Playwright against ENV=dev without seed/reset/global setup
	@if [ -z "$(E2E_SPEC)" ]; then \
	  echo "❌ E2E_SPEC is required (example: tests/dev/01-chat-bootstrap-reload.spec.ts)"; \
	  exit 2; \
	fi
	@ui_base_url="$${PLAYWRIGHT_UI_BASE_URL:-http://host.docker.internal:$${PLAYWRIGHT_DEV_UI_PORT:-5174}}"; \
	api_base_url="$${PLAYWRIGHT_API_BASE_URL:-http://host.docker.internal:$(API_PORT)}"; \
	maildev_api_url="$${PLAYWRIGHT_MAILDEV_API_URL:-http://maildev:1080}"; \
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml --profile playwright exec -T \
	  -e UI_BASE_URL="$$ui_base_url" \
	  -e API_BASE_URL="$$api_base_url" \
	  -e MAILDEV_API_URL="$$maildev_api_url" \
	  playwright-dev sh -lc ' \
	  test -f /app/.auth/dev-state.json || { \
	    echo "❌ Missing /app/.auth/dev-state.json. Record a manual dev storageState before using test-e2e-dev."; \
	    exit 2; \
	  }; \
	  workers="$${WORKERS:-1}"; \
	  retries="$${RETRIES:-0}"; \
	  max_fail="$${MAX_FAILURES:-}"; \
	  extra=""; \
	  if [ -n "$$max_fail" ]; then extra="--max-failures=$$max_fail"; fi; \
	  spec_path="$(E2E_SPEC)"; \
	  spec_path="$${spec_path#e2e/}"; \
	  echo "▶ Running scoped Playwright (dev): $$spec_path (workers=$$workers retries=$$retries $${extra:-})"; \
	  npx --no-install playwright test --config playwright.dev.config.ts "$$spec_path" --workers="$$workers" --retries="$$retries" $$extra; \
	'

update-%:
	@echo "🔒 Updating $* ..."
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec $* sh -lc "npm update"

audit-fix-%:
	@echo "🔒 audit fixing $* ..."
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec $* sh -lc "npm audit fix"

.PHONY: lock-api
lock-api: ## Update API package-lock.json using Node container (sync deps)
	@test -z "$${CI:-}" || { echo 'Lock authoring is forbidden in CI'; exit 1; }
	@echo "🔒 Updating API package-lock.json..."
	docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp -e CI -e npm_config_cache=/tmp/npm-cache \
		-v "$$(pwd):/workspace" \
		-w /workspace/api \
		$(LLM_MESH_NODE_IMAGE) \
		sh -lc "node /workspace/scripts/ci/lock-authoring.mjs --write-locks lock --prefix /workspace/api --no-workspaces"

# BRPA-EX1 (fix/proxy-addr-cve): one-off proxy-addr 2.0.7 -> 2.0.8 lock bump
# without the compose stack. lock-api needs a running api service, but the api
# image build itself fails its audit gate until the lock is fixed
# (chicken-and-egg), and an empty REGISTRY env also breaks `up-api-test`
# image refs (needs REGISTRY=local).
# A full npm regen is currently IMPOSSIBLE, proven in throwaway /tmp probes
# and on this tree: any `npm install`/`update` re-resolution aborts with
# ERESOLVE (registry @sentropic/llm-gateway@0.19.1 peerOptional jose@^5.10.0
# vs top-level jose@6.2.3 required by api + MCP SDK 1.30.0) — with AND
# without this branch's override change, so pre-existing on main. Bare
# `npm install --package-lock-only` additionally ignores changed overrides in
# workspace context ("up to date", keeps 2.0.7).
# The 2.0.8 delta is exactly 3 lines per lock (version/resolved/integrity;
# deps forwarded@0.2.0 + ipaddr.js@1.9.1 and engines are unchanged, integrity
# pinned from the registry), so this target applies that pinned bump with sed
# and verifies it. Full npm regen stays blocked until the llm-gateway/jose
# peer clash is fixed on its own branch.
PROXY_ADDR_OLD_INTEGRITY := sha512-llQsMLSUDUPT44jdrU/O37qlnifitDP+ZwrmmZcoSKyLKvtZxpyV0n2/bD/N4tBAAZ/gJEdZU7KMraoK1+XYAg==
PROXY_ADDR_NEW_INTEGRITY := sha512-5nnx0yGyVUcY6t9RnWcARWtwT9F1D8O9rt08htPvnd49W1IgZtmLkhu9WfMzQj1cFxjHIO6connUNVW5k7AVyQ==
.PHONY: lock-api-direct
lock-api-direct: ## Bump proxy-addr 2.0.7 -> 2.0.8 in api + root locks (pinned, no stack)
	@echo "🔒 Bumping proxy-addr to 2.0.8 in api/package-lock.json + package-lock.json..."
	sed -i '/"node_modules\/proxy-addr": {/,/^    },/ { s/"version": "2\.0\.7"/"version": "2.0.8"/; s|proxy-addr-2\.0\.7\.tgz|proxy-addr-2.0.8.tgz|; s|$(PROXY_ADDR_OLD_INTEGRITY)|$(PROXY_ADDR_NEW_INTEGRITY)|; }' api/package-lock.json package-lock.json
	@for f in api/package-lock.json package-lock.json; do test $$(sed -n '/"node_modules\/proxy-addr": {/,/^    },/p' $$f | grep -c '"version": "2.0.8"') -eq 1 || (echo "❌ proxy-addr 2.0.8 missing in $$f" && exit 1); done
	@! grep -q 'proxy-addr-2\.0\.7\.tgz' api/package-lock.json package-lock.json || (echo "❌ stale proxy-addr 2.0.7 reference remains" && exit 1)
	@echo "✅ proxy-addr 2.0.8 in both locks"
ENGRAM_0_36_0_INTEGRITY := sha512-5+Q+5m1yOjFE19HxP8EMpaZ/s4LcEXmqj0BmZajkDROdEoukPdnucqyVqxQnPYzQFHSmCjHF6MQSu12j7cY6ig==
ENGRAM_0_38_0_INTEGRITY := sha512-09iOg6spq3ji02JnqmaFnMgHc9A2rZeQ4uMr88vdZy9oPqC27LmjuiFdPz6ysrW1V9JH3KouomCsDVjPxZ3KVQ==
GRAPH_0_6_0_INTEGRITY := sha512-PX9SfkPqxQXayCSsmo2LLBfun2D+jMYDnzC4cuNDJly87U2EWjWIj6AAwkXJynzVvNC+aDqlhPOIkxDqDGr7ow==
.PHONY: lock-engram-038-direct
lock-engram-038-direct: ## Bump the nested @sentropic/engram 0.36.0 -> 0.38.0 in the root lock and check the api mirrors (pinned, no stack; BR02-EX1)
	@echo "🔒 Bumping @sentropic/engram to 0.38.0 in package-lock.json..."
	sed -i '/"packages\/cluster-mesh\/node_modules\/@sentropic\/engram": {/,/^    },/ { s/"version": "0\.36\.0"/"version": "0.38.0"/; s|engram-0\.36\.0\.tgz|engram-0.38.0.tgz|; s|$(ENGRAM_0_36_0_INTEGRITY)|$(ENGRAM_0_38_0_INTEGRITY)|; s|"license": "MIT"|"license": "Apache-2.0"|; s|"@sentropic/graph": "^0\.3\.0"|"@sentropic/graph": "^0.6.0"|; /dist\/cli-compat\.js/d; s|"engram": "dist/cli\.js",|"engram": "dist/cli.js"|; }' package-lock.json
	sed -i '/^    "packages\/cluster-mesh": {/,/^    },/ { s|"@sentropic/engram": "0\.36\.0"|"@sentropic/engram": "0.38.0"|; s|"@sentropic/engram": ">=0\.36\.0 <0\.37\.0"|"@sentropic/engram": ">=0.38.0 <0.39.0"|; }' package-lock.json
	@grep -q '"packages/cluster-mesh/node_modules/@sentropic/graph": {' package-lock.json || sed -i 's|^    "packages/cluster-mesh/node_modules/@types/node": {|    "packages/cluster-mesh/node_modules/@sentropic/graph": {\n      "version": "0.6.0",\n      "resolved": "https://registry.npmjs.org/@sentropic/graph/-/graph-0.6.0.tgz",\n      "integrity": "$(GRAPH_0_6_0_INTEGRITY)",\n      "dev": true,\n      "license": "MIT"\n    },\n&|' package-lock.json
	@test $$(sed -n '/"packages\/cluster-mesh\/node_modules\/@sentropic\/engram": {/,/^    },/p' package-lock.json | grep -c 'engram-0\.38\.0\.tgz') -eq 1 || (echo "❌ engram 0.38.0 missing in the root lock" && exit 1)
	@test $$(grep -c '"@sentropic/engram": "0.38.0"' package-lock.json api/package-lock.json | grep -c ':1') -eq 2 || (echo "❌ engram 0.38.0 dev pin missing in a lock" && exit 1)
	@test $$(grep -c '"@sentropic/engram": ">=0.38.0 <0.39.0"' package-lock.json api/package-lock.json | grep -c ':1') -eq 2 || (echo "❌ engram 0.38 peer range missing in a lock" && exit 1)
	@echo "✅ engram 0.38.0 in both locks; prove stability with make lock-root lock-api"
MARKDOWN_IT_NEW_INTEGRITY := sha512-sHHjZ5fJKlgrG4qns2YwVcdNep35h5fERrfkD2YNsb9UFk0UIHarbiTaHKVMlPuWAoiilyK8Fv/jAm11slsY7Q==
MARKDOWN_IT_ROOT_OLD_INTEGRITY := sha512-RCEsPjR+sr0x+AuYp601tKTkgFG4YEPLCzHST3cQ/fhlJkqAkz1L2/Qbp1j9qw5SBwQHFBoW8+hoN5xssOF0Tw==
MARKDOWN_IT_UI_OLD_INTEGRITY := sha512-BuU2qnTti9YKgK5N+IeMubp14ZUKUUw7yeJbkjtosvHiP0AZ5c8IAgEMk79D0eC8F23r4Ac/q8cAIFdm2FtyoA==
MARKDOWN_IT_1432_INTEGRITY := sha512-sHHjZ5fJKlgrG4qns2YwVcdNep35h5fERrfkD2YNsb9UFk0UIHarbiTaHKVMlPuWAoiilyK8Fv/jAm11slsY7Q==
MARKDOWN_IT_1433_INTEGRITY := sha512-L//tDAkjTjJCU6pBUSBTgs3Kg4InVaZuUZog/b6V12UKhcDQ7S78877ibbCanRExwPuYP1CZD7Gd2dxSy1GXRg==
.PHONY: lock-markdown-it-14-3-3
lock-markdown-it-14-3-3: ## Bump markdown-it 14.3.2 -> 14.3.3 in root + ui locks (pinned, no stack; BR710-EX4)
	@echo "🔒 Bumping markdown-it to 14.3.3 in package-lock.json + ui/package-lock.json..."
	sed -i 's|"version": "14.3.2"|"version": "14.3.3"|; s|markdown-it-14.3.2.tgz|markdown-it-14.3.3.tgz|; s|$(MARKDOWN_IT_1432_INTEGRITY)|$(MARKDOWN_IT_1433_INTEGRITY)|' package-lock.json ui/package-lock.json
	@for f in package-lock.json ui/package-lock.json; do test $$(grep -c '"version": "14.3.3"' $$f) -eq 1 || (echo "❌ markdown-it 14.3.3 missing in $$f" && exit 1); done
	@! grep -q 'markdown-it-14.3.2.tgz' package-lock.json ui/package-lock.json || (echo "❌ stale markdown-it 14.3.2 reference remains" && exit 1)
	@echo "✅ markdown-it 14.3.3 in both locks"
FOLLOW_REDIRECTS_1160_INTEGRITY := sha512-y5rN/uOsadFT/JfYwhxRS5R7Qce+g3zG97+JrtFZlC9klX/W5hD7iiLzScI4nZqUS7DNUdhPgw4xI8W2LuXlUw==
FOLLOW_REDIRECTS_1161_INTEGRITY := sha512-FNvFGzoMLWmE6Yj9spb/zjd7yiNCHiAW9/Tg9CXrQ8wuu32HtlJOwWO11OJafl5FfY3DxTdQ0vj42zU1kvv5jg==
.PHONY: lock-follow-redirects-1-16-1
lock-follow-redirects-1-16-1: ## Bump follow-redirects 1.16.0 -> 1.16.1 in the root lock (pinned, no stack; BR710-EX5)
	@echo "🔒 Bumping follow-redirects to 1.16.1 in package-lock.json..."
	sed -i 's|"version": "1.16.0"|"version": "1.16.1"|; s|follow-redirects-1.16.0.tgz|follow-redirects-1.16.1.tgz|; s|$(FOLLOW_REDIRECTS_1160_INTEGRITY)|$(FOLLOW_REDIRECTS_1161_INTEGRITY)|' package-lock.json
	@test $$(grep -c '"version": "1.16.1"' package-lock.json) -eq 1 || (echo "❌ follow-redirects 1.16.1 missing in package-lock.json" && exit 1)
	@! grep -q 'follow-redirects-1.16.0.tgz' package-lock.json || (echo "❌ stale follow-redirects 1.16.0 reference remains" && exit 1)
	@echo "✅ follow-redirects 1.16.1 in the root lock"
VITE_736_INTEGRITY := sha512-4XP60spRGjSZFf1qYH+dJIkK2znL3zQfl9KkOV9MkkRR/3Dls0dxaBsQPTloEc5BLXWPL9vsOxopxyKoMmDueg==
VITE_737_INTEGRITY := sha512-AHEzTORMbi7/7aXp7w7KZ5+DCUdSeLsJz0grY8xHpc9DHdYb0vQu6DqJfm2tOw3gDExNgPgnJTXxM6syYFHaCA==
VITE_822_INTEGRITY := sha512-cFKLV/PRgAUlIRm5WjMjJ86jrftzpqcgH+Us+DS8mI3CDNiH30Whrz8uHL3+MOLPAgqbMBAqWdAHAphOAM+z/Q==
VITE_824_INTEGRITY := sha512-lfauXnrf2x0p+UoA+wXh0dgFWnUjCyG6Js95KBkgaCwUU9k0DAHI4W6Q0WCx+h+5g+Alce1y4Zi2QjjK0UvGBw==
.PHONY: lock-vite-737-824
lock-vite-737-824: ## Bump vite 7.3.6->7.3.7 and 8.2.2->8.2.4 in root + api locks (pinned, no stack; BR710-EX6)
	@echo "🔒 Bumping vite to 7.3.7 / 8.2.4 in package-lock.json + api/package-lock.json..."
	sed -i 's|"version": "7.3.6"|"version": "7.3.7"|; s|vite-7.3.6.tgz|vite-7.3.7.tgz|; s|$(VITE_736_INTEGRITY)|$(VITE_737_INTEGRITY)|' package-lock.json
	sed -i 's|"version": "8.2.2"|"version": "8.2.4"|; s|vite-8.2.2.tgz|vite-8.2.4.tgz|; s|$(VITE_822_INTEGRITY)|$(VITE_824_INTEGRITY)|' package-lock.json api/package-lock.json
	@test $$(grep -c '"version": "7.3.7"' package-lock.json) -eq 1 || (echo "❌ vite 7.3.7 missing in package-lock.json" && exit 1)
	@test $$(grep -c '"version": "8.2.4"' package-lock.json) -eq 2 || (echo "❌ vite 8.2.4 count wrong in package-lock.json" && exit 1)
	@test $$(grep -c '"version": "8.2.4"' api/package-lock.json) -eq 1 || (echo "❌ vite 8.2.4 missing in api/package-lock.json" && exit 1)
	@! grep -q 'vite-7.3.6.tgz' package-lock.json || (echo "❌ stale vite 7.3.6 reference remains" && exit 1)
	@! grep -q 'vite-8.2.2.tgz' package-lock.json api/package-lock.json || (echo "❌ stale vite 8.2.2 reference remains" && exit 1)
	@echo "✅ vite 7.3.7 / 8.2.4 in root + api locks"
# GHSA-p4f5-76q4-ffq7 (network-exposed dev server permits remote code execution)
# affects >=7.0.0 <7.3.8 and is patched in 7.3.8, so npm audit reports it as
# CRITICAL on every vite 7.3.7 site: the root, ui and dossier locks plus the
# vite@7 tool catalog profile. 7.3.8 carries byte-identical metadata (deps,
# peers, engines, bin), so each lock delta is exactly version/resolved/integrity.
# The nested API and catalog Vite 8 copies require their own update to 8.4.4.
VITE_738_INTEGRITY := sha512-3tTi78MAKhVk9h+YZVXMQ8POmneJuE97QUPAWtJghHzhH7BAyiqQOC2KZh1DWOsu/USB2cRXhznPByaabvYXfw==
.PHONY: lock-vite-7-3-8
lock-vite-7-3-8: ## Bump vite 7.3.7 -> 7.3.8 (GHSA-p4f5-76q4-ffq7) in root, ui, dossier and tool-catalog locks (pinned, no stack)
	@echo "🔒 Bumping vite to 7.3.8 in package-lock.json + ui/package-lock.json + the dossier lock + scripts/ci/tool-locks.json..."
	sed -i '/"node_modules\/vite": {/,/^    },/ { s/"version": "7\.3\.7"/"version": "7.3.8"/; s|vite-7\.3\.7\.tgz|vite-7.3.8.tgz|; s|$(VITE_737_INTEGRITY)|$(VITE_738_INTEGRITY)|; }' package-lock.json ui/package-lock.json
	sed -i 's|"node_modules/vite":{"version":"7.3.7","resolved":"https://registry.npmjs.org/vite/-/vite-7.3.7.tgz"|"node_modules/vite":{"version":"7.3.8","resolved":"https://registry.npmjs.org/vite/-/vite-7.3.8.tgz"|; s|$(VITE_737_INTEGRITY)|$(VITE_738_INTEGRITY)|; s|"vite":"7\.3\.7"|"vite":"7.3.8"|' spec/ci-cd-ten-minutes/dossier/package-lock.json
	sed -i 's|"version":"7\.3\.7","resolved":"https://registry\.npmjs\.org/vite/-/vite-7\.3\.7\.tgz","integrity":"$(VITE_737_INTEGRITY)"|"version":"7.3.8","resolved":"https://registry.npmjs.org/vite/-/vite-7.3.8.tgz","integrity":"$(VITE_738_INTEGRITY)"|g; s|"vite":"7\.3\.7"|"vite":"7.3.8"|g; s|vite@7\.3\.7 vitest@4\.1\.12|vite@7.3.8 vitest@4.1.12|g' scripts/ci/tool-locks.json
	@for f in package-lock.json ui/package-lock.json; do test $$(sed -n '/"node_modules\/vite": {/,/^    },/p' $$f | grep -c '"version": "7.3.8"') -eq 1 || (echo "❌ vite 7.3.8 missing in $$f" && exit 1); done
	@test $$(grep -c '"node_modules/vite":{"version":"7.3.8"' spec/ci-cd-ten-minutes/dossier/package-lock.json) -eq 1 || (echo "❌ vite 7.3.8 missing in the dossier lock" && exit 1)
	@test $$(grep -o '"node_modules/vite":{"version":"7.3.8"' scripts/ci/tool-locks.json | wc -l) -eq 1 || (echo "❌ vite 7.3.8 missing in tool-locks.json" && exit 1)
	@test $$(grep -o 'vite@7\.3\.8 vitest@4\.1\.12' scripts/ci/tool-locks.json | wc -l) -eq 1 || (echo "❌ the vite@7 tool profile key was not renamed" && exit 1)
	@! grep -q 'vite-7\.3\.7\.tgz' package-lock.json ui/package-lock.json spec/ci-cd-ten-minutes/dossier/package-lock.json scripts/ci/tool-locks.json || (echo "❌ stale vite 7.3.7 reference remains" && exit 1)
	@echo "✅ vite 7.3.8 in root, ui, dossier and tool-catalog locks"
# docs/governance/kit is a self-contained sub-project (not a root workspace
# member), so lock-vite-7-3-8 does not reach it. sca-gate.mjs skips it through
# its docs/ filter, but the pin still sits inside >=7.0.0 <7.3.8. 7.3.8 carries
# byte-identical metadata, so the lock delta is version/resolved/integrity.
.PHONY: lock-vite-kit-7-3-8
lock-vite-kit-7-3-8: ## Bump vite 7.3.7 -> 7.3.8 (GHSA-p4f5-76q4-ffq7) in the governance kit pin + lock (pinned, no stack)
	@echo "🔒 Bumping vite to 7.3.8 in docs/governance/kit/package.json + its lock..."
	sed -i 's|"vite": "7\.3\.7"|"vite": "7.3.8"|' docs/governance/kit/package.json
	sed -i 's|"vite": "7\.3\.7"|"vite": "7.3.8"|; /"node_modules\/vite": {/,/^    },/ { s/"version": "7\.3\.7"/"version": "7.3.8"/; s|vite-7\.3\.7\.tgz|vite-7.3.8.tgz|; s|$(VITE_737_INTEGRITY)|$(VITE_738_INTEGRITY)|; }' docs/governance/kit/package-lock.json
	@test $$(grep -c '"vite": "7.3.8"' docs/governance/kit/package.json) -eq 1 || (echo "❌ vite 7.3.8 pin missing in docs/governance/kit/package.json" && exit 1)
	@test $$(grep -c '"vite": "7.3.8"' docs/governance/kit/package-lock.json) -eq 1 || (echo "❌ vite 7.3.8 pin missing in the kit lock root" && exit 1)
	@test $$(sed -n '/"node_modules\/vite": {/,/^    },/p' docs/governance/kit/package-lock.json | grep -c '"version": "7.3.8"') -eq 1 || (echo "❌ vite 7.3.8 missing in docs/governance/kit/package-lock.json" && exit 1)
	@! grep -q 'vite-7\.3\.7\.tgz' docs/governance/kit/package-lock.json || (echo "❌ stale vite 7.3.7 reference remains" && exit 1)
	@echo "✅ vite 7.3.8 in the governance kit pin + lock"
# GHSA-p4f5-76q4-ffq7 also covers the vite 8 line (>=8.0.0 <8.1.7, >=8.2.0
# <8.2.5, >=8.3.0 <8.3.7, patched 8.4.4). Three catalog profiles exact-pin
# vite@8.0.16 and five resolve vite 8.3.5 through vitest@4.1.0/4.1.5. Those
# bumps are not a 3-field delta (8.4.4 pulls rolldown ~1.5.0 + its native
# bindings), so the pin moves here and the eight profiles are re-solved by
# `make lock-ci-tools LOCK_PROFILES="vite@8.4.4 vitest@4.1.0 vitest@4.1.5"`.
.PHONY: lock-vite-8-catalog
lock-vite-8-catalog: ## Repin the three vite 8 catalog profiles 8.0.16 -> 8.4.4 ahead of a lock-ci-tools renewal (GHSA-p4f5-76q4-ffq7)
	@test -z "$${CI:-}" || { echo 'Lock authoring is forbidden in CI'; exit 1; }
	@echo "🔒 Repinning vite@8.0.16 -> vite@8.4.4 in scripts/ci/tool-locks.json..."
	sed -i 's|vite@8\.0\.16|vite@8.4.4|g; s|"vite":"8\.0\.16"|"vite":"8.4.4"|g' scripts/ci/tool-locks.json
	@test $$(grep -o 'vite@8\.4\.4' scripts/ci/tool-locks.json | wc -l) -eq 3 || (echo "❌ the three vite 8 profile keys were not renamed" && exit 1)
	@test $$(grep -o '"vite":"8\.4\.4"' scripts/ci/tool-locks.json | wc -l) -eq 6 || (echo "❌ the three vite 8 manifests were not repinned (manifest + lock root)" && exit 1)
	@! grep -q 'vite@8\.0\.16' scripts/ci/tool-locks.json || (echo "❌ stale vite@8.0.16 profile key remains" && exit 1)
	@echo "✅ vite 8 catalog profiles repinned; renew them with make lock-ci-tools LOCK_PROFILES=\"vite@8.4.4 vitest@4.1.0 vitest@4.1.5\""
.PHONY: lock-engram-038-catalog
lock-engram-038-catalog: ## Repin the four engram catalog profiles 0.36.0 -> 0.38.0 ahead of a lock-ci-tools renewal (BR-ENGRAM-EX1)
	@test -z "$${CI:-}" || { echo 'Lock authoring is forbidden in CI'; exit 1; }
	@echo "🔒 Repinning @sentropic/engram@0.36.0 -> @sentropic/engram@0.38.0 in scripts/ci/tool-locks.json..."
	sed -i 's|@sentropic/engram@0\.36\.0|@sentropic/engram@0.38.0|g; s|"@sentropic/engram":"0\.36\.0"|"@sentropic/engram":"0.38.0"|g' scripts/ci/tool-locks.json
	@test $$(grep -o '@sentropic/engram@0\.38\.0' scripts/ci/tool-locks.json | wc -l) -eq 4 || (echo "❌ the four engram profile keys were not renamed" && exit 1)
	@test $$(grep -o '"@sentropic/engram":"0\.38\.0"' scripts/ci/tool-locks.json | wc -l) -eq 8 || (echo "❌ the four engram manifests were not repinned (manifest + lock root deps)" && exit 1)
	@! grep -q '@sentropic/engram@0\.36\.0' scripts/ci/tool-locks.json || (echo "❌ stale @sentropic/engram@0.36.0 profile key remains" && exit 1)
	@! grep -q '"@sentropic/engram":"0\.36\.0"' scripts/ci/tool-locks.json || (echo "❌ stale engram 0.36.0 manifest spec remains" && exit 1)
	@echo "✅ engram catalog profiles repinned; renew them with make lock-ci-tools LOCK_PROFILES=\"@sentropic/engram@0.38.0\""
HONO_4_13_17_INTEGRITY := sha512-vZIcbkvjOR5hHRWERbGkr8fGfF0GGM1ooYkuH448iO3b2AdVEr3AXZSw4Z3Kn+1L5z0CVoVeyV29VGYmFh05kQ==
HONO_4_13_0_INTEGRITY := sha512-jhunvfHWxd7J5EFfSgH4xsYJzSe/lfqbUCxiyyeaQasUsXeEHXtzVid+7EOGByc5JnFa23SSFL3Y2RV/z1T+eQ==
HONO_4_13_9_INTEGRITY := sha512-7dMkQmZoC4E6F7AtaQSPhlWAdnBti+j7rreMZl8QB4jFiEhP9TWbGWUMi8WYzBCgmgulxuvLQupKqo+Co6Omyg==
HONO_4_13_10_7_INTEGRITY := sha512-icXIITfw/07Q88nLSkB9aiUrd8rYzSweK681Kjo/TSggaGbOX4RRyxxm71v+3PC8C/j+4rlxGeoTRxQDkaJkUw==
HONO_4_13_13_INTEGRITY := sha512-CQ46U0ZkAGmbT/4UxdzzGJpacP2IeKgY4a5/tOI9AABbpOMfK739wfDXmv1usCk+3RkKj1hQy4/fjhiwa2xlrA==
HONO_4_13_14_INTEGRITY := sha512-yhRLQ21U6qa9Hsu2N7Qcbh8tE+WKEcoErjIo56LeSGiGXGp9sA7UpE86Ui9uexb61KakiGwuHMn2QdV7w6i6kQ==
HONO_4_13_16_INTEGRITY := sha512-AOLOEhvrV+iH92xXCnFr/5+3KjPKcI3xP63XJtX5spAnkznPdHijlIsUTpi7/9EhWqrTCekw5c5zh1K+YsVw7A==
.PHONY: lock-hono-4-13-17
lock-hono-4-13-17: ## Resolve hono 4.13.17 in every lock and mirror the ^4.13.16 floors (BRHONO-EX2; the ci.yml hono@4.13.17 tool spec is out of scope)
	@echo "🔒 Bumping hono to 4.13.17 in root, api and fixture locks..."
	sed -i '/"node_modules\/hono": {/,/^    },/ { s/"version": "4\.13\.0"/"version": "4.13.17"/; s|hono-4\.13\.0\.tgz|hono-4.13.17.tgz|; s|$(HONO_4_13_0_INTEGRITY)|$(HONO_4_13_17_INTEGRITY)|; }' package-lock.json
	sed -i '/"node_modules\/hono": {/,/^    },/ { s/"version": "4\.13\.9"/"version": "4.13.17"/; s|hono-4\.13\.9\.tgz|hono-4.13.17.tgz|; s|$(HONO_4_13_9_INTEGRITY)|$(HONO_4_13_17_INTEGRITY)|; }' api/package-lock.json
	sed -i '/"node_modules\/hono": {/,/^    },/ { s/"version": "4\.10\.7"/"version": "4.13.17"/; s|hono-4\.10\.7\.tgz|hono-4.13.17.tgz|; s|$(HONO_4_13_10_7_INTEGRITY)|$(HONO_4_13_17_INTEGRITY)|; }' packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json
	sed -i '/"node_modules\/hono": {/,/^    },/ { s/"version": "4\.13\.14"/"version": "4.13.17"/; s|hono-4\.13\.14\.tgz|hono-4.13.17.tgz|; s|$(HONO_4_13_14_INTEGRITY)|$(HONO_4_13_17_INTEGRITY)|; }' packages/cluster-mesh/tests/engram-memory/installed-consumer-package-lock.json
	@# The selected tuple pinned hoisted 4.10.7 and satisfied the MCP SDK's ^4.11.4 only through a nested 4.13.13 copy; the hoisted 4.13.17 removes it.
	sed -i '/"node_modules\/@modelcontextprotocol\/sdk\/node_modules\/hono": {/,/^    },/d' packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json
	sed -i '/"": {/,/^    },/ s/"hono": "4\.10\.7"/"hono": "4.13.17"/' packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json
	@# Published package manifests keep their recorded hono ranges (a range change on a published version requires a version bump; the lock resolves 4.13.17 inside them). Only the app and private-package floors move, so the root floor count is 3 and the api count 2.
	sed -i '/"api": {/,/^    },/ s/"hono": "\^4\.12\.25"/"hono": "^4.13.16"/' package-lock.json
	sed -i '/"apps\/llm-gateway": {/,/^    },/ s/"hono": "\^4\.12\.25"/"hono": "^4.13.16"/' package-lock.json
	sed -i '/"packages\/connector-host": {/,/^    },/ s/"hono": "\^4\.12\.18"/"hono": "^4.13.16"/' package-lock.json
	sed -i '/"": {/,/^    },/ s/"hono": "\^4\.12\.25"/"hono": "^4.13.16"/' api/package-lock.json
	sed -i '/"\.\.\/packages\/connector-host": {/,/^    },/ s/"hono": "\^4\.12\.18"/"hono": "^4.13.16"/' api/package-lock.json
	sed -i 's|"version":"4\.13\.14","resolved":"https://registry\.npmjs\.org/hono/-/hono-4\.13\.14\.tgz","integrity":"$(HONO_4_13_14_INTEGRITY)"|"version":"4.13.17","resolved":"https://registry.npmjs.org/hono/-/hono-4.13.17.tgz","integrity":"$(HONO_4_13_17_INTEGRITY)"|g' scripts/ci/consumer-locks.json scripts/ci/tool-locks.json packages/cluster-mesh/tests/engram-memory/installed-consumer-package-lock.json packages/cluster-mesh/tests/storage/comments-deps.package-lock.json
	sed -i 's|"version":"4\.13\.13","resolved":"https://registry\.npmjs\.org/hono/-/hono-4\.13\.13\.tgz","integrity":"$(HONO_4_13_13_INTEGRITY)"|"version":"4.13.17","resolved":"https://registry.npmjs.org/hono/-/hono-4.13.17.tgz","integrity":"$(HONO_4_13_17_INTEGRITY)"|g' scripts/ci/tool-locks.json
	sed -i 's|"version":"4\.13\.16","resolved":"https://registry\.npmjs\.org/hono/-/hono-4\.13\.16\.tgz","integrity":"$(HONO_4_13_16_INTEGRITY)"|"version":"4.13.17","resolved":"https://registry.npmjs.org/hono/-/hono-4.13.17.tgz","integrity":"$(HONO_4_13_17_INTEGRITY)"|g' scripts/ci/tool-locks.json
	@for f in package-lock.json api/package-lock.json packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json packages/cluster-mesh/tests/engram-memory/installed-consumer-package-lock.json; do \
		test $$(grep -c '"node_modules/hono": {' $$f) -eq 1 || (echo "❌ hono copy count wrong in $$f" && exit 1); \
		test $$(sed -n '/"node_modules\/hono": {/,/^    },/p' $$f | grep -c '"version": "4.13.17"') -eq 1 || (echo "❌ hono 4.13.17 missing in $$f" && exit 1); done
	@test $$(grep -o '"node_modules/hono":{' packages/cluster-mesh/tests/storage/comments-deps.package-lock.json | wc -l) -eq 1 || (echo "❌ hono copy count wrong in the comments storage lock" && exit 1)
	@test $$(grep -o '"version":"4\.13\.17","resolved":"https://registry\.npmjs\.org/hono/-/hono-4\.13\.17\.tgz"' packages/cluster-mesh/tests/storage/comments-deps.package-lock.json | wc -l) -eq 1 || (echo "❌ hono 4.13.17 missing in the comments storage lock" && exit 1)
	@test $$(grep -c '"hono": "\^4\.13\.16"' package-lock.json) -eq 3 || (echo "❌ root lock workspace hono floor count wrong" && exit 1)
	@test $$(grep -c '"hono": "\^4\.13\.16"' api/package-lock.json) -eq 2 || (echo "❌ api lock hono floor count wrong" && exit 1)
	@test $$(grep -c 'hono-4\.13\.17\.tgz' scripts/ci/consumer-locks.json) -eq 5 || (echo "❌ consumer closure hono count wrong" && exit 1)
	@! grep -q 'hono-4\.13\.0\.tgz\|hono-4\.13\.9\.tgz\|hono-4\.13\.13\.tgz\|hono-4\.13\.14\.tgz\|hono-4\.13\.16\.tgz' package-lock.json api/package-lock.json scripts/ci/tool-locks.json scripts/ci/consumer-locks.json packages/cluster-mesh/tests/engram-memory/installed-consumer-package-lock.json packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json packages/cluster-mesh/tests/storage/comments-deps.package-lock.json || (echo "❌ stale hono reference remains" && exit 1)
	@! grep -q '@modelcontextprotocol/sdk/node_modules/hono' packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json || (echo "❌ nested hono copy remains in the selected fixture" && exit 1)
	@echo "✅ hono 4.13.17 in every runtime, fixture and consumer lock"
.PHONY: lock-markdown-it-direct
lock-markdown-it-direct: ## Bump markdown-it 14.3.0/14.1.1 -> 14.3.2 in root + ui locks (pinned, no stack)
	@echo "🔒 Bumping markdown-it to 14.3.2 in package-lock.json + ui/package-lock.json..."
	sed -i '/"node_modules\/markdown-it": {/,/^    },/ { s/"version": "14\.3\.0"/"version": "14.3.2"/; s|markdown-it-14\.3\.0\.tgz|markdown-it-14.3.2.tgz|; s|$(MARKDOWN_IT_ROOT_OLD_INTEGRITY)|$(MARKDOWN_IT_NEW_INTEGRITY)|; }' package-lock.json
	sed -i '/"node_modules\/markdown-it": {/,/^    },/ { s/"version": "14\.1\.1"/"version": "14.3.2"/; s|markdown-it-14\.1\.1\.tgz|markdown-it-14.3.2.tgz|; s|$(MARKDOWN_IT_UI_OLD_INTEGRITY)|$(MARKDOWN_IT_NEW_INTEGRITY)|; }' ui/package-lock.json
	@test $$(sed -n '/"node_modules\/markdown-it": {/,/^    },/p' package-lock.json | grep -c '"version": "14.3.2"') -eq 1 || (echo "❌ markdown-it 14.3.2 missing in package-lock.json" && exit 1)
	@test $$(sed -n '/"node_modules\/markdown-it": {/,/^    },/p' ui/package-lock.json | grep -c '"version": "14.3.2"') -eq 1 || (echo "❌ markdown-it 14.3.2 missing in ui/package-lock.json" && exit 1)
	@! grep -q 'markdown-it-14\.3\.0\.tgz' package-lock.json || (echo "❌ stale markdown-it 14.3.0 reference remains" && exit 1)
	@! grep -q 'markdown-it-14\.1\.1\.tgz' ui/package-lock.json || (echo "❌ stale markdown-it 14.1.1 reference remains" && exit 1)
	@echo "✅ markdown-it 14.3.2 in both locks"

define LOCK_STP_PACKAGE_PINS_SCRIPT
import fs from "node:fs";
const load = file => JSON.parse(fs.readFileSync(file, "utf8"));
const save = (file, lock) => fs.writeFileSync(file, JSON.stringify(lock, null, 2) + "\n");
const train = ["cluster-mesh", "llm-mesh", "llm-gateway"];
for (const file of ["package-lock.json", "api/package-lock.json", "ui/package-lock.json"]) {
	const lock = load(file);
	for (const name of train) {
		const path = "packages/" + name;
		const entry = lock.packages[path] ?? lock.packages["../" + path];
		if (entry) entry.version = load(path + "/package.json").version;
	}
	save(file, lock);
}
const fixture = "packages/cluster-mesh/tests/packaging/fixtures/selected/";
const file = fixture + "package-lock.json", lock = load(file);
const { dependencies } = load(fixture + "package.json");
for (const slug of train) {
	const name = "@sentropic/" + slug, spec = dependencies[name];
	const entry = lock.packages["node_modules/" + name];
	const version = load("packages/" + slug + "/package.json").version;
	if (entry.version === version) continue;
	lock.packages[""].dependencies[name] = spec;
	entry.version = version;
	entry.resolved = spec.startsWith("file:") ? spec : "https://registry.npmjs.org/" + name + "/-/" + slug + "-" + version + ".tgz";
	delete entry.integrity;
}
const chatCore = lock.packages["node_modules/@sentropic/chat-core"];
if (!chatCore.integrity) {
	const response = await fetch("https://registry.npmjs.org/@sentropic%2fchat-core/" + chatCore.version);
	if (!response.ok) throw new Error("Cannot read the published chat-core pin");
	const { dist } = await response.json();
	if (dist?.tarball !== chatCore.resolved || !dist.integrity?.startsWith("sha512-")) throw new Error("Invalid published chat-core pin");
	chatCore.integrity = dist.integrity;
}
save(file, lock);
endef

.PHONY: lock-stp-package-pins
lock-stp-package-pins: export LOCK_STP_PACKAGE_PINS = $(LOCK_STP_PACKAGE_PINS_SCRIPT)
lock-stp-package-pins: ## Sync version-only stp train pins without resolving dependencies
	@node --input-type=module -e "$$LOCK_STP_PACKAGE_PINS"

.PHONY: lock-root
lock-root: ## Update root package-lock.json using Node container (workspace root)
	@test -z "$${CI:-}" || { echo 'Lock authoring is forbidden in CI'; exit 1; }
	@echo "🔒 Updating root package-lock.json..."
	docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp -e CI -e npm_config_cache=/tmp/npm-cache \
		-v "$$(pwd):/workspace" \
		-w /workspace \
		$(LLM_MESH_NODE_IMAGE) \
		sh -lc "node /workspace/scripts/ci/lock-authoring.mjs --write-locks lock --prefix /workspace --workspaces-root"

.PHONY: lock-e2e
lock-e2e: ## Update e2e package-lock.json using Node container (no compose service)
	@test -z "$${CI:-}" || { echo 'Lock authoring is forbidden in CI'; exit 1; }
	@echo "🔒 Updating e2e package-lock.json..."
	docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp -e CI -e npm_config_cache=/tmp/npm-cache \
		-v "$$(pwd):/workspace" \
		-w /workspace/e2e \
		$(LLM_MESH_NODE_IMAGE) \
		sh -lc "node /workspace/scripts/ci/lock-authoring.mjs --write-locks lock --prefix /workspace/e2e --legacy-peer-deps"

.PHONY: save-ui
save-ui: ## Save UI Docker image as tar artifact
	@$(MAKE) ci-save-image IMAGE_KIND=ui IMAGE_REF=$(REGISTRY)/$(UI_IMAGE_NAME):$(UI_VERSION) ENV=$(ENV)

.PHONY: load-ui
load-ui:
	@$(MAKE) ci-load-image IMAGE_KIND=ui IMAGE_REF=$(REGISTRY)/$(UI_IMAGE_NAME):$(UI_VERSION) ENV=$(ENV)

.PHONY: build-api-image build-api-image-fresh
build-api-image: ## Reuse the canonical production image when its tag exists; build only on established absence
	@REGISTRY="$(REGISTRY)" API_IMAGE_NAME="$(API_IMAGE_NAME)" API_VERSION="$(API_VERSION)" API_IMAGE_RECEIPT="$(API_IMAGE_RECEIPT)" DOCKER_COMPOSE="$(DOCKER_COMPOSE)" bash scripts/resolve-api-image.sh
build-api-image-fresh: ## Force a no-cache production build and record its identity (bypasses canonical-tag reuse)
	@$(DISK_HYGIENE_GUARD)
	API_IMAGE_REF= TARGET=production $(DOCKER_COMPOSE) build --no-cache api
	@$(MAKE) record-api-image ENV=$(ENV)

.PHONY: build-api
build-api: build-api-image

# L1 (STUDY.md section 5): measurement only, never a build. Ceilings are an
# owner decision, so both budget variables default to empty (no ceiling).
IMAGE_REPORT_MAX_MB ?=
IMAGE_REPORT_BUDGETS ?=
IMAGE_REPORT_METRIC ?= unpacked
.PHONY: image-report
image-report: ## Print unpacked/compressed size per built image tag (optional ceilings: IMAGE_REPORT_MAX_MB, IMAGE_REPORT_BUDGETS="api=2000,ui=300")
	@node scripts/ci/image-report.mjs \
		--image api=$(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION) \
		--image api-dev=$(REGISTRY)/$(API_IMAGE_NAME):dev-$(API_VERSION) \
		--image ui=$(REGISTRY)/$(UI_IMAGE_NAME):$(UI_VERSION) \
		--image ui-dev=$(REGISTRY)/$(UI_IMAGE_NAME):dev-$(UI_VERSION) \
		--image api-tools=$(API_TOOL_IMAGE) \
		--image e2e=$(REGISTRY)/$(E2E_IMAGE_NAME):$(E2E_VERSION) \
		--metric $(IMAGE_REPORT_METRIC) \
		$(if $(IMAGE_REPORT_MAX_MB),--max-mb $(IMAGE_REPORT_MAX_MB)) \
		$(foreach budget,$(subst $(comma), ,$(IMAGE_REPORT_BUDGETS)),--budget $(budget))

.PHONY: save-api
save-api: ## Save API Docker image as tar artifact
	@$(MAKE) record-api-image ENV=$(ENV)
	@$(MAKE) ci-save-image IMAGE_KIND=api IMAGE_REF=$(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION) ENV=$(ENV)

.PHONY: load-api
load-api:
	@$(MAKE) ci-load-image IMAGE_KIND=api IMAGE_REF=$(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION) ENV=$(ENV)
	@$(MAKE) verify-api-image ENV=$(ENV)

.PHONY: record-api-image verify-api-image
record-api-image: ## Record the locally built artifact identity for transport and runtime pinning
	@mkdir -p "$$(dirname "$(API_IMAGE_RECEIPT)")"
	@docker image inspect $(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION) --format '{{.Id}}' > "$(API_IMAGE_RECEIPT)"
verify-api-image: ## Fail if the loaded canonical tag differs from the recorded artifact
	@test -s "$(API_IMAGE_RECEIPT)"
	@expected="$$(cat "$(API_IMAGE_RECEIPT)")"; actual="$$(docker image inspect $(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION) --format '{{.Id}}')"; \
	test "$$actual" = "$$expected" || { echo 'Production artifact identity mismatch'; exit 1; }; \
	echo "Verified production artifact $$actual"

.PHONY: test-ci-api-runtime
test-ci-api-runtime: verify-api-image ## Prove the production artifact has no npm CLI, global tree or cache
	@docker run --rm $(API_IMAGE_REF) sh -ec '! command -v npm; ! command -v npx; test ! -e /usr/local/lib/node_modules/npm; test ! -e /root/.npm; node --version'
	@$(MAKE) test-security-hono-image ENV=$(ENV)

# BRHONO-EX1: exercise the real HTTP adapter and the retained canonical runtime tree.
HONO_NPM_IMAGE := ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd
.PHONY: test-security-hono-node-server test-security-hono-image
test-security-hono-node-server: ci-test-env
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp \
		-v "$(CURDIR):/workspace:ro" -w /workspace $(HONO_NPM_IMAGE) \
		node scripts/security/hono-node-server-install.mjs
test-security-hono-image: ci-test-env verify-api-image
	@HONO_RUNTIME_IMAGE="$$(cat "$(API_IMAGE_RECEIPT)")" HONO_NPM_IMAGE="$(HONO_NPM_IMAGE)" \
		bash scripts/security/hono-node-server-image.sh

# BRSCA-EX1: SCA gate over every runtime lockfile + GitHub advisory check, admitted node image.
.PHONY: test-security-sca-gate test-security-sca-gate-unit
test-security-sca-gate-unit: ci-test-env
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp \
		-v "$(CURDIR):/workspace:ro" -w /workspace $(HONO_NPM_IMAGE) \
		node --test scripts/security/sca-gate.test.mjs
test-security-sca-gate: ci-test-env test-security-sca-gate-unit ## SCA gate: npm audit on all lockfiles + GitHub advisories (SCA_GATE_MODE=pr|scheduled)
	@mkdir -p .security
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e GITHUB_TOKEN -e GITHUB_REPOSITORY -e SCA_GATE_TODAY \
		-v "$(CURDIR):/workspace:ro" -v "$(CURDIR)/.security:/workspace/.security" -w /workspace $(HONO_NPM_IMAGE) \
		node scripts/security/sca-gate.mjs --mode=$(or $(SCA_GATE_MODE),pr)

.PHONY: test-ci-api-tag-guard
test-ci-api-tag-guard: ci-test-env ## Regress publish-api-image tag collision guard (absent, exists-same, exists-different)
	@bash scripts/test-api-tag-guard.sh $(or $(CI_TAG_GUARD_CASE),all)

.PHONY: test-ci-api-image-canonical
test-ci-api-image-canonical: ci-test-env test-ci-k8s-bundle-secret ## Regress canonical artifact resolution (reuse/absent/fail-closed) and tag inputs
	@bash scripts/test-api-image-canonical.sh $(or $(CI_CANONICAL_CASE),all)

.PHONY: test-ci-k8s-bundle-secret
test-ci-k8s-bundle-secret: ci-test-env ## Regress deployment secret bundle preflight with fake kubectl only (BRT1-EX1)
	@bash scripts/test-k8s-bundle-secret.sh

.PHONY: test-artifact-content-image
test-artifact-content-image: ci-test-env ## Qualify the content role in the recorded canonical production artifact
	@bash scripts/test-artifact-content-image.sh $(or $(CONTENT_IMAGE_CASE),all)

.PHONY: api-tool-version build-api-tool-image check-api-tool-image pull-api-tool-image save-api-tool load-api-tool publish-api-tool-image
.PHONY: test-ci-unit-shards
test-ci-unit-shards: ci-test-env
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace:ro" -w /workspace $(LLM_MESH_NODE_IMAGE) \
		sh -ec 'node scripts/ci/locked-tools.mjs --prefix /tmp/unit-tools --ignore-scripts --no-audit --no-fund @types/node@22 typescript@5.9.3 vitest@4.1.5 >/dev/null; export UNIT_VITEST_TOOL_DIR=/tmp/unit-tools; node --test scripts/ci/api-unit-shards.test.mjs scripts/ci/api-unit-shards-cli.test.mjs'

.PHONY: test-ci-unit-graph
test-ci-unit-graph: ci-test-env
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace:ro" -w /workspace $(LLM_MESH_NODE_IMAGE) sh -ec '$(CI_EXPECTED_TOOLS); node --test scripts/ci/ci-unit-graph.test.mjs'

api-tool-version: ## Print the content-addressed CI toolbox tag
	@echo $(API_TOOL_VERSION)

# Reuse exact toolbox bytes across runs; current-run transport receipts stay fresh.
API_TOOL_CACHE_DIR ?= .tmp/api-tool-cache
.PHONY: api-tool-cache-key save-api-tool-cache load-api-tool-cache test-ci-api-tool-cache pull-api-tool-registry push-api-tool-registry
api-tool-cache-key:
	@printf 'key=%s-%s\n' "$$(sha256sum package-lock.json | cut -d' ' -f1)" '$(API_TOOL_VERSION)'
save-api-tool-cache:
	@node scripts/ci/api-tool-cache.mjs write $(API_TOOL_CACHE_DIR) $(API_TOOL_IMAGE)
load-api-tool-cache:
	@node scripts/ci/api-tool-cache.mjs verify $(API_TOOL_CACHE_DIR) $(API_TOOL_IMAGE)
	@set -o pipefail; zstd -dc $(API_TOOL_CACHE_DIR)/image.tar.zst | docker load
	@node scripts/ci/api-tool-cache.mjs loaded $(API_TOOL_CACHE_DIR) $(API_TOOL_IMAGE)
# Prebuilt toolbox on GHCR: the tag is the full content identity; pushes happen on main only (CI).
API_TOOL_REGISTRY_IMAGE ?= ghcr.io/rhanka/sentropic-ci-toolbox
pull-api-tool-registry: ## Pull the prebuilt toolbox for this exact content identity; non-zero on any miss or mismatch
	@node scripts/ci/api-tool-registry.mjs pull $(API_TOOL_REGISTRY_IMAGE) $(API_TOOL_VERSION) $(API_TOOL_IMAGE)
push-api-tool-registry: ## Publish the verified toolbox and its recorded manifest (main CI only)
	@node scripts/ci/api-tool-registry.mjs push $(API_TOOL_REGISTRY_IMAGE) $(API_TOOL_VERSION) $(API_TOOL_IMAGE)
API_TOOL_DEPS_REGISTRY_IMAGE ?= ghcr.io/rhanka/sentropic-ci-toolbox-deps
API_TOOL_DEPS_REF_FILE ?= .tmp/api-tool-deps-ref
.PHONY: verify-api-tool-deps print-api-tool-deps-version pull-api-tool-deps-registry push-api-tool-deps-registry ci-build-api-tool-deps
print-api-tool-deps-version: ## Print the dependency-only toolbox tag
	@echo $(API_TOOL_DEPS_VERSION)
pull-api-tool-deps-registry: ## Pull and verify the dependency toolbox; record its digest ref for the source-layer build
	@mkdir -p $(dir $(API_TOOL_DEPS_REF_FILE)) && : > $(API_TOOL_DEPS_REF_FILE)
	@node scripts/ci/api-tool-registry.mjs pull $(API_TOOL_DEPS_REGISTRY_IMAGE) $(API_TOOL_DEPS_VERSION) $(API_TOOL_DEPS_IMAGE)
	@node scripts/ci/api-tool-registry.mjs pin $(API_TOOL_DEPS_REGISTRY_IMAGE) $(API_TOOL_DEPS_VERSION) $(API_TOOL_DEPS_IMAGE) > $(API_TOOL_DEPS_REF_FILE)
verify-api-tool-deps: ## Run the toolbox runner/compiler interface check on the dependency base
	@$(MAKE) test-ci-api-tool-runtime TOOL_RUNTIME_IMAGE=$(API_TOOL_DEPS_IMAGE) ENV=$(ENV)
push-api-tool-deps-registry: ## Publish the verified dependency toolbox and its manifest (main CI only)
	@node scripts/ci/api-tool-registry.mjs push $(API_TOOL_DEPS_REGISTRY_IMAGE) $(API_TOOL_DEPS_VERSION) $(API_TOOL_DEPS_IMAGE)
ci-build-api-tool-deps: ## Build the dependency-only toolbox (main publication path)
	@$(CI_IMAGE_BUILD) --target ci-tool-deps -f api/Dockerfile -t $(API_TOOL_DEPS_IMAGE) .
test-ci-api-tool-cache: ci-test-env
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace:ro" -w /workspace $(LLM_MESH_NODE_IMAGE) node --test scripts/ci/api-tool-cache.test.mjs scripts/ci/api-tool-registry.test.mjs scripts/ci/api-tool-build.test.mjs scripts/ci/api-tool-deps-key.test.mjs scripts/ci/api-tool-deps-key-inputs.test.mjs

.PHONY: test-ci-api-tooling
test-ci-api-tooling: ci-test-env ## Regress toolbox references, cache fallback logs and hash inputs
	@bash scripts/test-api-tooling.sh $(or $(CI_TOOLING_CASE),all)

.PHONY: test-ci-image-receipts
test-ci-image-receipts: ci-test-env ## Reject incorrect source, workflow, archive and loaded-image identities
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace:ro" -w /workspace $(LLM_MESH_NODE_IMAGE) node --test scripts/ci/image-receipt.test.mjs

.PHONY: test-ghcr-config-identity
test-ghcr-config-identity: ci-test-env ## Regress config identity independently of Docker's image ID representation
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace:ro" -w /workspace $(LLM_MESH_NODE_IMAGE) node --test scripts/ci/image-receipt.test.mjs scripts/ci/publish-image.test.mjs scripts/ci/resolve-api-image.test.mjs scripts/ci/resolve-ui-image.test.mjs scripts/ci/resolve-e2e-image.test.mjs scripts/ci/ghcr-images.test.mjs

.PHONY: test-ghcr-e2e-qualification
test-ghcr-e2e-qualification: ci-test-env ## Qualify provider cancellation accounting without a service stack
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace:ro" --tmpfs /workspace/.tmp:rw,exec,mode=1777 -w /workspace $(LLM_MESH_NODE_IMAGE) node --test e2e/fixtures/provider-server.test.mjs scripts/ci/live-provider-receipt.test.mjs

.PHONY: test-ci-release-receipts
test-ci-release-receipts: ci-test-env ## Reject untested releases: required checks, source/digest, publication, integrity/provenance, stale receipts
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace:ro" -w /workspace $(LLM_MESH_NODE_IMAGE) node --test scripts/ci/release-receipt.test.mjs

.PHONY: test-ci-release-receipt-oci
test-ci-release-receipt-oci: ci-test-env ## Q5 OCI release-receipt tag: receipt shape, immutability guard, ci.yml wiring (BR5-EX2)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) sh -ec '$(CI_EXPECTED_TOOLS); node --test scripts/ci/release-receipt-oci-shape.test.mjs scripts/ci/release-receipt-oci-libraries.test.mjs scripts/ci/release-receipt-oci-registry.test.mjs scripts/ci/release-receipt-oci-cli.test.mjs scripts/ci/release-receipt-oci-push.test.mjs scripts/ci/release-receipt-oci-wiring.test.mjs'

.PHONY: test-ci-api-tool-runtime
test-ci-api-tool-runtime: ci-test-env ## Verify npm runners and rebuilt esbuild Node interfaces
	@docker run --rm $(or $(TOOL_RUNTIME_IMAGE),$(API_TOOL_IMAGE)) node -e 'const {execFileSync}=require("node:child_process"); execFileSync("npm",["--version"],{stdio:"inherit"}); execFileSync("npx",["--no-install","vitest","--version"],{stdio:"inherit"}); for(const path of ["/workspace/node_modules/esbuild","/workspace/node_modules/@esbuild-kit/core-utils/node_modules/esbuild"]){const tool=require(path); const result={exports:null}; new Function("module",tool.transformSync("module.exports = 6 * 7 as number",{loader:"ts"}).code)(result); if(result.exports!==42)throw Error("esbuild transform failed: "+path); console.log("PASS: esbuild",tool.version,"TypeScript transform and Node protocol");}'

build-api-tool-image: ## Reuse the toolbox locally or from the registry; build only on a cache miss
	@if docker image inspect $(API_TOOL_IMAGE) >/dev/null 2>&1; then \
		echo "Reusing local toolbox $(API_TOOL_IMAGE)"; \
	elif docker pull $(API_TOOL_IMAGE) >/dev/null 2>&1; then \
		echo "Reusing registry toolbox $(API_TOOL_IMAGE)"; \
	else \
		$(DISK_HYGIENE_GUARD) && docker build --target ci-tools -f api/Dockerfile -t $(API_TOOL_IMAGE) .; \
	fi

check-api-tool-image: ## Check the toolbox tag in the registry (uses existing Docker credentials)
	@docker manifest inspect $(API_TOOL_IMAGE) >/dev/null

pull-api-tool-image: ## Pull the toolbox by its input hash
	@docker pull $(API_TOOL_IMAGE)

save-api-tool: ## Save the toolbox for CI artifact transport
	@$(MAKE) ci-save-image IMAGE_KIND=api-tool IMAGE_REF=$(API_TOOL_IMAGE) ENV=$(ENV)

load-api-tool: ## Load the toolbox from a CI artifact
	@$(MAKE) ci-load-image IMAGE_KIND=api-tool IMAGE_REF=$(API_TOOL_IMAGE) ENV=$(ENV)

# BR78-EX2: byte verification uses runner Node, without a browser/compiler image.
IMAGE_ARCHIVE = $(IMAGE_KIND)-image.tar.zst
IMAGE_RECEIPT = $(IMAGE_KIND)-image.json
.PHONY: ci-save-image ci-load-image
ci-save-image:
	@set -o pipefail; docker save $(IMAGE_REF) | zstd -T0 -1 > $(IMAGE_ARCHIVE)
	@node scripts/ci/image-receipt.mjs write $(IMAGE_KIND) $(IMAGE_REF) $(IMAGE_ARCHIVE) $(IMAGE_RECEIPT)
ci-load-image:
	@node scripts/ci/image-receipt.mjs verify $(IMAGE_KIND) $(IMAGE_REF) $(IMAGE_ARCHIVE) $(IMAGE_RECEIPT)
	@set -o pipefail; zstd -dc $(IMAGE_ARCHIVE) | docker load
	@node scripts/ci/image-receipt.mjs loaded $(IMAGE_KIND) $(IMAGE_REF) $(IMAGE_ARCHIVE) $(IMAGE_RECEIPT)

# Persistent layer caches are an optimization; BuildKit still keys every COPY/ARG.
export IMAGE_PLATFORM ?= linux/amd64
CI_IMAGE_CACHE ?= 0
CI_IMAGE_CACHE_FLAGS = $(if $(filter 1,$(CI_IMAGE_CACHE)),--cache-from type=gha$(comma)scope=br78-v1-$(IMAGE_KIND)-$(IMAGE_PLATFORM) --cache-to type=gha$(comma)scope=br78-v1-$(IMAGE_KIND)-$(IMAGE_PLATFORM)$(comma)mode=max,--no-cache)
comma := ,
CI_IMAGE_BUILDX = docker buildx build --platform $(IMAGE_PLATFORM) $(CI_IMAGE_CACHE_FLAGS) --load
CI_IMAGE_BUILD = $(DISK_HYGIENE_GUARD) && $(CI_IMAGE_BUILDX)
.PHONY: ci-build-api ci-build-api-tool ci-build-ui ci-build-e2e
ci-build-api:
	@node scripts/ci/resolve-api-image.mjs $(ENV)
ci-build-api-target:
	@$(CI_IMAGE_BUILD) --target production -f api/Dockerfile -t $(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION) .
	@$(MAKE) record-api-image ENV=$(ENV)
ci-build-api-tool:
	@$(MAKE) ci-build-api-tool-target IMAGE_KIND=api-tool ENV=$(ENV)
# A recorded, verified dependency digest (pull-api-tool-deps-registry) makes this a thin source build;
# a miss, cold mode or a failed thin build runs the full toolbox build (scripts/ci/api-tool-build.mjs).
ci-build-api-tool-target:
	@$(DISK_HYGIENE_GUARD) && node scripts/ci/api-tool-build.mjs $(API_TOOL_DEPS_REF_FILE) $(API_TOOL_DEPS_VERSION) $(API_TOOL_DEPS_REGISTRY_IMAGE) -- $(CI_IMAGE_BUILDX) --target ci-tools -f api/Dockerfile -t $(API_TOOL_IMAGE) .
ci-build-ui:
	@node scripts/ci/resolve-ui-image.mjs $(ENV)
ci-build-ui-target:
	@$(CI_IMAGE_BUILD) --target production -f ui/Dockerfile -t $(REGISTRY)/$(UI_IMAGE_NAME):$(UI_VERSION) \
		--build-arg VITE_API_BASE_URL=/api/v1 --build-arg VITE_EXTENSION_PROFILE=$(VITE_EXTENSION_PROFILE_BUILD) \
		--build-arg VITE_EXTENSION_API_BASE_URL=$(VITE_EXTENSION_API_BASE_URL_BUILD) \
		--build-arg VITE_EXTENSION_APP_BASE_URL=$(VITE_EXTENSION_APP_BASE_URL_BUILD) \
		--build-arg VITE_EXTENSION_WS_BASE_URL=$(VITE_EXTENSION_WS_BASE_URL_BUILD) .
.PHONY: ci-test-ui
.PHONY: ci-build-desktop
ci-build-desktop: ci-test-env ## Independent embedded desktop producer (BR79-EX2)
	@$(MAKE) package-desktop-windows ENV=$(ENV)
	@test -s ui/static/cowork-desktop/cowork.exe && test -s ui/static/cowork-desktop/cowork-desktop-metadata.json

ci-test-ui: ci-test-env
	@$(DISK_HYGIENE_GUARD)
	@docker buildx build --platform $(IMAGE_PLATFORM) --no-cache-filter=ui-tests \
		$(if $(filter 1,$(CI_IMAGE_CACHE)),--cache-from type=gha$(comma)scope=br78-v1-ui-$(IMAGE_PLATFORM)) \
		--target ui-test-output --output type=local,dest=.tmp/ci-ui-tests -f ui/Dockerfile \
		--build-arg VITE_API_BASE_URL=$(VITE_API_BASE_URL) \
		--build-arg VITE_EXTENSION_PROFILE=$(VITE_EXTENSION_PROFILE) \
		--build-arg VITE_EXTENSION_API_BASE_URL=$(VITE_EXTENSION_API_BASE_URL) \
		--build-arg VITE_EXTENSION_APP_BASE_URL=$(VITE_EXTENSION_APP_BASE_URL) \
		--build-arg VITE_EXTENSION_WS_BASE_URL=$(VITE_EXTENSION_WS_BASE_URL) .
.PHONY: ci-build-ui-static
ci-build-ui-static:
	@$(MAKE) ci-build-ui-static-target IMAGE_KIND=ui-static ENV=$(ENV)
ci-build-ui-static-target:
	@$(DISK_HYGIENE_GUARD)
	@docker buildx build --platform $(IMAGE_PLATFORM) $(CI_IMAGE_CACHE_FLAGS) \
		$(if $(filter 1,$(CI_IMAGE_CACHE)),--cache-from type=gha$(comma)scope=br78-v1-ui-$(IMAGE_PLATFORM)) \
		--target static-output --output type=local,dest=ui/build -f ui/Dockerfile \
		--build-arg VITE_API_BASE_URL=$(VITE_API_BASE_URL) \
		--build-arg VITE_EXTENSION_PROFILE=$(VITE_EXTENSION_PROFILE) \
		--build-arg VITE_EXTENSION_API_BASE_URL=$(VITE_EXTENSION_API_BASE_URL) \
		--build-arg VITE_EXTENSION_APP_BASE_URL=$(VITE_EXTENSION_APP_BASE_URL) \
		--build-arg VITE_EXTENSION_WS_BASE_URL=$(VITE_EXTENSION_WS_BASE_URL) .
ci-build-e2e:
	@node scripts/ci/resolve-e2e-image.mjs $(ENV)
ci-build-e2e-target:
	@$(CI_IMAGE_BUILD) -f e2e/Dockerfile -t $(REGISTRY)/$(E2E_IMAGE_NAME):$(E2E_VERSION) e2e

publish-api-tool-image: docker-login ## Publish the non-shipping toolbox for reuse across CI runs
	@docker push $(API_TOOL_IMAGE)

.PHONY: pack-immo-exchange-issuer-fixture
pack-immo-exchange-issuer-fixture: ## Build the checkpoint-pinned real-issuer fixture bundle (M3, I861-EX13; fixture config baked in the script per spec-v8)
	bash scripts/ci/pack-immo-exchange-issuer-fixture.sh

# -----------------------------------------------------------------------------
# Docker helpers
# -----------------------------------------------------------------------------

docker-login:
	@echo "▶ Logging in to registry"
	@test -n "$(REGISTRY)" || { echo "REGISTRY is not set" >&2; exit 1; }
	@test "$(REGISTRY)" = ghcr.io/rhanka || { echo "Publication requires the public GHCR namespace" >&2; exit 1; }
	@printf '%s' "$${DOCKER_PASSWORD:?missing GITHUB_TOKEN}" | docker login ghcr.io -u "$${DOCKER_USERNAME:?missing GitHub actor}" --password-stdin

check-api-image:
	@echo "▶ Checking if image $(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION) exists"
	@docker manifest inspect $(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION) >/dev/null 2>&1 && echo "✅ Image $(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION) exists" || (echo "❌ Image $(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION) does not exist" && exit 1)

pull-api-image:
	@echo "▶ Pulling image $(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION)"
	@docker pull $(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION) >/dev/null 2>&1 && echo "✅ Image $(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION) downloaded" || (echo "❌ Image $(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION) does not exist" && exit 1)

publish-api-image: docker-login
	@echo "▶ Pushing api image to registry"
	@$(MAKE) verify-api-image ENV=$(ENV)
	@bash scripts/publish-api-image.sh

.PHONY: ci-publish-api-image
ci-publish-api-image: docker-login verify-api-image
	@node scripts/ci/publish-image.mjs api

check-ui-image:
	@echo "▶ Checking if image $(REGISTRY)/$(UI_IMAGE_NAME):$(UI_VERSION) exists"
	@docker manifest inspect $(REGISTRY)/$(UI_IMAGE_NAME):$(UI_VERSION) >/dev/null 2>&1 && echo "✅ Image $(REGISTRY)/$(UI_IMAGE_NAME):$(UI_VERSION) exists" || (echo "❌ Image $(REGISTRY)/$(UI_IMAGE_NAME):$(UI_VERSION) does not exist" && exit 1)

pull-ui-image:
	@echo "▶ Pulling image $(REGISTRY)/$(UI_IMAGE_NAME):$(UI_VERSION)"
	@docker pull $(REGISTRY)/$(UI_IMAGE_NAME):$(UI_VERSION) >/dev/null 2>&1 && echo "✅ Image $(REGISTRY)/$(UI_IMAGE_NAME):$(UI_VERSION) downloaded" || (echo "❌ Image $(REGISTRY)/$(UI_IMAGE_NAME):$(UI_VERSION) does not exist" && exit 1)

publish-ui-image: docker-login
	@echo "▶ Pushing ui image to registry"
	@node scripts/ci/publish-image.mjs ui

check-e2e-image:
	@echo "▶ Checking if image $(REGISTRY)/$(E2E_IMAGE_NAME):$(E2E_VERSION) exists"
	@docker manifest inspect $(REGISTRY)/$(E2E_IMAGE_NAME):$(E2E_VERSION) >/dev/null 2>&1 && echo "✅ Image $(REGISTRY)/$(E2E_IMAGE_NAME):$(E2E_VERSION) exists" || (echo "❌ Image $(REGISTRY)/$(E2E_IMAGE_NAME):$(E2E_VERSION) does not exist" && exit 1)

pull-e2e-image:
	@echo "▶ Pulling image $(REGISTRY)/$(E2E_IMAGE_NAME):$(E2E_VERSION)"
	@docker pull $(REGISTRY)/$(E2E_IMAGE_NAME):$(E2E_VERSION) >/dev/null 2>&1 && echo "✅ Image $(REGISTRY)/$(E2E_IMAGE_NAME):$(E2E_VERSION) downloaded" || (echo "❌ Image $(REGISTRY)/$(E2E_IMAGE_NAME):$(E2E_VERSION) does not exist" && exit 1)

publish-e2e-image: docker-login
	@echo "▶ Pushing e2e image to registry "
	@node scripts/ci/publish-image.mjs e2e

.PHONY: check-ci-version-filters
check-ci-version-filters: ## Assert the ci.yml api/ui change-filters cover every API_VERSION/UI_VERSION hash input
	@./scripts/check-ci-version-filters.sh

.PHONY: check-down-volumes
check-down-volumes: ## Assert make down-volumes refuses empty/dev/non-test ENV and dry-runs down --volumes --remove-orphans for test-*/e2e-* (BRDV-EX1)
	@./scripts/check-down-volumes-guard.sh

# BR06-EX1: host-wide cache/image cleanup; no volume or container operations.
.PHONY: disk-hygiene check-disk-hygiene
disk-hygiene: ## Reclaim Docker cache (keep 5G), dangling images and unused images older than 24h; preserve volumes
	@echo "Reclaiming Docker disk space (each prune prints its reclaimed space):"
	docker builder prune --all --force --keep-storage 5G
	docker image prune --force
	docker image prune --all --force --filter until=24h

check-disk-hygiene: ## Dry-run hygiene recipes and stub-test the disk guard without touching Docker
	@bash scripts/check-disk-hygiene.sh

# BRCI-EX1 — publishable manifest guard (spec/SPEC_EVOL_CI_PUBLISHABLE_MANIFEST_GUARD.md).
# Every npm pack/publish lane inspects the real archive; tools are pinned in ephemeral dirs.
MANIFEST_GUARD_IMAGE ?= $(LLM_MESH_NODE_IMAGE)
MANIFEST_GUARD_RUN_IMAGE = $(if $(filter test-861-int test-861-gaps test-llm-judge,$(ENV)),qualification,$(MANIFEST_GUARD_IMAGE))
MANIFEST_GUARD_RUN ?= docker run --rm
MANIFEST_REPORT_DIR ?= tmp/ci-manifest-guard/manifests
MANIFEST_CONTEXT_FILE ?=
MANIFEST_SEVERITY ?=
PACK_DESTINATION ?=
PACK_OUTPUT_FILE ?=
MANIFEST_GUARD_TOOLS = tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund semver@7.7.2 >/dev/null; export MANIFEST_GUARD_TOOL_DIR="$$tool_dir"
MANIFEST_GUARD_ENV = -e CI_MANIFEST_CONTEXT -e CI_MANIFEST_EVENT -e CI_MANIFEST_BOOTSTRAP_TARGET -e CI_MANIFEST_CHANGES_RESULT \
	-e CI_MANIFEST_BEFORE_SHA -e CI_MANIFEST_BASE_SHA -e GITHUB_SHA -e MANIFEST_SEVERITY="$(MANIFEST_SEVERITY)" \
	-e MANIFEST_HEAD_SHA="$$(git rev-parse HEAD 2>/dev/null || true)" \
	$(if $(MANIFEST_CONTEXT_FILE),-v "$(abspath $(MANIFEST_CONTEXT_FILE)):/run/manifest-context.json:ro" -e MANIFEST_CONTEXT_FILE=/run/manifest-context.json)
# Transform lanes (chat-ui, cited-source-viewer): pack/publish the dist-form manifest, restore on any exit.
MANIFEST_DIST_FORM = cp package.json /tmp/pkg-src-backup.json; trap "cp /tmp/pkg-src-backup.json package.json" EXIT; node scripts/make-publish-pkgjson.mjs --write; export MANIFEST_ORIGINAL_SOURCE=/tmp/pkg-src-backup.json;
# Guarded publication tail for existing publish recipes: $(call manifest_guard_publish,<slug>,<npm publish flags>)
# A version conflict re-reads the registry integrity within the registry wait budget (BRCIW-EX1).
manifest_guard_publish = $(MANIFEST_GUARD_TOOLS); node /workspace/scripts/ci/publishable-manifests.mjs publish --slug $(1) --wait-attempts "$(LLM_MESH_REGISTRY_WAIT_ATTEMPTS)" --wait-delay "$(LLM_MESH_REGISTRY_WAIT_SECONDS)" -- $(2)

# $(1)=package slug; $(2)=optional in-container pre-pack commands.
define manifest_guard_pack
	@mkdir -p "$(MANIFEST_REPORT_DIR)" $(if $(PACK_DESTINATION),"$(PACK_DESTINATION)")
	@$(MANIFEST_PACK_RUN) -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache $(MANIFEST_GUARD_ENV) \
		-e CI_PACKAGE_CANDIDATES="$(if $(CI_PACKAGE_CANDIDATES),/workspace/$(CI_PACKAGE_CANDIDATES))" -e CANDIDATE_NODE_IMAGE="$(LLM_MESH_NODE_IMAGE)" \
		$(if $(PACK_DESTINATION),-v "$(abspath $(PACK_DESTINATION)):/pack-out" -e PACK_DESTINATION_HOST="$(abspath $(PACK_DESTINATION))") \
		-v "$(CURDIR):/workspace" -v "$(abspath $(MANIFEST_REPORT_DIR)):/reports" -w /workspace/packages/$(1) $(MANIFEST_PACK_IMAGE) \
		sh -lc 'set -eu; export CANDIDATE_NPM_VERSION="$$(npm --version)"; $(MANIFEST_GUARD_TOOLS); $(2) node /workspace/scripts/ci/publishable-manifests.mjs pack --slug $(1) --report-dir /reports $(if $(PACK_DESTINATION),--destination /pack-out)'
	@if [ -n "$(PACK_OUTPUT_FILE)" ]; then cat "$(MANIFEST_REPORT_DIR)/$(1).github-output" >> "$(PACK_OUTPUT_FILE)"; fi
endef

.PHONY: pack-publishable-manifest check-publishable-manifest check-publishable-manifests test-publishable-manifests
pack-publishable-manifest: ## Real npm pack + packed-manifest guard for an already built PACKAGE=<slug> [PACK_DESTINATION=<dir>]
	@printf '%s' "$(PACKAGE)" | grep -Eq '^[a-z0-9][a-z0-9-]*$$' || { echo "ERROR: PACKAGE=<slug> is required"; exit 1; }
	$(call manifest_guard_pack,$(PACKAGE))

.PHONY: pack-live-speech
pack-live-speech: ## Build and guard the L2 archive in transient container storage
	$(call manifest_guard_pack,live-speech,. /workspace/packages/live-speech/pack.sh;)

check-publishable-manifest: ## Strictly inspect one real archive TARBALL=<path> [SOURCE_MANIFEST=<path>]
	@test -f "$(TARBALL)" || { echo "ERROR: TARBALL=<path> must be an existing file"; exit 1; }
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR)/scripts/ci/publishable-manifests.mjs:/probe/publishable-manifests.mjs:ro" \
		-v "$(abspath $(TARBALL)):/input/package.tgz:ro" $(if $(SOURCE_MANIFEST),-v "$(abspath $(SOURCE_MANIFEST)):/input/source.json:ro") \
		$(MANIFEST_GUARD_IMAGE) sh -lc 'set -eu; $(MANIFEST_GUARD_TOOLS); node /probe/publishable-manifests.mjs check --tarball /input/package.tgz $(if $(SOURCE_MANIFEST),--source /input/source.json)'

check-publishable-manifests: ## Inventory all public manifests; full-pack BLOCK packages (needs MANIFEST_CONTEXT_FILE or CI context)
	@./scripts/ci/check-publishable-manifests.sh "$(ENV)"

# Clean consumer qualification (spec section 10): fresh container, no repository mount, fresh npm
# cache/config, public registry, scripts enabled, no Python. Exactly one of PKG or TARBALL.
REPORT_DIR ?= tmp/ci-manifest-guard/qualification
QUALIFY_MODE ?=
QUALIFY_HEAD_SHA ?= $(shell git rev-parse HEAD 2>/dev/null)
QUALIFY_REGISTRY := https://registry.npmjs.org
# Post-publication registry visibility budget (cache-bypassing lookups, install retries): 18 x 10 s (BRCIW-EX1).
QUALIFY_WAIT_ATTEMPTS ?= 18
QUALIFY_WAIT_SECONDS ?= 10
# Optional (PKG post-publication only): the SLSA provenance source commit must equal this SHA (CI: $GITHUB_SHA).
QUALIFY_PROVENANCE_SHA ?=
# Optional re-run heal (CI: $GITHUB_RUN_ID): a version whose provenance names another run is a stale skip (exit 0).
QUALIFY_PROVENANCE_RUN ?=
.PHONY: qualify-published-install test-qualify-published-install
qualify-published-install: ## Install+import PKG=<name>@<exact-version> or TARBALL=<path> [SIBLING_ARCHIVES_FILE=<receipts.json>] [PEERS=a@1,b@2] in a clean consumer
	@if [ -n "$(PKG)" ] && [ -n "$(TARBALL)" ] || [ -z "$(PKG)$(TARBALL)" ]; then echo "ERROR: exactly one of PKG=<name>@<exact-version> or TARBALL=<path> is required"; exit 1; fi
	@v="$(PKG)$(PEERS)$(QUALIFY_MODE)"; [ -z "$$v" ] || printf '%s' "$$v" | grep -Eq '^[@a-z0-9._/,+-]*$$' || { echo "ERROR: PKG/PEERS/QUALIFY_MODE contain unsupported characters"; exit 1; }
	@printf '%s' "$(QUALIFY_WAIT_ATTEMPTS)" | grep -Eq '^[1-9][0-9]*$$' && printf '%s' "$(QUALIFY_WAIT_SECONDS)" | grep -Eq '^[0-9]+$$' || { echo "ERROR: QUALIFY_WAIT_ATTEMPTS/QUALIFY_WAIT_SECONDS must be integers"; exit 1; }
	@[ -z "$(QUALIFY_PROVENANCE_SHA)" ] || printf '%s' "$(QUALIFY_PROVENANCE_SHA)" | grep -Eq '^[0-9a-f]{40}$$' || { echo "ERROR: QUALIFY_PROVENANCE_SHA must be a 40-hex commit SHA"; exit 1; }
	@[ -z "$(QUALIFY_PROVENANCE_RUN)" ] || printf '%s' "$(QUALIFY_PROVENANCE_RUN)" | grep -Eq '^[1-9][0-9]*$$' || { echo "ERROR: QUALIFY_PROVENANCE_RUN must be a numeric run id"; exit 1; }
	@if [ -n "$(TARBALL)" ]; then test -f "$(TARBALL)" || { echo "ERROR: TARBALL $(TARBALL) is not a file"; exit 1; }; fi
	@if [ -n "$(SIBLING_ARCHIVES_FILE)" ]; then test -f "$(SIBLING_ARCHIVES_FILE)" && [ "$$(basename "$(SIBLING_ARCHIVES_FILE)")" = receipts.json ] || { echo "ERROR: SIBLING_ARCHIVES_FILE must be an existing receipts.json"; exit 1; }; fi
	@mkdir -p "$(REPORT_DIR)"
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e QUALIFY_IMAGE="$(MANIFEST_GUARD_IMAGE)" -e GITHUB_JOB \
		$(LOCKED_INSTALL_MOUNTS) \
		$(if $(TARBALL),-v "$(abspath $(TARBALL)):/input/package.tgz:ro") \
		$(if $(SIBLING_ARCHIVES_FILE),-v "$(abspath $(dir $(SIBLING_ARCHIVES_FILE))):/input/siblings:ro") \
		$(if $(CI_PACKAGE_CANDIDATES),-v "$(abspath $(CI_PACKAGE_CANDIDATES)):/input/candidates:ro") \
		-v "$(abspath $(REPORT_DIR)):/reports" -w /tmp $(MANIFEST_GUARD_IMAGE) \
		sh -lc 'set -eu; unset NODE_PATH NODE_OPTIONS; tool_dir="$$(mktemp -d)"; npm_config_cache="$$(mktemp -d)" node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund semver@7.7.2 >/dev/null; export MANIFEST_GUARD_TOOL_DIR="$$tool_dir"; \
			node /workspace/scripts/ci/qualify-published-install.mjs --report-dir /reports --registry $(QUALIFY_REGISTRY) --head-sha "$(QUALIFY_HEAD_SHA)" --attempts "$(QUALIFY_WAIT_ATTEMPTS)" --delay "$(QUALIFY_WAIT_SECONDS)" \
			$(if $(PKG),--pkg "$(PKG)",--tarball /input/package.tgz) $(if $(SIBLING_ARCHIVES_FILE),--siblings-dir /input/siblings) \
			$(if $(CI_PACKAGE_CANDIDATES),--candidate-dir /input/candidates) \
			$(if $(PEERS),--peers "$(PEERS)") $(if $(QUALIFY_MODE),--mode "$(QUALIFY_MODE)") $(if $(QUALIFY_PROVENANCE_SHA),--provenance-commit "$(QUALIFY_PROVENANCE_SHA)") $(if $(QUALIFY_PROVENANCE_RUN),--provenance-run "$(QUALIFY_PROVENANCE_RUN)")'

test-qualify-published-install: ## Run clean-consumer qualification fixture tests (local fixture tarballs, no publish)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) \
		sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund semver@7.7.2 >/dev/null; export MANIFEST_GUARD_TOOL_DIR="$$tool_dir"; node --test scripts/ci/qualify-published-install.test.mjs'

.PHONY: test-ci-package-candidate test-ci-package-qualification-dag
test-ci-package-candidate:
	@$(MAKE) test-publishable-manifests SCOPE=scripts/ci/package-candidate.test.mjs ENV=$(ENV)
test-ci-package-qualification-dag:
	@$(MAKE) test-publishable-manifests SCOPE=scripts/ci/package-qualification-dag.test.mjs ENV=$(ENV)

# Make-level gate (no shell expansion of the values): PACKAGE is one word without a quote and SIBLING_DIR
# is exactly tmp/ci-manifest-guard/siblings/$(PACKAGE); the slug charset is then checked in single quotes.
SIBLING_ARGS_GATE = $(if $(and $(filter 1,$(words $(PACKAGE))),$(if $(findstring ',$(PACKAGE)),,ok),$(findstring tmp/ci-manifest-guard/siblings/$(PACKAGE),$(SIBLING_DIR)),$(findstring $(SIBLING_DIR),tmp/ci-manifest-guard/siblings/$(PACKAGE))),,$(error PACKAGE=<slug> and SIBLING_DIR=tmp/ci-manifest-guard/siblings/<slug> are required))

.PHONY: pack-candidate-siblings publishable-sibling-plan publishable-sibling-collect
pack-candidate-siblings: ## Full-pack same-PR BLOCK siblings of PACKAGE=<slug> into SIBLING_DIR=tmp/ci-manifest-guard/siblings/<slug> (writes receipts.json)
	$(SIBLING_ARGS_GATE)
ifneq ($(CI_PACKAGE_CANDIDATES),)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp $(MANIFEST_GUARD_ENV) \
		-e CANDIDATE_NODE_IMAGE="$(LLM_MESH_NODE_IMAGE)" -v "$(CURDIR):/workspace" -w /workspace $(MANIFEST_GUARD_IMAGE) \
		sh -ec 'export CANDIDATE_NPM_VERSION="$$(npm --version)"; $(MANIFEST_GUARD_TOOLS); node scripts/ci/package-candidate.mjs siblings "$(CI_PACKAGE_CANDIDATES)" "$(PACKAGE)" "$(SIBLING_DIR)"'
else
	@./scripts/ci/check-publishable-manifests.sh "$(ENV)" siblings '$(PACKAGE)' '$(SIBLING_DIR)'
endif

publishable-sibling-plan: ## Internal: list BLOCK packages in the dependency closure of PACKAGE into SIBLING_DIR/plan.txt
	$(SIBLING_ARGS_GATE)
	@case '$(PACKAGE)' in ''|-*|*[!a-z0-9-]*) echo "ERROR: invalid PACKAGE"; exit 1 ;; esac
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache $(MANIFEST_GUARD_ENV) \
		-e PACKAGE="$(PACKAGE)" -e SIBLING_DIR="$(SIBLING_DIR)" \
		-v "$(CURDIR):/workspace" -v "$(abspath $(SIBLING_DIR)):/siblings" -w /workspace $(MANIFEST_GUARD_RUN_IMAGE) \
		sh -lc 'set -eu; case "$$PACKAGE" in ""|-*|*[!a-z0-9-]*) echo "ERROR: invalid PACKAGE"; exit 1 ;; esac; \
			[ "$$SIBLING_DIR" = "tmp/ci-manifest-guard/siblings/$$PACKAGE" ] || { echo "ERROR: invalid SIBLING_DIR"; exit 1; }; \
			$(MANIFEST_GUARD_TOOLS); node scripts/ci/publishable-manifests.mjs sibling-plan --slug "$$PACKAGE" --out /siblings/plan.txt'

publishable-sibling-collect: ## Internal: verify sibling pack receipts and write SIBLING_DIR/receipts.json
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR)/scripts/ci/publishable-manifests.mjs:/probe/publishable-manifests.mjs:ro" \
		-v "$(abspath $(SIBLING_DIR)):/siblings" $(MANIFEST_GUARD_RUN_IMAGE) node /probe/publishable-manifests.mjs sibling-collect --dir /siblings

.PHONY: publishable-manifests-inventory
publishable-manifests-inventory: ## Internal step of check-publishable-manifests: classify packages, audit WARN snapshots
	@mkdir -p "$(MANIFEST_REPORT_DIR)"
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache $(MANIFEST_GUARD_ENV) \
		-e CI_PACKAGE_CANDIDATES="$(if $(CI_PACKAGE_CANDIDATES),/workspace/$(CI_PACKAGE_CANDIDATES))" -e CANDIDATE_NODE_IMAGE="$(LLM_MESH_NODE_IMAGE)" \
		-v "$(CURDIR):/workspace" -v "$(abspath $(MANIFEST_REPORT_DIR)):/reports" -w /workspace $(MANIFEST_GUARD_IMAGE) \
		sh -lc 'set -eu; export CANDIDATE_NPM_VERSION="$$(npm --version)"; $(MANIFEST_GUARD_TOOLS); node scripts/ci/publishable-manifests.mjs inventory --report-dir /reports'

test-publishable-manifests: ## Run publishable manifest guard fixture tests in Docker
	@$(if $(filter test-e2-int test-mem-batch1 test-mem-e11 test-llm-judge,$(ENV)),$(CM_RUN),docker run --rm) -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace:ro" -w /workspace $(if $(filter test-e2-int test-mem-batch1 test-mem-e11 test-llm-judge,$(ENV)),$(CM_RUN_IMAGE),$(MANIFEST_GUARD_IMAGE)) \
		sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund semver@7.7.2 yaml@2.8.1 >/dev/null; export MANIFEST_GUARD_TOOL_DIR="$$tool_dir" CI_EXPECTED_TOOL_DIR="$$tool_dir"; node --test $(or $(SCOPE),scripts/ci/publishable-manifests.test.mjs scripts/ci/publishable-classification.test.mjs scripts/ci/publishable-pack.test.mjs scripts/ci/publishable-ci-wiring.test.mjs scripts/ci/cluster-mesh-publish-decision.test.mjs scripts/ci/eradicated-packages.test.mjs scripts/ci/oauth-service-client-job.test.mjs scripts/ci/oauth-register-client-job.test.mjs scripts/ci/oauth-remote-job.test.mjs scripts/ci/cm-account-approve-job.test.mjs scripts/ci/cors-deploy-config.test.mjs)'

.PHONY: check-eradicated-packages
check-eradicated-packages: ## Fail if cli, build-cli or focus return as sentropic workspace packages (owned by h2a)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) node scripts/ci/eradicated-packages.mjs

# BR10-EX1 (BRSJ-EX1): zero-Python guard checking Python files (names) across tracked + untracked files.
.PHONY: check-no-python
check-no-python: ## Fail on Python files (names) outside scripts/no-python-allowlist.json (SJ-0s)
	@set -eu; inv="$$(mktemp -d)"; trap 'rm -rf "$$inv"' EXIT; \
	git ls-files --cached -z > "$$inv/tracked.z"; \
	git ls-files --others --exclude-standard -z > "$$inv/untracked.z"; \
	docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e NO_PYTHON_TRACKED_FILE=/inv/tracked.z -e NO_PYTHON_UNTRACKED_FILE=/inv/untracked.z -v "$(CURDIR):/workspace:ro" -v "$$inv:/inv:ro" -w /workspace $(LLM_MESH_NODE_IMAGE) sh -ec 'node --test scripts/check-no-python.test.mjs && node scripts/check-no-python.mjs'

.PHONY: check-base-images
check-base-images: ## Fail on tag-only Dockerfile base refs, conflicting digests, or non-allowlisted non-rhanka FROM
	@set -eu; files="$$(git ls-files '*Dockerfile*')"; \
	docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e BASE_IMAGES_DOCKERFILES="$$files" -v "$(CURDIR):/workspace:ro" -w /workspace $(LLM_MESH_NODE_IMAGE) sh -ec 'node --test scripts/ci/check-base-images.test.mjs && node scripts/ci/check-base-images.mjs'

# BR76-EX2 — CI capacity metrics entry points (plan/62-BRANCH_chore-ci-capacity-metrics.md).
.PHONY: ci-run-metrics ci-expected-results ci-expected-manifest test-ci-run-metrics test-ci-expected-results
CI_METRICS_DIR ?= tmp/ci-capacity
CI_EXPECTED_TOOLS = tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund yaml@2.8.1 >/dev/null; export CI_EXPECTED_TOOL_DIR="$$tool_dir"
# BR77-EX2: check per-run dispatch shape; measured timing is a separate proof.
.PHONY: ci-capacity-policy
ci-capacity-policy: ## Check independent dispatch and matrix widths (account admission requires live evidence)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) sh -ec '$(CI_EXPECTED_TOOLS); node scripts/ci/ci-expected-results.mjs --workflow-file .github/workflows/ci.yml --capacity-policy $(if $(filter 1,$(CI_REQUIRE_CAPACITY_PROOF)),--require-proof) $(foreach file,$(CI_POLICY_RUN_FILES),--proof-file $(file))'
CI_RUN_ATTEMPT ?= 1
CI_CAPACITY_REF ?= $(shell git branch --show-current)
.PHONY: ci-capacity-dispatch ci-capacity-runs ci-capacity-status
ci-capacity-dispatch: ## Dispatch this branch's package publication dry-run (never main)
	@test -n "$(CI_CAPACITY_REF)" && test "$(CI_CAPACITY_REF)" != main
	@gh workflow run ci.yml --repo rhanka/sentropic --ref "$(CI_CAPACITY_REF)" -f bootstrap_publish_target=none -f capacity_publish_dry_run=true
ci-capacity-runs: ## List identified policy runs on the qualification branch
	@gh run list --repo rhanka/sentropic --workflow ci.yml --branch "$(CI_CAPACITY_REF)" --limit 5 --json databaseId,event,headSha,status,conclusion,createdAt,updatedAt,url
ci-capacity-status: ## Inspect CI_RUN_ID without cancelling or retrying any job
	@printf '%s\n' '$(CI_RUN_ID)' | awk '!/^[1-9][0-9]*$$/ { bad=1 } END { exit bad }'
	@gh run view $(CI_RUN_ID) --repo rhanka/sentropic --json databaseId,event,headSha,status,conclusion,createdAt,updatedAt,url,jobs --jq '{databaseId,event,headSha,status,conclusion,createdAt,updatedAt,url,pendingOrFailed: [.jobs[] | select(.conclusion != "success" and .conclusion != "skipped") | {databaseId,name,status,conclusion,startedAt,completedAt}]}'
.PHONY: ci-capacity-publish-dry-run
ci-capacity-publish-dry-run: ## Exercise a publisher's real guarded pack without registry writes
	@case '$(PACKAGE)' in llm-mesh|llm-gateway|cluster-mesh|chat-ui|cited-source-viewer|cowork-bridge|cowork-desktop|oauth-verify|mcp-auth|mcp-platform|connector-host|skills|artifacts|auth-hono|auth-client|auth-ui|contracts|events|chat-core|chat-server|comments|flow|harness|local-scheduler) ;; *) echo 'Invalid dry-run package'; exit 1;; esac
	@$(MAKE) --no-print-directory pack-$(PACKAGE) MANIFEST_REPORT_DIR=tmp/ci-capacity/publish-$(PACKAGE) ENV=$(ENV)
	@jq -n --arg package '$(PACKAGE)' --arg run "$$GITHUB_RUN_ID" --arg sha "$$GITHUB_SHA" '{package: $$package, runId: $$run, headSha: $$sha, mode: "guarded-pack-no-publication", completed: true}' | tee tmp/ci-capacity/publish-$(PACKAGE)/dry-run.json
CI_EXPECTED_ATTEMPT ?= $(CI_RUN_ATTEMPT)
CI_CAPTURE_DIR ?= tmp/ci-capacity/$(CI_RUN_ID)-$(CI_RUN_ATTEMPT)
.PHONY: ci-capacity-capture
ci-capacity-capture: ## Capture identified completed run/attempt CI_RUN_ID=<id> and emit BR-76-format metrics
	@printf '%s\n' '$(CI_RUN_ID)' '$(CI_RUN_ATTEMPT)' '$(CI_EXPECTED_ATTEMPT)' | awk '!/^[1-9][0-9]*$$/ { bad=1 } END { exit bad }'
	@mkdir -p "$(CI_CAPTURE_DIR)"
	@gh api repos/rhanka/sentropic/actions/runs/$(CI_RUN_ID)/attempts/$(CI_RUN_ATTEMPT) > "$(CI_CAPTURE_DIR)/run.json"
	@gh api --paginate 'repos/rhanka/sentropic/actions/runs/$(CI_RUN_ID)/attempts/$(CI_RUN_ATTEMPT)/jobs?per_page=100' > "$(CI_CAPTURE_DIR)/job-pages.json"
	@jq -s '[.[].jobs[]]' "$(CI_CAPTURE_DIR)/job-pages.json" > "$(CI_CAPTURE_DIR)/jobs.json"
	@gh api "repos/rhanka/sentropic/contents/.github/workflows/ci.yml?ref=$$(jq -r .head_sha '$(CI_CAPTURE_DIR)/run.json')" --jq .content | base64 -d > "$(CI_CAPTURE_DIR)/workflow.yml"
	@rm -f "$(CI_CAPTURE_DIR)/expected.json"
	@gh run download $(CI_RUN_ID) --name ci-expected-$(CI_RUN_ID)-$(CI_EXPECTED_ATTEMPT) --dir "$(CI_CAPTURE_DIR)"
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace:ro" -v "$(abspath $(CI_CAPTURE_DIR)):/receipts" -w /workspace $(MANIFEST_GUARD_IMAGE) sh -ec '$(CI_EXPECTED_TOOLS); node scripts/ci/ci-expected-results.mjs --workflow-file /receipts/workflow.yml --capture-dir /receipts'
	@$(MAKE) --no-print-directory ci-run-metrics RUN_FILE=$(CI_CAPTURE_DIR)/capture.json ENV=$(ENV) > "$(CI_CAPTURE_DIR)/metrics.json"
	@echo "Capacity receipts: $(CI_CAPTURE_DIR)/metrics.json"
ci-expected-manifest: ## Retain the selected workflow/member manifest before dispatch (BR76-EX2)
	@mkdir -p "$(CI_METRICS_DIR)"
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e CI_SELECTION_CONTEXT -v "$(CURDIR):/workspace:ro" -v "$(abspath $(CI_METRICS_DIR)):/receipts" -w /workspace $(MANIFEST_GUARD_IMAGE) sh -ec '$(CI_EXPECTED_TOOLS); node scripts/ci/ci-expected-results.mjs --workflow-file .github/workflows/ci.yml --manifest-file /receipts/expected.json'
	@if [ -n "$$GITHUB_OUTPUT" ]; then printf 'attempt=%s\n' "$$GITHUB_RUN_ATTEMPT" >> "$$GITHUB_OUTPUT"; fi
ci-run-metrics: ## Summarize one captured CI run file RUN_FILE=<path> (BR76-EX2)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) node scripts/ci/ci-run-metrics.mjs $(if $(RUN_FILE),--run-file $(RUN_FILE),--help) $(foreach file,$(CI_COMPETING_FILES),--competing-file $(file))
ci-expected-results: ## Evaluate expected vs executed results EXPECTED_FILE=<json> EXECUTED_FILE=<json> (BR76-EX2)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e CI_GATE_NEEDS -v "$(CURDIR):/workspace:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) node scripts/ci/ci-expected-results.mjs $(if $(EXPECTED_FILE),--expected-file $(EXPECTED_FILE),--help) $(if $(EXECUTED_FILE),--executed-file $(EXECUTED_FILE),)
test-ci-run-metrics: ## Run ci-run-metrics fixture tests in Docker (BR76-EX2)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) node --test scripts/ci/ci-run-metrics.test.mjs

# BR84-EX2: read-only GitHub capture; no workflow retry, cancellation or publication.
CI_PROOF_DIR ?= tmp/ci-performance
CI_PROOF_REF ?= $(shell git branch --show-current)
CI_PROOF_INPUT ?= spec/ci-cd-ten-minutes/runs.json
.PHONY: ci-performance-capture ci-performance-report test-ci-performance-report ci-performance-dispatch
.PHONY: ci-performance-receipt ci-performance-retain
ci-performance-receipt: ## Read the original workflow-SHA receipt for an already captured run
	@mkdir -p "$(CI_PROOF_DIR)/$(CI_RUN_ID)-$(CI_RUN_ATTEMPT)/capacity"
	@gh run download $(CI_RUN_ID) --repo rhanka/sentropic --name ci-capacity-$(CI_RUN_ID)-$(CI_RUN_ATTEMPT) --dir "$(CI_PROOF_DIR)/$(CI_RUN_ID)-$(CI_RUN_ATTEMPT)/capacity"
ci-performance-retain: ## Retain sanitized API captures as the versioned report input
	@mkdir -p spec/ci-cd-ten-minutes
	@docker run --rm --pull=never -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) node scripts/ci/ci-performance-report.mjs --collect $(CI_PROOF_DIR) > "$(CI_PROOF_INPUT).new"
	@mv "$(CI_PROOF_INPUT).new" "$(CI_PROOF_INPUT)"
ci-performance-capture: ## Capture one exact attempt, expanded jobs and dispatch manifest via gh API
	@printf '%s\n' '$(CI_RUN_ID)' '$(CI_RUN_ATTEMPT)' | awk '!/^[1-9][0-9]*$$/ { bad=1 } END { exit bad }'
	@mkdir -p "$(CI_PROOF_DIR)/$(CI_RUN_ID)-$(CI_RUN_ATTEMPT)"
	@gh api repos/rhanka/sentropic/actions/runs/$(CI_RUN_ID)/attempts/$(CI_RUN_ATTEMPT) > "$(CI_PROOF_DIR)/$(CI_RUN_ID)-$(CI_RUN_ATTEMPT)/run.json"
	@gh api --paginate 'repos/rhanka/sentropic/actions/runs/$(CI_RUN_ID)/attempts/$(CI_RUN_ATTEMPT)/jobs?per_page=100' | jq -s '[.[].jobs[]]' > "$(CI_PROOF_DIR)/$(CI_RUN_ID)-$(CI_RUN_ATTEMPT)/jobs.json"
	@gh api 'repos/rhanka/sentropic/actions/runs/$(CI_RUN_ID)/artifacts?per_page=100' > "$(CI_PROOF_DIR)/$(CI_RUN_ID)-$(CI_RUN_ATTEMPT)/artifacts.json"
	@test -f "$(CI_PROOF_DIR)/$(CI_RUN_ID)-$(CI_RUN_ATTEMPT)/expected.json" || gh run download $(CI_RUN_ID) --repo rhanka/sentropic --name ci-expected-$(CI_RUN_ID)-$(CI_RUN_ATTEMPT) --dir "$(CI_PROOF_DIR)/$(CI_RUN_ID)-$(CI_RUN_ATTEMPT)" || \
		printf '%s\n' '{"status":"missing","reason":"dispatch artifact unavailable"}' > "$(CI_PROOF_DIR)/$(CI_RUN_ID)-$(CI_RUN_ATTEMPT)/missing-manifest.json"
	@jq -n --arg capturedAt "$$(date -u +%Y-%m-%dT%H:%M:%SZ)" --slurpfile run "$(CI_PROOF_DIR)/$(CI_RUN_ID)-$(CI_RUN_ATTEMPT)/run.json" --slurpfile jobs "$(CI_PROOF_DIR)/$(CI_RUN_ID)-$(CI_RUN_ATTEMPT)/jobs.json" '{capturedAt:$$capturedAt,run:$$run[0],jobs:$$jobs[0]}' > "$(CI_PROOF_DIR)/$(CI_RUN_ID)-$(CI_RUN_ATTEMPT)/capture.json"
ci-performance-dispatch: ## Qualify the wagon through CI without opening a PR or publishing a release
	@test -n "$(CI_PROOF_REF)" && test "$(CI_PROOF_REF)" != main
	@gh workflow run ci.yml --repo rhanka/sentropic --ref "$(CI_PROOF_REF)" -f bootstrap_publish_target=none
ci-performance-report: ## Report retained real-run measurements; REQUIRE_PROOF=1 rejects missing/breached acceptance
	@docker run --rm --pull=never -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) node scripts/ci/ci-performance-report.mjs --input $(CI_PROOF_INPUT) $(if $(filter 1,$(REQUIRE_PROOF)),--require-proof) $(if $(filter 1,$(CI_PROOF_JSON)),--json)
test-ci-performance-report: ## Reject incomplete, failed, rerun and undersampled performance claims
	@docker run --rm --pull=never -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) sh -ec '$(CI_EXPECTED_TOOLS); node --test scripts/ci/ci-performance-report.test.mjs'
# BR84-EX2: dossier dependencies stay in a lane-owned volume, never host node_modules.
CI_DOSSIER = spec/ci-cd-ten-minutes/dossier
CI_DOSSIER_NODE = ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd
CI_DOSSIER_BROWSER_IMAGE ?= mcr.microsoft.com/playwright:v1.63.0-noble@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27
CI_DOSSIER_PULL ?= never
CI_DOSSIER_MOUNTS = -v "$(CURDIR):/workspace" -v "$(ENV)-ci-dossier-deps:/workspace/$(CI_DOSSIER)/node_modules" -w /workspace/$(CI_DOSSIER)
CI_DOSSIER_RUN = docker run --rm --pull=$(CI_DOSSIER_PULL) -u "$$(id -u):$$(id -g)" -e HOME=/tmp $(CI_DOSSIER_MOUNTS) $(CI_DOSSIER_NODE)
.PHONY: ci-dossier-tools build-ci-dossier test-ci-dossier clean-ci-dossier
ci-dossier-tools: ci-test-env
	@docker run --rm --pull=$(CI_DOSSIER_PULL) -u 0:0 -v "$(ENV)-ci-dossier-deps:/deps" $(CI_DOSSIER_NODE) chown "$$(id -u):$$(id -g)" /deps
	@$(CI_DOSSIER_RUN) npm ci --ignore-scripts --no-audit --no-fund
	@$(CI_DOSSIER_RUN) sh -ec 'mkdir -p node_modules/.ci-diagram-source; tar -xzf vendor/diagram-source.tgz -C node_modules/.ci-diagram-source; node scripts/contract-evidence.mjs'
build-ci-dossier: ci-dossier-tools ## Typecheck, lint and build the portable measured dossier
	@$(CI_DOSSIER_RUN) npm run check
	@$(CI_DOSSIER_RUN) npm run lint
	@$(CI_DOSSIER_RUN) npm run build
test-ci-dossier: build-ci-dossier ## Qualify graph calculation and controls in the exported portable artifact
	@$(CI_DOSSIER_RUN) npm test
	@docker run --rm --pull=$(CI_DOSSIER_PULL) -u "$$(id -u):$$(id -g)" -e HOME=/tmp $(CI_DOSSIER_MOUNTS) $(CI_DOSSIER_BROWSER_IMAGE) node node_modules/@playwright/test/cli.js test
clean-ci-dossier: ci-test-env ## Remove only this lane's dossier dependency volume
	@docker volume rm $(ENV)-ci-dossier-deps

test-ci-expected-results: ## Run ci-expected-results fixture tests in Docker (BR76-EX2)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) sh -ec '$(CI_EXPECTED_TOOLS); node --test scripts/ci/ci-expected-results.test.mjs'

.PHONY: test-ci-dag
include scripts/ci/ci-static.mk

.PHONY: test-instance test-instance-render test-instance-image
test-instance test-instance-render: ci-test-env $(if $(CI),,build-api-tool-image)
	@docker run --rm --pull=never --user node -w /workspace \
		-v "$(CURDIR)/apps/instance:/source:ro" --tmpfs /workspace/apps/instance:mode=1777 \
		-v "$(CURDIR)/packages/pages:/workspace/packages/pages:ro" \
		-v "$(CURDIR)/packages/remote:/workspace/packages/remote:ro" \
		-v "$(CURDIR)/packages/artifacts/nginx:/workspace/packages/artifacts/nginx:ro" \
		$(API_TOOL_IMAGE) sh -ec 'cp -R /source/* apps/instance/; node --import ./apps/instance/preload.mjs --test $(if $(filter test-instance,$@),apps/instance/*.test.ts) apps/instance/deploy/*.test.mjs'

test-instance-image: ci-test-env
	@image="$(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION)"; \
		test "$$(docker image inspect --format '{{json .Config.Cmd}}' "$$image")" = '["node","dist/index.js"]' && \
		docker run --rm -i --pull=never --network none --user 1000:1000 --read-only \
			"$$image" node --input-type=module < scripts/instance/check-image.mjs

.PHONY: test-instance-pages-limits
test-instance-pages-limits: ## Qualify the Pages relay and worker at production limits
	@sh scripts/instance/pages-limits.sh "$(or $(IMAGE),$(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION))" "$(ENV)"

test-ci-dag: ## Qualify artifact dispatch, complete verdict and rollback (BR79-EX2)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) sh -ec '$(CI_EXPECTED_TOOLS); node --test scripts/ci/ci-dag.test.mjs'

# BR83-EX2 — consumer contract entry points (plan/69-BRANCH_feat-ci-consumer-contracts.md).
# Classify change kinds, select consumer validations, and verify installed tuples
# in the manifest guard image; retain the version-bump and image hash/filter guards.
.PHONY: test-ci-compatibility test-ci-consumer-contracts test-ci-installed-tuple
test-ci-compatibility: ## Qualify change-kind classification for consumer selection (BR83-EX2)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) \
		sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund semver@7.7.2 >/dev/null; export MANIFEST_GUARD_TOOL_DIR="$$tool_dir"; node --test $(or $(SCOPE),scripts/ci/compatibility-classifier.test.mjs)'
test-ci-consumer-contracts: ## Qualify consumer-boundary selection over qualified candidates (BR83-EX2)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) \
		sh -lc 'set -eu; $(MANIFEST_GUARD_TOOLS); node --test $(or $(SCOPE),scripts/ci/consumer-contracts.test.mjs)'
test-ci-installed-tuple: ## Qualify immutable installed tuples and Docker inputs (BR83-EX2)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) \
		sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund semver@7.7.2 >/dev/null; export MANIFEST_GUARD_TOOL_DIR="$$tool_dir"; node --test $(or $(SCOPE),scripts/ci/installed-tuple.test.mjs)'
.PHONY: test-idp-candidate
test-idp-candidate: prepare-node-workspace ## Run the IdP cluster-candidate contract on the isolated workspace (BR83-EX2)
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e CANDIDATE_TARBALL="$(CANDIDATE_TARBALL)" -e CLUSTER_CANDIDATE_TARBALL="$(CLUSTER_CANDIDATE_TARBALL)" -w /workspace api sh -lc 'npx --no-install vitest run $(or $(SCOPE),apps/auth-idp/tests/cluster-candidate.test.ts) --environment node --root /workspace'
.PHONY: consumer-contracts-verify
export VERIFY_CHANGES_JSON ?= {}
export VERIFY_CANDIDATES_JSON ?= []
consumer-contracts-verify: ## Verify the live workflow selects every required consumer for VERIFY_BASE..VERIFY_HEAD (BR83-EX2)
	@test -n "$(VERIFY_BASE)" && test -n "$(VERIFY_HEAD)"
	@rm -rf tmp/consumer-verify && mkdir -p tmp/consumer-verify/base
	@git ls-tree -r --name-only $(VERIFY_BASE) | grep -E '^(api|ui|apps/auth-idp|apps/llm-gateway)/package\.json$$|^package-lock\.json$$|^(api|ui)/Dockerfile$$|^packages/[^/]+/package\.json$$' > tmp/consumer-verify/wanted.txt
	@test -s tmp/consumer-verify/wanted.txt
	@git archive $(VERIFY_BASE) `cat tmp/consumer-verify/wanted.txt` | tar -x -C tmp/consumer-verify/base
	@git diff --name-only --no-renames $(VERIFY_BASE) $(VERIFY_HEAD) | node -e 'let s="";process.stdin.on("data",(c)=>s+=c).on("end",()=>console.log(JSON.stringify(s.split("\n").map((l)=>l.trim()).filter(Boolean))))' > tmp/consumer-verify/files.json
	@node -e 'const fs=require("node:fs");const base="tmp/consumer-verify/base";const read=(f)=>{try{return JSON.parse(fs.readFileSync(f,"utf8"))}catch{return null}};const boundaries=read("scripts/ci/consumer-boundaries.json");const entries=[];for(const c of boundaries.components){const dir=c.kind==="app"?({"api":"api","ui":"ui","auth-idp":"apps/auth-idp","llm-gateway":"apps/llm-gateway"}[c.slug]):`packages/$${c.slug}`;if(!dir)continue;entries.push({slug:c.slug,scope:c.kind,published:read(`$${base}/$${dir}/package.json`),candidate:read(`$${dir}/package.json`)});}console.log(JSON.stringify(entries));' > tmp/consumer-verify/packages.json
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -e VERIFY_CHANGES_JSON -e VERIFY_EVENT='$(or $(VERIFY_EVENT),pull_request)' -e VERIFY_REF='$(VERIFY_REF)' -e VERIFY_EXPECT_OMISSION='$(or $(VERIFY_EXPECT_OMISSION),false)' -e VERIFY_CANDIDATES_JSON -v "$(CURDIR):/workspace:ro" -v "$(CURDIR)/tmp/consumer-verify:/verify" -w /workspace $(MANIFEST_GUARD_IMAGE) \
		sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund semver@7.7.2 yaml@2.8.1 >/dev/null; export MANIFEST_GUARD_TOOL_DIR="$$tool_dir" CI_EXPECTED_TOOL_DIR="$$tool_dir"; node scripts/ci/installed-tuple.mjs --tuple --root /workspace --app api --candidates "$${VERIFY_CANDIDATES_JSON:-[]}" > /verify/head-api.json; node scripts/ci/installed-tuple.mjs --tuple --root /workspace --app ui --candidates "$${VERIFY_CANDIDATES_JSON:-[]}" > /verify/head-ui.json; node scripts/ci/installed-tuple.mjs --tuple --root /verify/base --app api --candidates "$${VERIFY_CANDIDATES_JSON:-[]}" > /verify/base-api.json; node scripts/ci/installed-tuple.mjs --tuple --root /verify/base --app ui --candidates "$${VERIFY_CANDIDATES_JSON:-[]}" > /verify/base-ui.json; node -e '\''const fs=require("node:fs");const j=(f)=>JSON.parse(fs.readFileSync(f,"utf8"));console.log(JSON.stringify({before:{api:j("/verify/base-api.json"),ui:j("/verify/base-ui.json")},after:{api:j("/verify/head-api.json"),ui:j("/verify/head-ui.json")}}))'\'' > /verify/tuples.json; node scripts/ci/consumer-contracts.mjs --verify --files-file /verify/files.json --packages-file /verify/packages.json --tuples-file /verify/tuples.json'

.PHONY: ci-security-join
ci-security-join: ## Reject missing, failed or unexpectedly skipped scan lanes
	@docker run --rm -u "$$(id -u):$$(id -g)" -e CI_SECURITY_NEEDS -e CI_SECURITY_CATEGORY -v "$(CURDIR):/workspace:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) node scripts/ci/ci-dag.mjs --security-join

.PHONY: ci-dag-receipt
ci-dag-receipt: ## Emit identified runtime readiness from a completed capture
	@test -n "$(RUN_FILE)"
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) node scripts/ci/ci-dag.mjs --readiness $(RUN_FILE)


.PHONY: typecheck
.NOTPARALLEL: typecheck
typecheck: prepare-node-workspace typecheck-ui typecheck-api ## Run all type checks

.PHONY: typecheck-ui
typecheck-ui: build-chat-core up-ui ## Run UI type checks
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -T ui npm run check
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -T ui sh -lc 'chown -R '"$$(id -u):$$(id -g)"' /workspace/ui/node_modules/.vite 2>/dev/null || true'

.PHONY: typecheck-api
typecheck-api: prepare-node-workspace ## Run API type checks
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps api npm run typecheck

.PHONY: typecheck-llm-mesh
typecheck-llm-mesh: ## Run @sentropic/llm-mesh type checks
	@docker run --rm $(DOCKER_RUN_USER) -v "$(CURDIR):/workspace" -w /workspace/packages/llm-mesh $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'

# P8c: the generated eslint config carries one narrow override for the verbatim
# h2a subtree (cluster-mesh src/workstation/local/h2a/** only): prefer-const,
# no-unused-expressions and no-this-alias are off there because the copied
# files (incl. generated minified bpmn-port.js) are kept byte-close to h2a.
# Removal condition: delete the override once the subtree is re-synced from a
# lint-clean h2a source (or the verbatim subtree is deleted/rewritten), then
# prove lint-cluster-mesh green without it. No rule is relaxed elsewhere.
.PHONY: lint-llm-mesh lint-llm-gateway lint-cluster-mesh
lint-llm-mesh lint-llm-gateway lint-cluster-mesh: lint-%: ## Lint a root-owned mesh/gateway package
	@$(if $(filter test-e2-int test-mem-batch1 test-mem-e11 test-mem-e11b test-mem-release test-memory-mcp,$(ENV)),$(CM_RUN),docker run --rm) -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" \
		-w /workspace/packages/$* $(if $(filter test-e2-int test-mem-batch1 test-mem-e11 test-mem-e11b test-mem-release test-memory-mcp,$(ENV)),$(CM_RUN_IMAGE),$(LLM_MESH_NODE_IMAGE)) sh -lc 'set -eu; \
		tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" \
			--no-save --no-audit --no-fund eslint@10.0.2 typescript-eslint@8.56.1 >/dev/null; \
		printf "%s\n" "import tseslint from '\''typescript-eslint'\'';" \
			"export default tseslint.config(...tseslint.configs.recommended, { rules: { '\''@typescript-eslint/no-empty-object-type'\'': '\''off'\'', '\''@typescript-eslint/no-explicit-any'\'': '\''off'\'', '\''@typescript-eslint/no-unused-vars'\'': '\''off'\'' } }, { files: ['\''**/src/workstation/local/h2a/**'\''], rules: { '\''prefer-const'\'': '\''off'\'', '\''@typescript-eslint/no-unused-expressions'\'': '\''off'\'', '\''@typescript-eslint/no-this-alias'\'': '\''off'\'' } });" \
			> "$$tool_dir/eslint.config.mjs"; \
		"$$tool_dir/node_modules/.bin/eslint" --config "$$tool_dir/eslint.config.mjs" src tests'

.PHONY: typecheck-cluster-mesh test-cluster-mesh build-cluster-mesh pack-cluster-mesh publish-cluster-mesh publish-cluster-mesh-token
# BRE-EX1: provider leaves need the optional peers' dists at dev time; link them inside the container and remove the links on
# exit, interrupt or termination (INT/TERM exit through the EXIT trap; `docker run --init` forwards signals to the shell).
CLUSTER_MESH_PEER_TOOLS := hono@4.13.17 jose@5.10.0 zod@4.6.7 @hono/zod-validator@0.7.5 @simplewebauthn/server@13.2.2 semver@7.7.2 @sentropic/engram@0.38.0 @sentropic/engram-live@0.2.0-pre.1 engram-substrate-receipt@npm:@sentropic/engram@0.21.3
typecheck-cluster-mesh: ## Run self-contained cold @sentropic/cluster-mesh type checks
	@$(MAKE) cluster-mesh-workspace CM_ACTION=typecheck ENV=$(ENV)

test-cluster-mesh: ## Run @sentropic/cluster-mesh tests in a disposable workspace
	@$(MAKE) cluster-mesh-workspace CM_ACTION=test ENV=$(ENV)

build-cluster-mesh: ## Build @sentropic/cluster-mesh without persistent dependencies
	@$(MAKE) cluster-mesh-workspace CM_ACTION=build ENV=$(ENV)

.PHONY: cluster-mesh-workspace
# BR80-EX2: one immutable preparation, copied into fresh container storage per lane.
CI_PACKAGE_CANDIDATES ?=
.PHONY: ci-package-candidate
ci-package-candidate:
	@$(MAKE) cluster-mesh-workspace CM_ACTION=candidate CI_PACKAGE_CANDIDATES=tmp/ci-package-candidates ENV=$(ENV)
.PHONY: ci-package-verify
ci-package-verify:
	@test -n "$(CI_PACKAGE_CANDIDATES)"
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp $(MANIFEST_GUARD_ENV) \
		-e CANDIDATE_NODE_IMAGE="$(LLM_MESH_NODE_IMAGE)" -v "$(CURDIR):/workspace:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) \
		sh -ec 'export CANDIDATE_NPM_VERSION="$$(npm --version)"; $(MANIFEST_GUARD_TOOLS); node scripts/ci/package-candidate.mjs verify "$(CI_PACKAGE_CANDIDATES)" cluster-mesh; $(if $(TARBALL),node scripts/ci/package-candidate.mjs verify-primary "$(CI_PACKAGE_CANDIDATES)" "$(TARBALL)",true)'
.PHONY: ci-package-qualification
ci-package-qualification: ci-package-verify
	@case "$(PACKAGE_LANE)" in \
	  source) $(MAKE) -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-storage-deps-audit cluster-mesh-comments-deps-audit lint-cluster-mesh typecheck-cluster-mesh ENV=$(ENV) ;; \
	  unit-1|unit-2) $(MAKE) cluster-mesh-workspace CM_ACTION=$(PACKAGE_LANE) ENV=$(ENV) ;; \
	  bash-release) $(MAKE) cluster-mesh-workspace CM_ACTION=bash-release ENV=$(ENV) ;; \
	  postgres) $(MAKE) -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-test ENV=$(ENV) && \
	    $(MAKE) -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-test SCOPE=tests/feedbacks-conformance.spec.ts ENV=$(ENV) && \
	    $(MAKE) -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-test SCOPE=tests/domains- ENV=$(ENV) && \
	    $(MAKE) -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-test SCOPE=tests/security- ENV=$(ENV) ;; \
	  comments) $(MAKE) -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-comments-test ENV=$(ENV) ;; \
	  crash) $(MAKE) -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-crash-test ENV=$(ENV) ;; \
	  stateful) $(MAKE) cluster-mesh-workspace CM_ACTION=stateful-consumer ENV=$(ENV) ;; \
	  lazy) $(MAKE) -f packages/cluster-mesh/packaging.mk test-lazy-package SIBLING_ARCHIVES_FILE=tmp/ci-manifest-guard/siblings/cluster-mesh/receipts.json ENV=$(ENV) ;; \
	  installed|major|install) \
	    tarball="$$(find "$(CI_PACKAGE_CANDIDATES)/cluster-mesh" -name '*.tgz')"; \
	    case "$(PACKAGE_LANE)" in \
	      installed) target=cluster-mesh-comments-installed ;; \
	      major) target=cluster-mesh-pg-major-upgrade ;; \
	      install) exec $(MAKE) qualify-published-install TARBALL="$$tarball" SIBLING_ARCHIVES_FILE=tmp/ci-manifest-guard/siblings/cluster-mesh/receipts.json PEERS=@sentropic/llm-mesh@0.38.26,@sentropic/llm-gateway@0.26.7,@sentropic/mcp-auth@0.2.1,@sentropic/auth-hono@0.17.0,@sentropic/artifacts@0.2.0,jose@5.10.0,@sentropic/comments@0.3.1,@sentropic/engram@0.38.0,@sentropic/auth-ui@0.9.0,@sentropic/design-system-svelte@0.34.75,@sentropic/chat-core@0.3.7 REPORT_DIR=tmp/ci-manifest-guard/qualify-cluster-mesh ENV=$(ENV) ;; \
	    esac; \
	    $(MAKE) -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk "$$target" CM_COMMENTS_TARBALL="$$tarball" SIBLING_ARCHIVES_FILE=tmp/ci-manifest-guard/siblings/cluster-mesh/receipts.json CM_COMMENTS_REPORT=tmp/ci-manifest-guard/qualify-cluster-mesh/$(PACKAGE_LANE) ENV=$(ENV) ;; \
	  *) echo 'Unknown package qualification lane' >&2; exit 1 ;; \
	esac
cluster-mesh-workspace:
	@$(CM_RUN) -u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp -e CM_ACTION="$(CM_ACTION)" -e CM_PEER_TOOLS="$(CLUSTER_MESH_PEER_TOOLS)" \
		-e CM_SCOPE="$(patsubst packages/cluster-mesh/%,%,$(SCOPE))" \
		-e CM_PG_URL="$(CM_PG_URL)" -e CM_PG_CRASH_PHASE="$(CM_PG_CRASH_PHASE)" \
		-e CI_PACKAGE_CANDIDATES="$(if $(CI_PACKAGE_CANDIDATES),/source/$(CI_PACKAGE_CANDIDATES))" \
		-e CANDIDATE_NODE_IMAGE="$(LLM_MESH_NODE_IMAGE)" $(MANIFEST_GUARD_ENV) \
		-v "$(CURDIR):/source" $(CM_RUN_IMAGE) \
		sh /source/$(if $(filter unit-1 unit-2,$(CM_ACTION)),scripts/ci/cluster-unit.sh,packages/cluster-mesh/tests/storage/cold-workspace.sh)

# BR-E2-EX1: qualification only; all containers belong to the disposable Compose project.
E2_LOCK ?= /home/antoinefa/.cache-tmp/sentropic-docker.lock
E2_RECEIPTS ?= tmp/engram-e2-receipts
.PHONY: engram-e2-qualify engram-e2-lane engram-e2-stable-publish-guard
engram-e2-qualify: ## Qualify an exact E2 topic head and retain per-lane receipts
	@test -n "$(filter test-e2-int test-mem-batch1 test-mem-e11 test-mem-e11b test-mem-release,$(ENV))"
	@mkdir -p "$(E2_RECEIPTS)" "$$(dirname "$(E2_LOCK)")"
	@set -eu; base="$${E2_BASE_SHA:-origin/main}"; head="$$(git rev-parse HEAD)"; \
		{ date -u +%FT%TZ; printf 'head=%s\nbase=%s\nmerge-base=%s\n' "$$head" "$$(git rev-parse "$$base")" "$$(git merge-base "$$base" "$$head")"; \
		printf 'pr=%s\nrun=%s/actions/runs/%s\njob=%s\n' "$${E2_PR_URL:-local}" "$${GITHUB_SERVER_URL:-https://github.com}/$${GITHUB_REPOSITORY:-rhanka/sentropic}" "$${GITHUB_RUN_ID:-local}" "$${GITHUB_JOB:-local}"; \
		git status --porcelain; git ls-files -u; \
		sha256sum BRANCH.md Makefile .github/workflows/ci.yml packages/cluster-mesh/package.json package-lock.json; \
		git ls-files '*package-lock.json' | xargs sha256sum; \
		} > "$(E2_RECEIPTS)/context.txt"
	@set -eu; for lane in mechanical wiring build typecheck lint memory stage-b common grants postgres; do \
		flock "$(E2_LOCK)" $(MAKE) engram-e2-lane E2_LANE="$$lane" ENV=$(ENV); \
		done

engram-e2-lane: ## Run one lane under the caller's shared Docker lock
	@test -n "$(filter test-e2-int test-mem-batch1 test-mem-e11 test-mem-e11b test-mem-release,$(ENV))"
	@mkdir -p "$(E2_RECEIPTS)"
	@set -euo pipefail; \
		trap 'status=$$?; trap - EXIT; set +e; $(MAKE) down ENV=$(ENV) >> "$(E2_RECEIPTS)/$(E2_LANE).log" 2>&1; cleanup=$$?; printf "exit=%s\ncleanup=%s\n" "$$status" "$$cleanup" > "$(E2_RECEIPTS)/$(E2_LANE).status"; sha256sum "$(E2_RECEIPTS)/$(E2_LANE).log" "$(E2_RECEIPTS)/$(E2_LANE).status" "$(E2_RECEIPTS)/$(E2_LANE).inventory" > "$(E2_RECEIPTS)/$(E2_LANE).sha256"; test "$$status" -eq 0 && test "$$cleanup" -eq 0' EXIT; \
		case "$(E2_LANE)" in \
		mechanical) args=(engram-e2-mechanical); pattern=BRANCH.md ;; \
		wiring) args=(test-publishable-manifests 'SCOPE=scripts/ci/publishable-ci-wiring.test.mjs scripts/ci/ci-expected-results.test.mjs'); pattern='scripts/ci/publishable-ci-wiring.test.mjs' ;; \
		build|typecheck|lint) args=("$(E2_LANE)-cluster-mesh"); pattern='packages/cluster-mesh/src/*' ;; \
		memory) args=(test-cluster-mesh SCOPE=tests/engram-memory CM_PG_URL=postgresql://app:app@postgres:5432/app); pattern='packages/cluster-mesh/tests/engram-memory/*.spec.ts' ;; \
		stage-b) args=(test-cluster-mesh SCOPE=tests/engram-memory/durable-memory.spec.ts CM_PG_URL=postgresql://app:app@postgres:5432/app); pattern='packages/cluster-mesh/tests/engram-memory/memory-*' ;; \
		common) args=(test-cluster-mesh SCOPE=tests/storage/common-rule); pattern='packages/cluster-mesh/tests/storage/common-rule/*.spec.ts' ;; \
		grants) args=(test-cluster-mesh SCOPE=tests/storage/scope-grant-modules.spec.ts); pattern='packages/cluster-mesh/tests/storage/scope-grant-modules.spec.ts' ;; \
		postgres) args=(test-cluster-mesh SCOPE=tests/storage/postgres- CM_PG_URL=postgresql://app:app@postgres:5432/app); pattern='packages/cluster-mesh/tests/storage/postgres-*.spec.ts' ;; \
		*) exit 1 ;; esac; \
		git ls-files "$$pattern" > "$(E2_RECEIPTS)/$(E2_LANE).inventory"; \
		if [ "$(E2_LANE)" = wiring ]; then git ls-files scripts/ci/ci-expected-results.test.mjs >> "$(E2_RECEIPTS)/$(E2_LANE).inventory"; fi; \
		{ if [ "$(E2_LANE)" = postgres ] || [ "$(E2_LANE)" = memory ] || [ "$(E2_LANE)" = stage-b ]; then \
		  echo 'make engram-e2-postgres-up ENV=$(ENV)'; $(MAKE) engram-e2-postgres-up ENV=$(ENV); fi; \
		printf 'make'; printf ' %q' "$${args[@]}"; printf ' ENV=$(ENV)\n'; \
		$(MAKE) "$${args[@]}" ENV=$(ENV); } 2>&1 | tee "$(E2_RECEIPTS)/$(E2_LANE).log"

.PHONY: engram-e2-mechanical
engram-e2-mechanical:
	@test -n "$(filter test-e2-int test-mem-batch1 test-mem-e11 test-mem-e11b test-mem-release,$(ENV))"
	@$(CM_RUN) -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace:ro" \
		-e E2_BRANCH="$${E2_HEAD_REF:-$$(git branch --show-current)}" \
		-e E2_EXPECTED_BRANCH="$${E2_HEAD_REF:-feat/engram-e2-integration}" \
		-e E2_FILES="$$(git diff --name-only "$$(git merge-base "$${E2_BASE_SHA:-origin/main}" HEAD)" HEAD | paste -sd, -)" \
		$(CM_RUN_IMAGE) sh -ec 'node /workspace/scripts/ci/locked-tools.mjs --prefix /tmp/e2-harness --ignore-scripts --no-audit --no-fund @sentropic/harness@0.4.0 >/dev/null; \
		/tmp/e2-harness/node_modules/.bin/harness check branch --current-branch "$$E2_BRANCH" --expected-branch "$$E2_EXPECTED_BRANCH" > /tmp/checks; \
		/tmp/e2-harness/node_modules/.bin/harness check scope --branch-md /workspace/BRANCH.md --staged-files "$$E2_FILES" >> /tmp/checks; cat /tmp/checks; ! grep -q "^FAIL" /tmp/checks'

.PHONY: engram-e2-postgres-up
engram-e2-postgres-up:
	@test -n "$(filter test-e2-int test-mem-batch1 test-mem-e10 test-mem-e10-fin test-mem-e11 test-mem-e11b test-mem-release test-memory-mcp,$(ENV))"
	@$(ARTIFACTS_COMPOSE) up -d --wait postgres

.PHONY: memory-mcp-qualify
memory-mcp-qualify: ## Require the candidate memory MCP tools on real isolated PostgreSQL
	@test "$(ENV)" = test-memory-mcp
	@set -eu; mkdir -p tmp/memory-mcp-receipts "$$(dirname "$(E2_LOCK)")"; \
		trap 'flock "$(E2_LOCK)" $(MAKE) down ENV=$(ENV)' EXIT; \
		flock "$(E2_LOCK)" $(MAKE) engram-e2-postgres-up ENV=$(ENV); \
		set -o pipefail; flock "$(E2_LOCK)" $(MAKE) cluster-mesh-workspace CM_ACTION=memory-mcp \
		CM_PG_URL=postgresql://app:app@postgres:5432/app ENV=$(ENV) 2>&1 | tee tmp/memory-mcp-receipts/tools.log

engram-e2-stable-publish-guard:
	@version="$$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' packages/cluster-mesh/package.json | head -1)"; \
		[[ "$$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$$ ]] || { echo 'Only stable Cluster Mesh versions may be published'; exit 1; }

# BR866-EX1: a prerelease Cluster Mesh version is the planned between-releases state on main.
# The publish decision is typed and logged: CI skips publication with success instead of turning
# main red, and never publishes a dev version. The stable guard above stays unchanged and still
# fails red if a prerelease ever reaches a publish target.
.PHONY: cluster-mesh-publish-decision
cluster-mesh-publish-decision: ## Emit the typed Cluster Mesh publish decision (prerelease => logged skip, success)
	@set -u; decision="$$(docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) \
		sh -lc 'set -eu; $(MANIFEST_GUARD_TOOLS); node scripts/ci/cluster-mesh-publish-decision.mjs' 2>&1)"; \
	status="$$?"; printf '%s\n' "$$decision"; \
	if [ "$$status" -ne 0 ]; then exit "$$status"; fi; \
	if [ -n "$${GITHUB_OUTPUT:-}" ]; then printf '%s\n' "$$decision" | grep -E '^(decision|reason|version)=' >> "$$GITHUB_OUTPUT"; fi; \
	if [ -n "$${GITHUB_STEP_SUMMARY:-}" ]; then printf '%s\n' "$$decision" | sed -n 's/^summary=//p' >> "$$GITHUB_STEP_SUMMARY"; fi

.PHONY: engram-e2-job-receipt
engram-e2-job-receipt:
	@mkdir -p "$(E2_RECEIPTS)"
	@gh api "repos/$$GITHUB_REPOSITORY/actions/runs/$$GITHUB_RUN_ID/jobs?per_page=100" > "$(E2_RECEIPTS)/jobs.json"
	@sha256sum "$(E2_RECEIPTS)/context.txt" "$(E2_RECEIPTS)/jobs.json" > "$(E2_RECEIPTS)/context.sha256"

pack-cluster-mesh: $(if $(CI_PACKAGE_CANDIDATES),,build-cluster-mesh) ## Validate @sentropic/cluster-mesh package contents
	$(call manifest_guard_pack,cluster-mesh)

publish-cluster-mesh: engram-e2-stable-publish-guard build-cluster-mesh ## Publish @sentropic/cluster-mesh from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e CI_PACKAGE_CANDIDATES="$(if $(CI_PACKAGE_CANDIDATES),/workspace/$(CI_PACKAGE_CANDIDATES))" \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/cluster-mesh \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,cluster-mesh,--access public)'

publish-cluster-mesh-token: engram-e2-stable-publish-guard build-cluster-mesh ## Bootstrap-publish @sentropic/cluster-mesh using NPM_TOKEN_FILE
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/cluster-mesh \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,cluster-mesh,--access public --provenance=false)'

.PHONY: refresh-llm-model-equivalences
refresh-llm-model-equivalences: ## Regenerate the pinned model-equivalence council
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace $(LLM_MESH_NODE_IMAGE) node scripts/llm-model-equivalences/refresh.mjs

.PHONY: check-llm-model-equivalences
check-llm-model-equivalences: ## Check model-equivalence generation and freshness
	@docker run --rm $(DOCKER_RUN_USER) -v "$(CURDIR):/workspace" -w /workspace $(LLM_MESH_NODE_IMAGE) node scripts/llm-model-equivalences/refresh.mjs --check

# BR75-EX1 — make-only entrypoint for the recurring LLM model-update scaffold.
.PHONY: llm-mesh-add-model
llm-mesh-add-model: ## Scaffold a model from BASE (set DRY_RUN=1 to preview)
	@test -n "$(MODEL)" || { echo "ERROR: MODEL is required"; exit 1; }
	@test -n "$(BASE)" || { echo "ERROR: BASE is required"; exit 1; }
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace \
		$(LLM_MESH_NODE_IMAGE) node packages/llm-mesh/scripts/add-model.mjs \
		--model "$(MODEL)" --base "$(BASE)" $(if $(filter 1 true,$(DRY_RUN)),--dry-run,)

.PHONY: audit-llm-routing-package-versions
audit-llm-routing-package-versions: ## Compare local LLM routing package versions with npm latest
	@docker run --rm $(DOCKER_RUN_USER) -v "$(CURDIR):/workspace" -w /workspace $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; for package_dir in llm-mesh llm-gateway; do package="$$(node -p "require(\"./packages/$$package_dir/package.json\").name")"; local_version="$$(node -p "require(\"./packages/$$package_dir/package.json\").version")"; registry_version="$$(npm view "$$package" version)"; printf "%s local=%s registry=%s\n" "$$package" "$$local_version" "$$registry_version"; done'

.PHONY: typecheck-skills
typecheck-skills: ## Run @sentropic/skills type checks
	@docker run --rm $(DOCKER_RUN_USER) -v "$(CURDIR):/workspace" -w /workspace/packages/skills $(SKILLS_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node gray-matter@4.0.3 zod@4.6.7 isolated-vm@7.0.2 docx@9.5.1 pptxgenjs@4.0.1 >/dev/null; ln -s "$$tool_dir/node_modules" node_modules; trap "rm -f node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'

.PHONY: build-skills pack-skills
build-skills: ## Build @sentropic/skills in an isolated Compose tool directory
	@$(DOCKER_COMPOSE) -f docker-compose.immo-861.yml run --rm --no-deps -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -w /workspace/packages/skills qualification sh -ec 'set -eu; \
		build_dir="$$(mktemp -d)"; trap '\''rm -rf "$$build_dir"'\'' EXIT; \
		cp package.json tsconfig.json "$$build_dir/"; cp -R src "$$build_dir/src"; \
		node /workspace/scripts/ci/locked-tools.mjs --prefix "$$build_dir/tools" --ignore-scripts typescript@5.4.5 @types/node gray-matter@4.0.3 zod@4.6.7 isolated-vm@7.0.2 docx@9.5.1 pptxgenjs@4.0.1 >/dev/null; \
		ln -s "$$build_dir/tools/node_modules" "$$build_dir/node_modules"; \
		"$$build_dir/node_modules/.bin/tsc" -p "$$build_dir/tsconfig.json"; \
		rm -rf dist; cp -R "$$build_dir/dist" dist'

pack-skills: build-skills ## Validate the real @sentropic/skills candidate archive
	$(call manifest_guard_pack,skills)

.PHONY: build-llm-mesh
build-llm-mesh: ## Build @sentropic/llm-mesh dist package
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/llm-mesh $(ARTIFACTS_RUN_IMAGE) sh -lc 'rm -rf dist'
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/llm-mesh $(ARTIFACTS_RUN_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'

.PHONY: build-connector-host
build-connector-host: build-mcp-platform ## Build @sentropic/connector-host dist package
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/connector-host $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/connector-host $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node@22.10.10 >/dev/null; mkdir -p node_modules/@sentropic; ln -sfn ../../../mcp-platform node_modules/@sentropic/mcp-platform; ln -sfn "$$tool_dir/node_modules/@types" node_modules/@types; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'

.PHONY: build-mcp-connector-google
build-mcp-connector-google: build-mcp-platform ## Build @sentropic/mcp-connector-google dist package
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-google $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-google $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules/@sentropic; ln -sfn ../../../mcp-platform node_modules/@sentropic/mcp-platform; ln -sfn "$$tool_dir/node_modules/@types" node_modules/@types; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'

# BR-LB-EX1 — @sentropic/llm-gateway (WP16 Layer-B) CI wiring (owner-approved 2026-06-22).
# Mirrors the sibling-package symlink pattern used by typecheck-auth-hono/test-auth-hono
# (which symlinks @sentropic/oauth-verify): the gateway consumes @sentropic/llm-mesh, so it
# needs the built llm-mesh dist symlinked in + hono. typecheck covers src AND tests.
.PHONY: typecheck-llm-gateway
typecheck-llm-gateway: build-llm-mesh build-oauth-verify build-mcp-auth build-auth-hono ## Run @sentropic/llm-gateway type checks
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/llm-gateway $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/llm-gateway $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node hono@4.13.17 semver@7.7.2 jose@5.10.0 zod@4.6.7 @hono/zod-validator@0.7.5 @simplewebauthn/server@13.2.2 vitest@4.1.12 >/dev/null; mkdir -p node_modules/@sentropic node_modules/@types; ln -sfn "$$tool_dir/node_modules/hono" node_modules/hono; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; ln -sfn /workspace/packages/llm-mesh node_modules/@sentropic/llm-mesh; ln -sfn "$$tool_dir/node_modules/semver" node_modules/semver; for pkg in oauth-verify mcp-auth auth-hono; do ln -sfn /workspace/packages/$$pkg node_modules/@sentropic/$$pkg; mkdir -p /workspace/packages/$$pkg/node_modules/@sentropic; ln -sfn /workspace/packages/oauth-verify /workspace/packages/$$pkg/node_modules/@sentropic/oauth-verify; for peer in hono jose zod @hono @simplewebauthn; do ln -sfn "$$tool_dir/node_modules/$$peer" "/workspace/packages/$$pkg/node_modules/$$peer"; done; done; ln -sfn "$$tool_dir/node_modules/jose" node_modules/jose; trap "rm -rf node_modules ../oauth-verify/node_modules ../mcp-auth/node_modules ../auth-hono/node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.test.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/llm-gateway $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: build-llm-gateway
build-llm-gateway: build-llm-mesh build-oauth-verify build-mcp-auth build-auth-hono ## Build @sentropic/llm-gateway dist package
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/llm-gateway $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/llm-gateway $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node hono@4.13.17 semver@7.7.2 jose@5.10.0 zod@4.6.7 @hono/zod-validator@0.7.5 @simplewebauthn/server@13.2.2 >/dev/null; mkdir -p node_modules/@sentropic node_modules/@types; ln -sfn "$$tool_dir/node_modules/hono" node_modules/hono; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; ln -sfn /workspace/packages/llm-mesh node_modules/@sentropic/llm-mesh; ln -sfn "$$tool_dir/node_modules/semver" node_modules/semver; for pkg in oauth-verify mcp-auth auth-hono; do ln -sfn /workspace/packages/$$pkg node_modules/@sentropic/$$pkg; mkdir -p /workspace/packages/$$pkg/node_modules/@sentropic; ln -sfn /workspace/packages/oauth-verify /workspace/packages/$$pkg/node_modules/@sentropic/oauth-verify; for peer in hono jose zod @hono @simplewebauthn; do ln -sfn "$$tool_dir/node_modules/$$peer" "/workspace/packages/$$pkg/node_modules/$$peer"; done; done; ln -sfn "$$tool_dir/node_modules/jose" node_modules/jose; trap "rm -rf node_modules ../oauth-verify/node_modules ../mcp-auth/node_modules ../auth-hono/node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/llm-gateway $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: pack-llm-gateway
pack-llm-gateway: build-llm-gateway ## Validate @sentropic/llm-gateway npm package contents without publishing
	$(call manifest_guard_pack,llm-gateway)

LLM_ROUTING_PACK_DIR ?= /tmp/sentropic-llm-routing-pack

.PHONY: package-llm-routing-candidates
package-llm-routing-candidates: build-llm-mesh build-llm-gateway ## Build exact mesh/gateway/auth tarballs and print SHA-256 values
	@test -d "$(CURDIR)/tmp/llm-gateway-qualification" || { echo "Missing tmp/llm-gateway-qualification/: run make test-llm-gateway with the same environment before packaging candidates." >&2; exit 1; }
	@mkdir -p "$(LLM_ROUTING_PACK_DIR)"
	@printf '%s\n' 'Workspace auth tarballs (mcp-auth 0.2.0 with its file: dependency; auth-hono 0.15.2): dev evidence, not release.' | tee "$(LLM_ROUTING_PACK_DIR)/AUTH-EVIDENCE.txt"
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace" -v "$(LLM_ROUTING_PACK_DIR):/artifacts" -w /workspace/packages/llm-mesh $(LLM_MESH_NODE_IMAGE) sh -lc 'npm pack --pack-destination /artifacts >/dev/null'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace" -v "$(LLM_ROUTING_PACK_DIR):/artifacts" -w /workspace/packages/llm-gateway $(LLM_MESH_NODE_IMAGE) sh -lc 'npm pack --pack-destination /artifacts >/dev/null'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace" -v "$(LLM_ROUTING_PACK_DIR):/artifacts" -w /workspace $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; for pkg in oauth-verify mcp-auth auth-hono; do (cd packages/$$pkg && npm pack --pack-destination /artifacts >/dev/null); done; for pkg in llm-mesh llm-gateway oauth-verify mcp-auth auth-hono; do version="$$(node -p "require(\"./packages/$$pkg/package.json\").version")"; sha256sum "/artifacts/sentropic-$$pkg-$$version.tgz"; done; cp package-lock.json /artifacts/workspace-package-lock.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace:ro" -v "$(LLM_ROUTING_PACK_DIR):/artifacts:ro" -w /workspace $(MANIFEST_GUARD_IMAGE) sh -lc 'set -eu; $(MANIFEST_GUARD_TOOLS); for pkg in llm-mesh llm-gateway; do version="$$(node -p "require(\"./packages/$$pkg/package.json\").version")"; node scripts/ci/publishable-manifests.mjs check --tarball "/artifacts/sentropic-$$pkg-$$version.tgz" --source "packages/$$pkg/package.json"; done'

	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -v "$(LLM_ROUTING_PACK_DIR):/artifacts" -w /workspace $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; mkdir -p /artifacts/qualification; cp -R tmp/llm-gateway-qualification/. /artifacts/qualification/; gateway="$$(node -p "require(\"./packages/llm-gateway/package.json\").version")"; cmp "/artifacts/sentropic-llm-gateway-$$gateway.tgz" /artifacts/qualification/candidate.tgz'

# Registry visibility budget (CDN propagation measured at 110-170 s): cache-bypassing reads, 18 x 10 s (BRCIW-EX1).
LLM_MESH_REGISTRY_WAIT_ATTEMPTS ?= 18
LLM_MESH_REGISTRY_WAIT_SECONDS ?= 10

.PHONY: wait-llm-gateway-mesh-dependency
wait-llm-gateway-mesh-dependency: ## Wait until the gateway's mesh dependency floor is visible on npm (no-cache, cache-busted reads)
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace $(ARTIFACTS_RUN_IMAGE) sh -lc 'set -eu; $(MANIFEST_GUARD_TOOLS); version="$$(node --input-type=module -e "import fs from \"node:fs\"; import {dependencyFloor} from \"./scripts/ci/publishable-manifests.mjs\"; process.stdout.write(dependencyFloor(JSON.parse(fs.readFileSync(\"./packages/llm-gateway/package.json\", \"utf8\")).dependencies[\"@sentropic/llm-mesh\"]));")"; node scripts/ci/publishable-manifests.mjs wait --spec "@sentropic/llm-mesh@$$version" --attempts "$(LLM_MESH_REGISTRY_WAIT_ATTEMPTS)" --delay "$(LLM_MESH_REGISTRY_WAIT_SECONDS)"'

.PHONY: publish-llm-gateway
.PHONY: wait-llm-gateway-auth-dependencies
wait-llm-gateway-auth-dependencies: ## Fail closed until every transitive auth dependency floor is registry-resolvable
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /tmp $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix /tmp --no-save --no-audit --no-fund semver@7.7.2 >/dev/null; mkdir -p scripts; cp /workspace/packages/llm-gateway/scripts/auth-registry.mjs scripts/; cp /workspace/packages/llm-gateway/package.json .; npm_config_prefer_online=true node scripts/auth-registry.mjs $(LLM_MESH_REGISTRY_WAIT_ATTEMPTS) $(LLM_MESH_REGISTRY_WAIT_SECONDS)'

publish-llm-gateway: check-llm-model-equivalences wait-llm-gateway-mesh-dependency wait-llm-gateway-auth-dependencies build-llm-gateway ## Publish @sentropic/llm-gateway from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e CI_PACKAGE_CANDIDATES="$(if $(CI_PACKAGE_CANDIDATES),/workspace/$(CI_PACKAGE_CANDIDATES))" \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/llm-gateway \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,llm-gateway,--access public)'

.PHONY: publish-llm-gateway-token
publish-llm-gateway-token: build-llm-gateway ## Publish @sentropic/llm-gateway using a token read from NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-llm-gateway in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/llm-gateway \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,llm-gateway,--access public --provenance=false)'

.PHONY: typecheck-flow
typecheck-flow: install-internal-packages ## Run @sentropic/flow type checks
	@docker run --rm $(DOCKER_RUN_USER) -v "$(CURDIR):/workspace" -w /workspace/packages/flow $(FLOW_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; "$$tool_dir/node_modules/.bin/tsc" --noEmit --typeRoots "$$tool_dir/node_modules/@types" -p tsconfig.json'

.PHONY: build-flow
build-flow: install-internal-packages ## Build @sentropic/flow dist package
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/flow $(FLOW_NODE_IMAGE) sh -lc 'rm -rf dist'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/flow $(FLOW_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; "$$tool_dir/node_modules/.bin/tsc" --typeRoots "$$tool_dir/node_modules/@types" -p tsconfig.json'

.PHONY: pack-llm-mesh
pack-llm-mesh: build-llm-mesh ## Validate @sentropic/llm-mesh npm package contents without publishing
	$(call manifest_guard_pack,llm-mesh)

CLOUD_CODE_OAUTH_CLIENT_SECRET_FILE ?=
AGY_BINARY ?=
AGY_BINARY_SHA256 ?=
CLOUD_CODE_OAUTH_EXPECTED_SHA256 ?=

.PHONY: rotate-llm-mesh-cloud-code-oauth
rotate-llm-mesh-cloud-code-oauth: ## Rotate the checked-in Cloud Code OAuth client credential from a protected file
	@test -s "$(CLOUD_CODE_OAUTH_CLIENT_SECRET_FILE)" || { echo "ERROR: CLOUD_CODE_OAUTH_CLIENT_SECRET_FILE is missing or empty"; exit 1; }
	@docker run --rm -u "$$(id -u):$$(id -g)" \
		-v "$(CURDIR):/workspace" \
		-v "$(CLOUD_CODE_OAUTH_CLIENT_SECRET_FILE):/run/cloud-code-oauth-client-secret:ro" \
		-w /workspace/packages/llm-mesh \
		$(LLM_MESH_NODE_IMAGE) node scripts/cloud-code-oauth-credential.mjs \
			--credential-file /run/cloud-code-oauth-client-secret --write

.PHONY: rotate-llm-mesh-cloud-code-oauth-from-agy
rotate-llm-mesh-cloud-code-oauth-from-agy: ## Recover a pinned OAuth client credential from an official Antigravity binary
	@test -s "$(AGY_BINARY)" || { echo "ERROR: AGY_BINARY is missing or empty"; exit 1; }
	@test -n "$(AGY_BINARY_SHA256)" || { echo "ERROR: AGY_BINARY_SHA256 is required"; exit 1; }
	@test -n "$(CLOUD_CODE_OAUTH_EXPECTED_SHA256)" || { echo "ERROR: CLOUD_CODE_OAUTH_EXPECTED_SHA256 is required"; exit 1; }
	@docker run --rm -u "$$(id -u):$$(id -g)" \
		-v "$(CURDIR):/workspace" \
		-v "$(AGY_BINARY):/run/antigravity:ro" \
		-w /workspace/packages/llm-mesh \
		$(LLM_MESH_NODE_IMAGE) node scripts/cloud-code-oauth-credential.mjs \
			--agy-binary /run/antigravity --agy-sha256 "$(AGY_BINARY_SHA256)" \
			--expected-fingerprint "$(CLOUD_CODE_OAUTH_EXPECTED_SHA256)" --write

.PHONY: verify-llm-mesh-cloud-code-oauth
verify-llm-mesh-cloud-code-oauth: build-llm-mesh ## Verify source and dist against the protected credential reference
	@test -s "$(CLOUD_CODE_OAUTH_CLIENT_SECRET_FILE)" || { echo "ERROR: CLOUD_CODE_OAUTH_CLIENT_SECRET_FILE is missing or empty"; exit 1; }
	@docker run --rm -u "$$(id -u):$$(id -g)" \
		-v "$(CURDIR):/workspace" \
		-v "$(CLOUD_CODE_OAUTH_CLIENT_SECRET_FILE):/run/cloud-code-oauth-client-secret:ro" \
		-w /workspace/packages/llm-mesh \
		$(LLM_MESH_NODE_IMAGE) node scripts/cloud-code-oauth-credential.mjs \
			--credential-file /run/cloud-code-oauth-client-secret --dist-dir dist

# BR45-EX1 (feat/idp-client-mfa-policy D1): governed one-off OAuth client
# registration Job. Reason: client registration needs a reproducible,
# secret-safe path (envFrom temp Secret, never CLI literals). Impact: one
# additive target; no existing target touched. Rollback: delete this target;
# the versioned Job yaml stays valid for direct kubectl apply.
# BROJIMG-EX1 (fix/oauth-register-job-image): the target no longer applies the
# `:main` image pinned in the yaml — that image expected an oauth_clients column
# the prod DB did not have yet, and the Job failed in prod. Reason: register with
# the image the namespace actually runs, so the script matches that tier's schema.
# Impact: this one target (the tracked yaml, the Job name and the temporary Secret
# name are unchanged), plus one entry for `scripts/ci/oauth-register-client-job.test.mjs`
# in the `test-publishable-manifests` scope list; the namespace loses its `sentropic`
# default so production is never implied. Rollback: restore `kubectl -n "$$NS" apply -f
# deploy/k8s/base/36-oauth-register-client-job.yaml` and the namespace default.
# Usage: make oauth-register-client-job SECRET_FILE=<0600 OAUTH_CLIENT_* env file> OAUTH_REGISTER_JOB_NAMESPACE=<ns> [OAUTH_REGISTER_JOB_IMAGE=<image>] [KUBECONFIG=<file>] ENV=<env>
OAUTH_REGISTER_JOB_NAMESPACE ?=
OAUTH_REGISTER_JOB_IMAGE ?=
# The two values reach the recipe through the environment: the recipe never
# interpolates them, so a quote or a `$` in either cannot break out of the shell
# word. It then validates both shapes before its first kubectl write.
export OAUTH_REGISTER_JOB_NAMESPACE
export OAUTH_REGISTER_JOB_IMAGE
# KUBECONFIG and SECRET_FILE arrive from `-include .env` as plain Make variables, which
# make never exports: kubectl would then fall back to ~/.kube/config (the retired cluster)
# and SECRET_FILE would arrive empty. Export both on the target itself; `$(value ...)`
# keeps the raw text, so a `$` in a path is never expanded a second time.
oauth-register-client-job: export KUBECONFIG := $(value KUBECONFIG)
oauth-register-client-job: export SECRET_FILE := $(value SECRET_FILE)
.PHONY: oauth-register-client-job
oauth-register-client-job: require-kubeconfig ## Register one oauth_clients row via the versioned Job (SECRET_FILE required)
	@set -euo pipefail; NS="$${OAUTH_REGISTER_JOB_NAMESPACE:-}"; IMG="$${OAUTH_REGISTER_JOB_IMAGE:-}"; FILE="$${SECRET_FILE:-}"; \
	test -n "$$NS" || { echo "ERROR: OAUTH_REGISTER_JOB_NAMESPACE is required (there is no default: production is never implied)"; exit 1; }; \
	[[ "$$NS" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$$ ]] || { echo "ERROR: OAUTH_REGISTER_JOB_NAMESPACE must be one lowercase DNS label (a-z, 0-9, '-' not at the edges)"; exit 1; }; \
	test -s "$$FILE" || { echo "ERROR: SECRET_FILE is missing or empty (0600 file with OAUTH_CLIENT_* vars)"; exit 1; }; \
	if test -n "$$IMG"; then [[ "$$IMG" =~ ^[A-Za-z0-9][A-Za-z0-9._/@:-]*$$ ]] || { echo "ERROR: OAUTH_REGISTER_JOB_IMAGE must be one image reference (no space, no shell metacharacter)"; exit 1; }; fi; \
	test -n "$$IMG" || IMG="$$(kubectl -n "$$NS" get deployment/api -o jsonpath='{.spec.template.spec.containers[?(@.name=="api")].image}')"; \
	test -n "$$IMG" || { echo "ERROR: cannot resolve the api image in $$NS; set OAUTH_REGISTER_JOB_IMAGE"; exit 1; }; \
	[[ "$$IMG" =~ ^[A-Za-z0-9][A-Za-z0-9._/@:-]*$$ ]] || { echo "ERROR: the api image of $$NS is not one image reference; set OAUTH_REGISTER_JOB_IMAGE"; exit 1; }; \
	echo "Registering in namespace $$NS with image $$IMG"; \
	trap 'kubectl -n "$$NS" delete job/oauth-register-client >/dev/null 2>&1 || true; kubectl -n "$$NS" delete secret/oauth-client-registration >/dev/null 2>&1 || true' EXIT; \
	kubectl -n "$$NS" delete job/oauth-register-client >/dev/null 2>&1 || true; \
	kubectl -n "$$NS" create secret generic oauth-client-registration --from-env-file="$$FILE" --dry-run=client -o yaml | kubectl -n "$$NS" apply -f -; \
	kubectl set image --local -f deploy/k8s/base/36-oauth-register-client-job.yaml register="$$IMG" -o yaml | kubectl -n "$$NS" apply -f -; \
	if ! kubectl -n "$$NS" wait --for=condition=complete job/oauth-register-client --timeout=120s; then \
		kubectl -n "$$NS" logs job/oauth-register-client || true; echo "ERROR: oauth client registration failed"; exit 1; \
	fi; \
	kubectl -n "$$NS" logs job/oauth-register-client

# BR09-EX1. No registration Secret, tier fallback or mutable image tag.
.PHONY: oauth-remote-job
oauth-remote-job: export KUBECONFIG := $(value KUBECONFIG)
oauth-remote-job: export OAUTH_REMOTE_ACTION := $(value OAUTH_REMOTE_ACTION)
oauth-remote-job: export DRY_RUN := $(value DRY_RUN)
oauth-remote-job: require-kubeconfig ## Capture, disable, revoke or verify Remote OAuth (DRY_RUN=1 previews, 0 commits)
	@set -euo pipefail; NS="$$OAUTH_REGISTER_JOB_NAMESPACE"; IMG="$$OAUTH_REGISTER_JOB_IMAGE"; ACTION="$$OAUTH_REMOTE_ACTION"; \
	case "$$NS" in sentropic-preprod|sentropic) ;; *) echo 'Specify the exact IdP namespace'; exit 1;; esac; \
	MODE=''; \
	case "$$ACTION:$${DRY_RUN:-}" in \
	  capture:|verify:|disable:|revoke:) ;; \
	  disable:1|revoke:1) MODE=', "--dry-run"' ;; \
	  disable:0|revoke:0) MODE=', "--commit"' ;; \
	  *) echo 'Invalid Remote action or DRY_RUN (1 previews, 0 commits)'; exit 1;; esac; \
	[[ "$$IMG" =~ ^ghcr\.io/rhanka/sentropic-api@sha256:[0-9a-f]{64}$$ ]] || { echo 'Specify an immutable sentropic-api digest'; exit 1; }; \
	echo "Remote OAuth $$ACTION$$MODE in $$NS using $$IMG"; \
	sed "s/\"ACTION\"/\"$$ACTION\"$$MODE/" deploy/k8s/base/39-oauth-remote-job.yaml | \
	  kubectl set image --local -f - remote="$$IMG" -o yaml | kubectl -n "$$NS" create -f -; \
	trap 'kubectl -n "$$NS" delete job/oauth-remote --ignore-not-found' EXIT; \
	if ! kubectl -n "$$NS" wait --for=condition=complete job/oauth-remote --timeout=120s; then \
	  kubectl -n "$$NS" logs job/oauth-remote || true; exit 1; \
	fi; \
	kubectl -n "$$NS" logs job/oauth-remote

# BRSVC-EX1 (feat/oauth-service-client-provisioner): governed one-off client_credentials
# service client provisioning Job. Reason: service_clients rows had no governed path.
# Impact: one additive target; no existing target touched. Rollback: delete this target;
# the versioned Job yaml stays valid for a direct kubectl apply. The SECRET_FILE (0600)
# may hold only OAUTH_SERVICE_CLIENT_* lines; the image defaults to the namespace's api.
# Usage: make oauth-register-service-client-job SECRET_FILE=<0600 env file> [OAUTH_SERVICE_CLIENT_JOB_NAMESPACE=sentropic] [OAUTH_SERVICE_CLIENT_JOB_IMAGE=<image>] [KUBECONFIG=<file>] ENV=<env>
OAUTH_SERVICE_CLIENT_JOB_NAMESPACE ?= sentropic
OAUTH_SERVICE_CLIENT_JOB_IMAGE ?=
.PHONY: oauth-register-service-client-job
oauth-register-service-client-job: require-kubeconfig ## Provision one client_credentials service_clients row via the versioned Job (SECRET_FILE required)
	@set -eu; NS="$(OAUTH_SERVICE_CLIENT_JOB_NAMESPACE)"; FILE="$(SECRET_FILE)"; export KUBECONFIG="$(KUBECONFIG)"; \
	test -s "$$FILE" || { echo "ERROR: SECRET_FILE is missing or empty (0600 file with OAUTH_SERVICE_CLIENT_* vars)"; exit 1; }; \
	case "$$(stat -c %a "$$FILE")" in 600|400) ;; *) echo "ERROR: SECRET_FILE must be mode 0600 or 0400"; exit 1 ;; esac; \
	if grep -Evq '^(#.*|[[:space:]]*|OAUTH_SERVICE_CLIENT_[A-Z_]+=.*)$$' "$$FILE"; then echo "ERROR: SECRET_FILE may only hold OAUTH_SERVICE_CLIENT_* assignments"; exit 1; fi; \
	grep -q '^OAUTH_SERVICE_CLIENT_SECRET=' "$$FILE" || { echo "ERROR: SECRET_FILE lacks OAUTH_SERVICE_CLIENT_SECRET"; exit 1; }; \
	IMG="$(OAUTH_SERVICE_CLIENT_JOB_IMAGE)"; \
	test -n "$$IMG" || IMG="$$(kubectl -n "$$NS" get deployment/api -o jsonpath='{.spec.template.spec.containers[?(@.name=="api")].image}')"; \
	test -n "$$IMG" || { echo "ERROR: cannot resolve the api image in $$NS; set OAUTH_SERVICE_CLIENT_JOB_IMAGE"; exit 1; }; \
	echo "Provisioning in namespace $$NS with image $$IMG"; \
	trap 'kubectl -n "$$NS" delete job/oauth-register-service-client --ignore-not-found >/dev/null 2>&1 || true; kubectl -n "$$NS" delete secret/oauth-service-client-registration --ignore-not-found >/dev/null 2>&1 || true' EXIT; \
	kubectl -n "$$NS" delete job/oauth-register-service-client --ignore-not-found >/dev/null 2>&1 || true; \
	kubectl -n "$$NS" delete secret/oauth-service-client-registration --ignore-not-found >/dev/null 2>&1 || true; \
	kubectl -n "$$NS" create secret generic oauth-service-client-registration --from-env-file="$$FILE" >/dev/null; \
	kubectl set image --local -f deploy/k8s/base/37-oauth-register-service-client-job.yaml register="$$IMG" -o yaml | kubectl -n "$$NS" apply -f -; \
	if ! kubectl -n "$$NS" wait --for=condition=complete job/oauth-register-service-client --timeout=120s; then \
		kubectl -n "$$NS" logs job/oauth-register-service-client || true; echo "ERROR: service client provisioning failed"; exit 1; \
	fi; \
	kubectl -n "$$NS" logs job/oauth-register-service-client

# BRCMA-EX1 (feat/cm-account-approve-job): governed one-off cm_identity account approval Job.
# Reason: an environment without an admin_app session has no operator path to change a role.
# Impact: one additive target; no existing target touched. Rollback: delete this target; the
# versioned Job yaml stays valid for a direct kubectl apply. The SECRET_FILE (0600) holds exactly
# the four CM_ACCOUNT_APPROVE_* lines; the image defaults to the namespace's api Deployment image.
# BRCMAL-EX1 (fix/cm-account-approve-launcher): read-only preflight; the Job starts through the
# namespace A4 launcher, and an older launcher would boot a second api instead of the script, so a
# direct kubectl apply of the Job yaml (which skips this preflight) needs the same check by hand.
# Usage: make cm-account-approve-job SECRET_FILE=<0600 env file> [CM_ACCOUNT_APPROVE_JOB_NAMESPACE=sentropic] [CM_ACCOUNT_APPROVE_JOB_IMAGE=<image>] [KUBECONFIG=<file>] ENV=<env>
CM_ACCOUNT_APPROVE_JOB_NAMESPACE ?= sentropic
CM_ACCOUNT_APPROVE_JOB_IMAGE ?=
.PHONY: cm-account-approve-job
cm-account-approve-job: require-kubeconfig ## Approve one cm_identity account role via the versioned Job (SECRET_FILE required)
	@set -eu; NS="$(CM_ACCOUNT_APPROVE_JOB_NAMESPACE)"; FILE="$(SECRET_FILE)"; export KUBECONFIG="$(KUBECONFIG)"; \
	test -s "$$FILE" || { echo "ERROR: SECRET_FILE is missing or empty (0600 file with CM_ACCOUNT_APPROVE_* vars)"; exit 1; }; \
	case "$$(stat -c %a "$$FILE")" in 600|400) ;; *) echo "ERROR: SECRET_FILE must be mode 0600 or 0400"; exit 1 ;; esac; \
	if grep -Evq '^(#.*|[[:space:]]*|CM_ACCOUNT_APPROVE_(ACTOR_ID|USER_ID|ROLE|REASON)=.*)$$' "$$FILE"; then echo "ERROR: SECRET_FILE may only hold the four CM_ACCOUNT_APPROVE_* assignments"; exit 1; fi; \
	for k in ACTOR_ID USER_ID ROLE REASON; do test "$$(grep -c "^CM_ACCOUNT_APPROVE_$$k=[^[:space:]]" "$$FILE")" = 1 || { echo "ERROR: SECRET_FILE needs exactly one non-empty CM_ACCOUNT_APPROVE_$$k"; exit 1; }; done; \
	REASON="$$(sed -n 's/^CM_ACCOUNT_APPROVE_REASON=//p' "$$FILE")"; \
	IMG="$(CM_ACCOUNT_APPROVE_JOB_IMAGE)"; \
	test -n "$$IMG" || IMG="$$(kubectl -n "$$NS" get deployment/api -o jsonpath='{.spec.template.spec.containers[?(@.name=="api")].image}')"; \
	test -n "$$IMG" || { echo "ERROR: cannot resolve the api image in $$NS; set CM_ACCOUNT_APPROVE_JOB_IMAGE"; exit 1; }; \
	echo "Approving in namespace $$NS with image $$IMG"; \
	kubectl -n "$$NS" get configmap sentropic-a4-runtime -o jsonpath='{.data.launch\.mjs}' | grep -qF "args[0] === '--script'" \
		|| { echo "ERROR: $$NS serves no A4 launcher with the --script mode (ConfigMap sentropic-a4-runtime); deploy it first"; exit 1; }; \
	trap 'kubectl -n "$$NS" delete job/cm-account-approve --ignore-not-found >/dev/null 2>&1 || true; kubectl -n "$$NS" delete secret/cm-account-approval --ignore-not-found >/dev/null 2>&1 || true' EXIT; \
	kubectl -n "$$NS" delete job/cm-account-approve --ignore-not-found >/dev/null 2>&1 || true; \
	kubectl -n "$$NS" delete secret/cm-account-approval --ignore-not-found >/dev/null 2>&1 || true; \
	kubectl -n "$$NS" create secret generic cm-account-approval --from-env-file="$$FILE" >/dev/null; \
	kubectl set image --local -f deploy/k8s/base/38-cm-account-approve-job.yaml approve="$$IMG" -o yaml \
		| kubectl annotate --local -f - sentropic.io/approval-reason="$$REASON" -o yaml | kubectl -n "$$NS" apply -f -; \
	echo "Receipt: job/cm-account-approve image=$$IMG reason=$$(kubectl -n "$$NS" get job/cm-account-approve -o jsonpath='{.metadata.annotations.sentropic\.io/approval-reason}')"; \
	if ! kubectl -n "$$NS" wait --for=condition=complete job/cm-account-approve --timeout=120s; then \
		kubectl -n "$$NS" logs job/cm-account-approve || true; echo "ERROR: account approval failed"; exit 1; \
	fi; \
	kubectl -n "$$NS" logs job/cm-account-approve

.PHONY: publish-llm-mesh
publish-llm-mesh: check-llm-model-equivalences verify-llm-mesh-cloud-code-oauth ## Publish @sentropic/llm-mesh from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e CI_PACKAGE_CANDIDATES="$(if $(CI_PACKAGE_CANDIDATES),/workspace/$(CI_PACKAGE_CANDIDATES))" \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/llm-mesh \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,llm-mesh,--access public)'

NPM_TOKEN_FILE ?= /tmp/sentropic-npm-token

.PHONY: publish-llm-mesh-token
publish-llm-mesh-token: verify-llm-mesh-cloud-code-oauth ## Publish @sentropic/llm-mesh using a token read from NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-llm-mesh in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/llm-mesh \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,llm-mesh,--access public --provenance=false)'

# BRFB-EX5: pack the contracts dist already built by pack-chat-core for the isolated consumer.
.PHONY: qualify-chat-pair
qualify-chat-pair:
	@test -f "$(UI_ARCHIVE)" && test -f "$(CORE_ARCHIVE)" || { echo "ERROR: UI_ARCHIVE and CORE_ARCHIVE must name the guarded candidates"; exit 1; }
	@mkdir -p "$(REPORT_DIR)"
	@set -eu; contracts_dir="$$(mktemp -d)"; trap 'rm -rf "$$contracts_dir"' EXIT; \
		$(MAKE) pack-publishable-manifest PACKAGE=contracts PACK_DESTINATION="$$contracts_dir" MANIFEST_REPORT_DIR="$$contracts_dir" MANIFEST_SEVERITY=block PACK_OUTPUT_FILE= ENV=$(ENV); \
		set -- "$$contracts_dir"/sentropic-contracts-*.tgz; test "$$#" -eq 1 && test -f "$$1" || { echo "ERROR: expected one guarded contracts archive"; exit 1; }; \
		docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e QUALIFY_HEAD_SHA="$(QUALIFY_HEAD_SHA)" $(LOCKED_INSTALL_MOUNTS) \
		-v "$(CURDIR)/scripts/ci/qualify-chat-pair.mjs:/probe.mjs:ro" \
		-v "$(CURDIR)/scripts/ci/chat-pair-runtime-probe.mjs:/runtime-probe.mjs:ro" \
		-v "$(abspath $(UI_ARCHIVE)):/input/ui.tgz:ro" -v "$(abspath $(CORE_ARCHIVE)):/input/core.tgz:ro" \
		-v "$$1:/input/contracts.tgz:ro" \
		-v "$(abspath $(REPORT_DIR)):/reports" $(LLM_MESH_NODE_IMAGE) node /probe.mjs

.PHONY: chat-migration-lockfiles
chat-migration-lockfiles:
	@test -z "$${CI:-}" || { echo 'Lock authoring is forbidden in CI'; exit 1; }
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e CI -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace" -w /workspace $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; node /workspace/scripts/ci/lock-authoring.mjs --write-locks lock --prefix /workspace; node /workspace/scripts/ci/lock-authoring.mjs --write-locks lock --prefix /workspace/ui --no-workspaces'

.PHONY: typecheck-chat-ui
typecheck-chat-ui: ## Run @sentropic/chat-ui type checks
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/chat-ui $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node svelte@5.55.7 "@sentropic/chat-core@0.3.0" >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/svelte" node_modules/svelte; mkdir -p node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/@sentropic/chat-core" node_modules/@sentropic/chat-core; mkdir -p "$$tool_dir/node_modules/@sentropic"; ln -sfn /workspace/packages/chat-ui "$$tool_dir/node_modules/@sentropic/chat-ui"; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'

# BR-PKG-EX1: build-chat-ui now runs svelte-package (preprocessed dist) instead of bare tsc.
# Rationale: produce a consumable npm artifact — external consumers get .svelte with TS stripped +
# styles processed, no more "postcss Unknown word" errors. Impact: build target only.
# Rollback: revert this target to the original tsc invocation.
.PHONY: build-chat-ui
build-chat-ui: ## Build @sentropic/chat-ui preprocessed dist via svelte-package (BR-PKG-EX1)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/chat-ui $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" -w /workspace/packages/chat-ui $(LLM_MESH_NODE_IMAGE) sh -ec '\
		sh /workspace/scripts/ci/chat-ui-dist.sh tools; sh /workspace/scripts/ci/chat-ui-dist.sh build'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" -w /workspace/packages/chat-ui $(LLM_MESH_NODE_IMAGE) sh -ec '\
		tools="$$HOME/chat-ui-pane"; mkdir -p "$$tools"; cp ../remote/package.json ../remote/package-lock.json "$$tools/"; \
		npm ci --prefix "$$tools" --ignore-scripts --no-audit --no-fund >/dev/null; \
		node scripts/build-pane.mjs "$$tools/node_modules" "$$tools/node_modules/@sentropic/pane-design-system-svelte" dist/pane'

# BR-PKG-EX1 (Makefile exception): pack-chat-ui transiently rewrites package.json to dist-form,
# runs the guarded real pack (BRCI-EX1), then restores the src-form package.json.
# The committed repo package.json always stays src-form (exports -> ./src/...).
.PHONY: pack-chat-ui
pack-chat-ui: build-chat-ui ## Validate @sentropic/chat-ui npm package contents without publishing (dist-form tarball via transient package.json rewrite — BR-PKG-EX1)
	$(call manifest_guard_pack,chat-ui,$(MANIFEST_DIST_FORM))

.PHONY: typecheck-auth-hono
typecheck-auth-hono: build-oauth-verify ## Run @sentropic/auth-hono type checks
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/auth-hono $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/auth-hono $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node hono@4.13.17 @hono/zod-validator@0.7.5 zod@4.6.7 jose@5.10.0 @simplewebauthn/server@13.2.2 >/dev/null; mkdir -p node_modules/@hono node_modules/@simplewebauthn node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/hono" node_modules/hono; ln -sfn "$$tool_dir/node_modules/@hono/zod-validator" node_modules/@hono/zod-validator; ln -sfn "$$tool_dir/node_modules/zod" node_modules/zod; ln -sfn "$$tool_dir/node_modules/jose" node_modules/jose; ln -sfn "$$tool_dir/node_modules/@simplewebauthn/server" node_modules/@simplewebauthn/server; ln -sfn /workspace/packages/oauth-verify node_modules/@sentropic/oauth-verify; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/auth-hono $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: build-auth-hono
build-auth-hono: build-oauth-verify ## Build @sentropic/auth-hono dist package
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/auth-hono $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/auth-hono $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node hono@4.13.17 @hono/zod-validator@0.7.5 zod@4.6.7 jose@5.10.0 @simplewebauthn/server@13.2.2 >/dev/null; mkdir -p node_modules/@hono node_modules/@simplewebauthn node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/hono" node_modules/hono; ln -sfn "$$tool_dir/node_modules/@hono/zod-validator" node_modules/@hono/zod-validator; ln -sfn "$$tool_dir/node_modules/zod" node_modules/zod; ln -sfn "$$tool_dir/node_modules/jose" node_modules/jose; ln -sfn "$$tool_dir/node_modules/@simplewebauthn/server" node_modules/@simplewebauthn/server; ln -sfn /workspace/packages/oauth-verify node_modules/@sentropic/oauth-verify; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/auth-hono $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: pack-auth-hono
pack-auth-hono: build-auth-hono ## Validate @sentropic/auth-hono npm package contents without publishing
	$(call manifest_guard_pack,auth-hono)

.PHONY: publish-auth-hono
publish-auth-hono: build-auth-hono ## Publish @sentropic/auth-hono from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/auth-hono \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,auth-hono,--access public)'

.PHONY: publish-auth-hono-token
publish-auth-hono-token: build-auth-hono ## Publish @sentropic/auth-hono using NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-auth-hono in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/auth-hono \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,auth-hono,--access public --provenance=false)'

.PHONY: typecheck-auth-client
typecheck-auth-client: ## Run @sentropic/auth-client type checks
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/auth-client $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/auth-client $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node jose@5.10.0 >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/jose" node_modules/jose; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/auth-client $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: build-auth-client
build-auth-client: ## Build @sentropic/auth-client dist package
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/auth-client $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/auth-client $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node jose@5.10.0 >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/jose" node_modules/jose; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/auth-client $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: pack-auth-client
pack-auth-client: build-auth-client ## Validate @sentropic/auth-client npm package contents without publishing
	$(call manifest_guard_pack,auth-client)

.PHONY: publish-auth-client
publish-auth-client: build-auth-client ## Publish @sentropic/auth-client from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/auth-client \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,auth-client,--access public)'

.PHONY: publish-auth-client-token
publish-auth-client-token: build-auth-client ## Publish @sentropic/auth-client using NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-auth-client in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/auth-client \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,auth-client,--access public --provenance=false)'

# Pages M1c review fix (1): jose version used by the oauth-verify/mcp-auth gates
# below. Default stays 5.10.0; pass JOSE_VERSION=6.2.18 (before ENV) or run
# check-auth-jose-matrix to prove both majors sequentially (do not run
# concurrently, as targets share packages/*/node_modules).
JOSE_VERSION ?= 5.10.0
JOSE_VERSIONS ?= 5.10.0 6.2.18

ifeq ($(JOSE_VERSION),5.10.0)
OAUTH_VERIFY_LOCKED_TOOLS = node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node jose@5.10.0
OAUTH_VERIFY_TEST_TOOLS = node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node jose@5.10.0
MCP_AUTH_LOCKED_TOOLS = node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node hono@4.13.17 jose@5.10.0
MCP_AUTH_TEST_TOOLS = node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node hono@4.13.17 jose@5.10.0
else ifeq ($(JOSE_VERSION),6.2.18)
OAUTH_VERIFY_LOCKED_TOOLS = node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node jose@6.2.18
OAUTH_VERIFY_TEST_TOOLS = node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node jose@6.2.18
MCP_AUTH_LOCKED_TOOLS = node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node hono@4.13.17 jose@6.2.18
MCP_AUTH_TEST_TOOLS = node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node hono@4.13.17 jose@6.2.18
else
$(error Unsupported JOSE_VERSION=$(JOSE_VERSION); expected 5.10.0 or 6.2.18)
endif

.PHONY: check-auth-jose-matrix
check-auth-jose-matrix: ## Run oauth-verify and mcp-auth typecheck, build, and tests sequentially across JOSE_VERSIONS
	@set -eu; for jose_version in $(JOSE_VERSIONS); do \
		$(MAKE) --no-print-directory typecheck-oauth-verify JOSE_VERSION="$$jose_version" ENV=$(ENV); \
		$(MAKE) --no-print-directory build-oauth-verify JOSE_VERSION="$$jose_version" ENV=$(ENV); \
		$(MAKE) --no-print-directory test-oauth-verify JOSE_VERSION="$$jose_version" ENV=$(ENV); \
		$(MAKE) --no-print-directory typecheck-mcp-auth JOSE_VERSION="$$jose_version" ENV=$(ENV); \
		$(MAKE) --no-print-directory build-mcp-auth JOSE_VERSION="$$jose_version" ENV=$(ENV); \
		$(MAKE) --no-print-directory test-mcp-auth JOSE_VERSION="$$jose_version" ENV=$(ENV); \
	done

.PHONY: typecheck-oauth-verify
typecheck-oauth-verify: ## Run @sentropic/oauth-verify type checks (sources, key-source contract, and packed declarations without Node typings)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/oauth-verify $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/oauth-verify $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; pack_dir="$$(mktemp -d)"; consumer_dir="$$(mktemp -d)"; trap "rm -rf node_modules \"$$tool_dir\" \"$$pack_dir\" \"$$consumer_dir\"" EXIT; rm -rf node_modules; npm_config_cache=/tmp/npm-cache $(OAUTH_VERIFY_LOCKED_TOOLS) >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/jose" node_modules/jose; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.tests.json; tarball="$$(npm pack --silent --ignore-scripts --workspaces=false --pack-destination "$$pack_dir")"; mkdir -p "$$consumer_dir/node_modules/@sentropic/oauth-verify"; tar -xzf "$$pack_dir/$$tarball" -C "$$consumer_dir/node_modules/@sentropic/oauth-verify" --strip-components=1; dts_file="$$consumer_dir/node_modules/@sentropic/oauth-verify/dist/index.d.ts"; test -s "$$dts_file" || { echo "ERROR: missing or empty packed declaration file $$dts_file" >&2; exit 1; }; stripped_dts="$$consumer_dir/index.stripped.d.ts"; node -e "const fs=require(\"node:fs\"); const src=fs.readFileSync(process.argv[1],\"utf8\"); fs.writeFileSync(process.argv[2], src.replace(/\/\*\*(?!\/)[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, \" \")));" "$$dts_file" "$$stripped_dts"; set +e; grep -En "reference types=\"node\"|node:crypto|\\bCryptoKey\\b" "$$stripped_dts"; grep_status=$$?; set -e; case "$$grep_status" in 0) echo "ERROR: forbidden Node or DOM global reference found in $$dts_file" >&2; exit 1 ;; 1) ;; *) echo "ERROR: grep failed with status $$grep_status while scanning $$dts_file" >&2; exit "$$grep_status" ;; esac; ln -sfn "$$tool_dir/node_modules/jose" "$$consumer_dir/node_modules/jose"; cp tests/packed-declarations.typecheck.ts "$$consumer_dir/consumer.ts"; printf "{\"name\":\"consumer-check\",\"private\":true,\"type\":\"module\"}\n" > "$$consumer_dir/package.json"; printf "{\"compilerOptions\":{\"target\":\"ES2022\",\"module\":\"NodeNext\",\"moduleResolution\":\"NodeNext\",\"lib\":[\"ES2022\",\"DOM\"],\"types\":[],\"typeRoots\":[],\"strict\":true,\"noEmit\":true},\"include\":[\"consumer.ts\"]}\n" > "$$consumer_dir/tsconfig.dom.json"; printf "{\"compilerOptions\":{\"target\":\"ES2022\",\"module\":\"NodeNext\",\"moduleResolution\":\"NodeNext\",\"lib\":[\"ES2022\"],\"types\":[],\"typeRoots\":[],\"strict\":true,\"skipLibCheck\":true,\"noEmit\":true},\"include\":[\"consumer.ts\"]}\n" > "$$consumer_dir/tsconfig.es2022.json"; "$$tool_dir/node_modules/.bin/tsc" -p "$$consumer_dir/tsconfig.dom.json"; "$$tool_dir/node_modules/.bin/tsc" -p "$$consumer_dir/tsconfig.es2022.json"'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/oauth-verify $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: build-oauth-verify
build-oauth-verify: ## Build @sentropic/oauth-verify dist package
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/oauth-verify $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/oauth-verify $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; trap "rm -rf node_modules" EXIT; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache $(OAUTH_VERIFY_LOCKED_TOOLS) >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/jose" node_modules/jose; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/oauth-verify $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-oauth-verify
test-oauth-verify: ## Run @sentropic/oauth-verify tests
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/oauth-verify $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/oauth-verify $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; trap "rm -rf node_modules" EXIT; scope="$(SCOPE)"; scope="$${scope#packages/oauth-verify/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache $(OAUTH_VERIFY_TEST_TOOLS) >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/jose" node_modules/jose; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/oauth-verify $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: pack-oauth-verify
pack-oauth-verify: build-oauth-verify ## Validate @sentropic/oauth-verify npm package contents without publishing
	$(call manifest_guard_pack,oauth-verify)

.PHONY: publish-oauth-verify
publish-oauth-verify: build-oauth-verify ## Publish @sentropic/oauth-verify from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/oauth-verify \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,oauth-verify,--access public)'

.PHONY: publish-oauth-verify-token
publish-oauth-verify-token: build-oauth-verify ## Publish @sentropic/oauth-verify using NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-oauth-verify in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/oauth-verify \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,oauth-verify,--access public --provenance=false)'

.PHONY: typecheck-mcp-auth
typecheck-mcp-auth: build-oauth-verify ## Run @sentropic/mcp-auth type checks
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-auth $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-auth $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; trap "rm -rf node_modules ../oauth-verify/node_modules" EXIT; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache $(MCP_AUTH_LOCKED_TOOLS) >/dev/null; mkdir -p node_modules/@types node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/hono" node_modules/hono; ln -sfn "$$tool_dir/node_modules/jose" node_modules/jose; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; ln -sfn /workspace/packages/oauth-verify node_modules/@sentropic/oauth-verify; mkdir -p ../oauth-verify/node_modules; ln -sfn "$$tool_dir/node_modules/jose" ../oauth-verify/node_modules/jose; node /workspace/packages/mcp-auth/scripts/resolved-installation.mjs jose "$(JOSE_VERSION)" /workspace/packages/mcp-auth /workspace/packages/oauth-verify; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-auth $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: build-mcp-auth
build-mcp-auth: build-oauth-verify ## Build @sentropic/mcp-auth dist package
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-auth $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-auth $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; trap "rm -rf node_modules ../oauth-verify/node_modules" EXIT; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache $(MCP_AUTH_LOCKED_TOOLS) >/dev/null; mkdir -p node_modules/@types node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/hono" node_modules/hono; ln -sfn "$$tool_dir/node_modules/jose" node_modules/jose; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; ln -sfn /workspace/packages/oauth-verify node_modules/@sentropic/oauth-verify; mkdir -p ../oauth-verify/node_modules; ln -sfn "$$tool_dir/node_modules/jose" ../oauth-verify/node_modules/jose; node /workspace/packages/mcp-auth/scripts/resolved-installation.mjs jose "$(JOSE_VERSION)" /workspace/packages/mcp-auth /workspace/packages/oauth-verify; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-auth $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-mcp-auth
test-mcp-auth: build-oauth-verify ## Run @sentropic/mcp-auth tests
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-auth $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-auth $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; trap "rm -rf node_modules ../oauth-verify/node_modules" EXIT; scope="$(SCOPE)"; scope="$${scope#packages/mcp-auth/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache $(MCP_AUTH_TEST_TOOLS) >/dev/null; mkdir -p node_modules @types node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/hono" node_modules/hono; ln -sfn "$$tool_dir/node_modules/jose" node_modules/jose; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn /workspace/packages/oauth-verify node_modules/@sentropic/oauth-verify; mkdir -p ../oauth-verify/node_modules; ln -sfn "$$tool_dir/node_modules/jose" ../oauth-verify/node_modules/jose; node /workspace/packages/mcp-auth/scripts/resolved-installation.mjs jose "$(JOSE_VERSION)" /workspace/packages/mcp-auth /workspace/packages/oauth-verify; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-auth $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: pack-mcp-auth
pack-mcp-auth: build-mcp-auth ## Validate @sentropic/mcp-auth npm package contents without publishing
	$(call manifest_guard_pack,mcp-auth)

.PHONY: publish-mcp-auth
publish-mcp-auth: build-mcp-auth ## Publish @sentropic/mcp-auth from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/mcp-auth \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,mcp-auth,--access public)'

.PHONY: publish-mcp-auth-token
publish-mcp-auth-token: build-mcp-auth ## Publish @sentropic/mcp-auth using NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-mcp-auth in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/mcp-auth \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,mcp-auth,--access public --provenance=false)'

.PHONY: typecheck-mcp-platform
typecheck-mcp-platform: install-internal-packages ## Run @sentropic/mcp-platform type checks
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-platform $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-platform $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-platform $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: build-mcp-platform
build-mcp-platform: install-internal-packages ## Build @sentropic/mcp-platform dist package
	@case " $(origin LLM_MESH_NODE_IMAGE) " in " command line "|" environment override ") test "$(LLM_MESH_NODE_IMAGE)" = "$(MEMORY_L5_NODE_IMAGE)" || { echo "ERROR: LLM_MESH_NODE_IMAGE from the command line (or make -e) must equal the frozen MEMORY_L5_NODE_IMAGE" >&2; exit 1; };; esac
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-platform $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-platform $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache cp ../../tools/memory-mcp-l5/artifacts/toolchain/toolchain.package.json "$$tool_dir/package.json"; cp ../../tools/memory-mcp-l5/artifacts/toolchain/toolchain.package-lock.json "$$tool_dir/package-lock.json"; npm_config_cache=/tmp/npm-cache npm ci --prefix "$$tool_dir" --no-audit --no-fund >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-platform $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: immo-861-build-mcp-platform freeze-types
immo-861-build-mcp-platform: install-internal-packages
	@case "$(ENV)" in test-861-int|test-861-gaps|test-artifacts-021|test-artifacts-022|test-mem-e11|test-mem-e11b|test-mem-release) ;; *) exit 1 ;; esac
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-platform $(ARTIFACTS_RUN_IMAGE) sh -lc 'set -eu; rm -rf dist node_modules; tool_dir="$$(mktemp -d)"; cp ../../tools/memory-mcp-l5/artifacts/toolchain/toolchain.package.json "$$tool_dir/package.json"; cp ../../tools/memory-mcp-l5/artifacts/toolchain/toolchain.package-lock.json "$$tool_dir/package-lock.json"; npm_config_cache=/tmp/npm-cache npm ci --prefix "$$tool_dir" --no-audit --no-fund >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'

freeze-types:
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/artifacts $(ARTIFACTS_RUN_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 >/dev/null; PATH="$$tool_dir/node_modules/.bin:$$PATH" npm run freeze-types'

.PHONY: build-artifacts
build-artifacts: $(ARTIFACTS_PLATFORM_BUILD) ## Build @sentropic/artifacts dist package
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/artifacts $(ARTIFACTS_RUN_IMAGE) sh -lc 'rm -rf dist node_modules'
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/artifacts $(ARTIFACTS_RUN_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node pg@8.22.0 @aws-sdk/client-s3@3.1095.0 @aws-sdk/s3-request-presigner@3.1095.0 @types/pg@8.20.0 >/dev/null; mkdir -p node_modules/@types node_modules/@aws-sdk node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; ln -sfn "$$tool_dir/node_modules/@types/pg" node_modules/@types/pg; ln -sfn "$$tool_dir/node_modules/pg" node_modules/pg; ln -sfn "$$tool_dir/node_modules/@aws-sdk/client-s3" node_modules/@aws-sdk/client-s3; ln -sfn "$$tool_dir/node_modules/@aws-sdk/s3-request-presigner" node_modules/@aws-sdk/s3-request-presigner; ln -sfn /workspace/packages/mcp-platform node_modules/@sentropic/mcp-platform; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/artifacts $(ARTIFACTS_RUN_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: typecheck-artifacts
typecheck-artifacts: $(ARTIFACTS_PLATFORM_BUILD) ## Run @sentropic/artifacts type checks
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/artifacts $(ARTIFACTS_RUN_IMAGE) sh -lc 'rm -rf node_modules'
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/artifacts $(ARTIFACTS_RUN_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node pg@8.22.0 @aws-sdk/client-s3@3.1095.0 @aws-sdk/s3-request-presigner@3.1095.0 @types/pg@8.20.0 >/dev/null; mkdir -p node_modules/@types node_modules/@aws-sdk node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; ln -sfn "$$tool_dir/node_modules/@types/pg" node_modules/@types/pg; ln -sfn "$$tool_dir/node_modules/pg" node_modules/pg; ln -sfn "$$tool_dir/node_modules/@aws-sdk/client-s3" node_modules/@aws-sdk/client-s3; ln -sfn "$$tool_dir/node_modules/@aws-sdk/s3-request-presigner" node_modules/@aws-sdk/s3-request-presigner; ln -sfn /workspace/packages/mcp-platform node_modules/@sentropic/mcp-platform; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/artifacts $(ARTIFACTS_RUN_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-artifacts
test-artifacts: build-artifacts ## Run @sentropic/artifacts unit tests (excludes *.integration/*.e2e; use test-artifacts-integration)
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/artifacts $(ARTIFACTS_RUN_IMAGE) sh -lc 'rm -rf node_modules'
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/artifacts $(ARTIFACTS_RUN_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/artifacts/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node >/dev/null; echo "vitest $$("$$tool_dir/node_modules/.bin/vitest" --version)"; mkdir -p node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn /workspace/packages/mcp-platform node_modules/@sentropic/mcp-platform; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node --exclude "**/*.integration.test.ts" --exclude "**/*.e2e.test.ts"; fi'
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/artifacts $(ARTIFACTS_RUN_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-artifacts-integration
test-artifacts-integration: build-artifacts ## Run @sentropic/artifacts integration/e2e suites on disposable project postgres/minio
	@$(ARTIFACTS_COMPOSE) up -d --wait postgres minio
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/artifacts $(ARTIFACTS_RUN_IMAGE) sh -lc 'rm -rf node_modules'
	@set -eu; net="$$(docker network ls --format "{{.Name}}" | grep -E "^$(COMPOSE_PROJECT_NAME)[_-]default$$" | head -1)"; [ -n "$$net" ] || { echo "ERROR: compose network not found" >&2; exit 1; }; \
	$(ARTIFACTS_RUN) $(ARTIFACTS_NETWORK) $(ARTIFACTS_RUN_IMAGE) node -e "const t0=Date.now();(async()=>{while(Date.now()-t0<60000){try{const r=await fetch('http://minio:9000/minio/health/live');if(r.ok)process.exit(0)}catch{ }await new Promise(r=>setTimeout(r,1000))}process.exit(1)})()" || { echo "ERROR: minio not ready" >&2; exit 1; }; \
	db_user="$(POSTGRES_USER)"; db_pass="$(POSTGRES_PASSWORD)"; db_name="$(POSTGRES_DB)"; [ -n "$$db_user" ] || db_user=app; [ -n "$$db_pass" ] || db_pass=app; [ -n "$$db_name" ] || db_name=app; \
	s3_user="$(MINIO_ROOT_USER)"; s3_pass="$(MINIO_ROOT_PASSWORD)"; [ -n "$$s3_user" ] || s3_user=minioadmin; [ -n "$$s3_pass" ] || s3_pass=minioadmin; \
	$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -e HOME=/tmp $(ARTIFACTS_NETWORK) -e DATABASE_URL="postgres://$$db_user:$$db_pass@postgres:5432/$$db_name" -e ARTIFACTS_S3_ENDPOINT="http://minio:9000" -e ARTIFACTS_S3_REGION="us-east-1" -e ARTIFACTS_S3_ACCESS_KEY_ID="$$s3_user" -e ARTIFACTS_S3_SECRET_ACCESS_KEY="$$s3_pass" -v "$(CURDIR):/workspace" -w /workspace/packages/artifacts $(ARTIFACTS_RUN_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/artifacts/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node pg@8.22.0 @aws-sdk/client-s3@3.1095.0 @aws-sdk/s3-request-presigner@3.1095.0 @types/pg@8.20.0 >/dev/null; echo "vitest $$("$$tool_dir/node_modules/.bin/vitest" --version)"; mkdir -p node_modules/@aws-sdk node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn "$$tool_dir/node_modules/pg" node_modules/pg; ln -sfn "$$tool_dir/node_modules/@aws-sdk/client-s3" node_modules/@aws-sdk/client-s3; ln -sfn "$$tool_dir/node_modules/@aws-sdk/s3-request-presigner" node_modules/@aws-sdk/s3-request-presigner; ln -sfn /workspace/packages/mcp-platform node_modules/@sentropic/mcp-platform; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run $$scope --environment node; else for f in tests/*.integration.test.ts tests/*.e2e.test.ts; do [ -e "$$f" ] || continue; "$$tool_dir/node_modules/.bin/vitest" run "$$f" --environment node || exit 1; done; fi'
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/artifacts $(ARTIFACTS_RUN_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: lint-artifacts
lint-artifacts: ## Lint @sentropic/artifacts sources and tests (same generated base config as lint-cluster-mesh, without its h2a-subtree override)
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" \
		-w /workspace/packages/artifacts $(ARTIFACTS_RUN_IMAGE) sh -lc 'set -eu; \
		tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" \
			--no-save --no-audit --no-fund eslint@10.0.2 typescript-eslint@8.56.1 >/dev/null; \
		printf "%s\n" "import tseslint from '\''typescript-eslint'\'';" \
			"export default tseslint.config(...tseslint.configs.recommended, { rules: { '\''@typescript-eslint/no-empty-object-type'\'': '\''off'\'', '\''@typescript-eslint/no-explicit-any'\'': '\''off'\'', '\''@typescript-eslint/no-unused-vars'\'': '\''off'\'' } });" \
			> "$$tool_dir/eslint.config.mjs"; \
		"$$tool_dir/node_modules/.bin/eslint" --config "$$tool_dir/eslint.config.mjs" src tests'

PAGES_NODE_IMAGE ?= node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00
# Browser availability: no gate mounts a host browser cache. Chromium comes
# from the test image's own Alpine packages, extracted once per gate by
# packages/pages/scripts/run-pages-tests.mjs (M1c harness folded into PR03);
# PAGES_TEST_CHROMIUM only injects a path already visible in the container.
PAGES_CHROMIUM_ENV = $(if $(PAGES_TEST_CHROMIUM),-e PAGES_TEST_CHROMIUM="$(PAGES_TEST_CHROMIUM)")
PAGES_HEADER_MOUNT = -v "$(CURDIR)/packages/site-header:/site-header:ro"
# Test layout keeps the packages/pages sibling shape: comments-dependencies
# reads ../../../Makefile (the mounted root Makefile) to prove that no gate
# installs a second comments tree.
PAGES_TEST_INSTALL = mkdir -p /tmp/ws/packages; cp -a /work /tmp/ws/packages/pages; cp -a /site-header /tmp/ws/packages/site-header; rm -rf /tmp/ws/packages/pages/dist; cd /tmp/ws/packages/pages; npm ci --no-audit --no-fund

.PHONY: build-pages
build-pages: ## Build @sentropic/pages shell bundle (standalone lock, container scratch copy; ENV inert, no compose stack)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR)/packages/pages:/work" $(PAGES_HEADER_MOUNT) $(PAGES_NODE_IMAGE) sh -lc 'set -eu; $(PAGES_TEST_INSTALL); npm run build; rm -rf /work/dist; cp -a dist /work/dist'

.PHONY: typecheck-pages
typecheck-pages: ## Run @sentropic/pages svelte-check type checks (standalone lock, container scratch copy; ENV inert, no compose stack)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR)/packages/pages:/work" $(PAGES_HEADER_MOUNT) $(PAGES_NODE_IMAGE) sh -lc 'set -eu; $(PAGES_TEST_INSTALL); npm run typecheck'

.PHONY: lint-pages
lint-pages: ## Lint @sentropic/pages with warnings as errors (standalone lock, container scratch copy; ENV inert, no compose stack)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR)/packages/pages:/work" $(PAGES_HEADER_MOUNT) $(PAGES_NODE_IMAGE) sh -lc 'set -eu; $(PAGES_TEST_INSTALL); ./node_modules/.bin/svelte-check --tsconfig ./tsconfig.json --fail-on-warnings'

# AppArmor confinement is the default: the test container runs under the
# host's default profile (no --security-opt). LOCAL OPT-IN ONLY: on hosts
# whose AppArmor mediation denies container parent-to-child signalling
# (kill EACCES), v0-server's SIGTERM entry-point test cannot signal its
# spawned baseline server; set PAGES_TEST_APPARMOR=unconfined locally to
# relax confinement for this test container only. Off by default, and the
# recipe refuses it when CI is set: CI never sets it and always runs
# confined.
PAGES_TEST_APPARMOR ?=
PAGES_APPARMOR_OPT = $(if $(filter unconfined,$(PAGES_TEST_APPARMOR)),--security-opt apparmor=unconfined)
.PHONY: test-pages
test-pages: ## Run @sentropic/pages node --test suites (standalone lock; DB suites self-skip without DATABASE_URL; SCOPE=<test files> narrows; PAGES_TEST_APPARMOR=unconfined local-only AppArmor opt-in, off by default; ENV inert, no compose stack)
	@test -z "$(PAGES_TEST_APPARMOR)" || test "$(PAGES_TEST_APPARMOR)" = unconfined || { echo "PAGES_TEST_APPARMOR must be empty or 'unconfined' (got '$(PAGES_TEST_APPARMOR)')"; exit 1; }
	@test -z "$${CI:-}" || test -z "$(PAGES_TEST_APPARMOR)" || { echo "PAGES_TEST_APPARMOR is a local-only opt-in; CI always runs confined"; exit 1; }
	@docker run --rm $(PAGES_APPARMOR_OPT) -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache $(PAGES_CHROMIUM_ENV) -v "$(CURDIR)/packages/pages:/work" $(PAGES_HEADER_MOUNT) -v "$(CURDIR)/Makefile:/repo/Makefile:ro" $(PAGES_NODE_IMAGE) sh -lc 'set -eu; $(PAGES_TEST_INSTALL); cp /repo/Makefile /tmp/ws/Makefile; npm run build; scope="$(SCOPE)"; if [ -n "$$scope" ]; then node scripts/run-pages-tests.mjs --scope "$$scope"; else node scripts/run-pages-tests.mjs; fi'

.PHONY: lock-pages
lock-pages: ## Update @sentropic/pages standalone lockfile (forbidden in CI; ENV inert, no compose stack)
	@test -z "$${CI:-}" || { echo 'Lock authoring is forbidden in CI'; exit 1; }
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e CI -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace" -w /workspace $(PAGES_NODE_IMAGE) sh -lc 'node /workspace/scripts/ci/lock-authoring.mjs --write-locks lock --prefix /workspace/packages/pages --no-workspaces'

.PHONY: pack-artifacts
pack-artifacts: build-artifacts ## Pack @sentropic/artifacts tarball without publishing (L-5a proof)
	$(call manifest_guard_pack,artifacts)

.PHONY: publish-artifacts
publish-artifacts: build-artifacts ## Publish @sentropic/artifacts from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/artifacts \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,artifacts,--access public)'

.PHONY: publish-artifacts-token
publish-artifacts-token: build-artifacts ## Publish @sentropic/artifacts using NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-artifacts in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/artifacts \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,artifacts,--access public --provenance=false)'

.PHONY: probe-artifacts-packed-consumer
probe-artifacts-packed-consumer: probe-artifacts-packed-example ## Second-host packed-consumer proof of the @sentropic/artifacts tarball (L-5e proof)
	@rm -f tmp/artifacts-pack/*.tgz tmp/artifacts-platform-pack/*.tgz
	@$(MAKE) pack-mcp-platform PACK_DESTINATION=tmp/artifacts-platform-pack ENV=$(ENV)
	@$(MAKE) pack-artifacts PACK_DESTINATION=tmp/artifacts-pack ENV=$(ENV)
	@cp tmp/artifacts-platform-pack/*.tgz tmp/artifacts-pack/
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache $(LOCKED_INSTALL_MOUNTS) -v "$(CURDIR)/tmp/artifacts-pack:/pack:ro" -v "$(CURDIR)/packages/artifacts/probe:/probe:ro" $(ARTIFACTS_RUN_IMAGE) sh -lc 'set -eu; consumer="$$(mktemp -d)"; cd "$$consumer"; npm init -y >/dev/null 2>&1; node /workspace/scripts/ci/locked-consumer.mjs /pack/*.tgz --no-save --no-audit --no-fund >/dev/null; cp /probe/packed-consumer.mjs /probe/adapter-consumer.mjs /probe/host.mjs ./; node ./packed-consumer.mjs; node /workspace/scripts/ci/locked-consumer.mjs /pack/*.tgz @aws-sdk/client-s3@3.1095.0 pg@8.22.0 --no-save --no-audit --no-fund >/dev/null; node ./adapter-consumer.mjs'

.PHONY: probe-artifacts-packed-example
probe-artifacts-packed-example: build-artifacts ## Compile the packed host example and optional host error mapper types
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace" -w /workspace $(ARTIFACTS_RUN_IMAGE) node --test packages/artifacts/probe/packed-example.test.mjs

.PHONY: test-mcp-platform
test-mcp-platform: build-mcp-platform ## Run @sentropic/mcp-platform tests (builds dist first for the packaged test, BR1a-EX3)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-platform $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-platform $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/mcp-platform/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.0 typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-platform $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: api-extract-mcp-platform
api-extract-mcp-platform: install-internal-packages ## Verify public API reports incl. ./memory; API_EXTRACT_LOCAL=1 regenerates reports explicitly (CI defaults to strict verification)
	@case " $(origin LLM_MESH_NODE_IMAGE) " in " command line "|" environment override ") test "$(LLM_MESH_NODE_IMAGE)" = "$(MEMORY_L5_NODE_IMAGE)" || { echo "ERROR: LLM_MESH_NODE_IMAGE from the command line (or make -e) must equal the frozen MEMORY_L5_NODE_IMAGE" >&2; exit 1; };; esac
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-platform $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist node_modules temp'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-platform $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache cp ../../tools/memory-mcp-l5/artifacts/toolchain/toolchain.package.json "$$tool_dir/package.json"; cp ../../tools/memory-mcp-l5/artifacts/toolchain/toolchain.package-lock.json "$$tool_dir/package-lock.json"; npm_config_cache=/tmp/npm-cache npm ci --prefix "$$tool_dir" --no-audit --no-fund >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules temp" EXIT; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json; "$$tool_dir/node_modules/.bin/api-extractor" run $(if $(filter 1,$(API_EXTRACT_LOCAL)),--local); "$$tool_dir/node_modules/.bin/api-extractor" run $(if $(filter 1,$(API_EXTRACT_LOCAL)),--local) --config api-extractor.memory.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-platform $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules temp'

.PHONY: pack-mcp-platform
pack-mcp-platform: $(ARTIFACTS_PLATFORM_BUILD) ## Validate @sentropic/mcp-platform npm package contents without publishing
	$(call manifest_guard_pack,mcp-platform)

.PHONY: probe-mcp-platform-clean-consumer
probe-mcp-platform-clean-consumer: ## Clean-consumer install+import probe of the packed @sentropic/mcp-platform tarball (R2-M4 UAT, BR1a-EX3)
	@rm -rf tmp/mcp-platform-probe
	@$(MAKE) pack-mcp-platform PACK_DESTINATION=tmp/mcp-platform-probe ENV=$(ENV)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache $(LOCKED_INSTALL_MOUNTS) -v "$(CURDIR)/tmp/mcp-platform-probe:/pack:ro" $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; consumer="$$(mktemp -d)"; cd "$$consumer"; npm init -y >/dev/null 2>&1; node /workspace/scripts/ci/locked-consumer.mjs /pack/*.tgz --no-save --no-audit --no-fund >/dev/null 2>&1; node --input-type=module -e "let fetchCalls = 0; globalThis.fetch = async () => { fetchCalls += 1; throw new Error('"'"'network must not be used'"'"'); }; const { TOOL_CONFIGURATION_PLATFORM_VERSION, canonicalJson, compileToolConfiguration, computeCompatibilityDigest, computeHandlersDigest, computeManifestDigest, computePayloadDigest, sha256Hex } = await import('"'"'@sentropic/mcp-platform/tool-configuration'"'"'); const manifest = { appId: '"'"'probe-app'"'"', providerId: '"'"'probe-provider'"'"', version: '"'"'0.0.0'"'"', displayName: '"'"'Probe'"'"', resources: [], tools: [{ kind: '"'"'tool'"'"', name: '"'"'probe_tool'"'"', description: '"'"'Probe tool.'"'"', requiredScopes: ['"'"'probe:use'"'"'], requiredClaims: [], inputSchema: { type: '"'"'object'"'"' }, outputSchema: { type: '"'"'object'"'"' }, redactionClass: '"'"'low'"'"', mutability: '"'"'read-only'"'"', mutatesExternalSystem: false, idempotency: { required: false }, gates: { requiresElicitation: false, requiresHumanConfirmation: false, requiresPrincipalGate: false } }], prompts: [], authz: { requiredClaims: [], scopes: ['"'"'probe:use'"'"'], tenantResolution: '"'"'connector-instance'"'"' }, audit: { eventKinds: ['"'"'invoke'"'"'] }, durability: {} }; const handlers = { '"'"'local-probe'"'"': { handlerId: '"'"'local-probe'"'"', capabilityRef: '"'"'probe_tool'"'"', configSchema: { type: '"'"'object'"'"', properties: { maxResults: { type: '"'"'integer'"'"', minimum: 1, maximum: 100 } }, required: ['"'"'maxResults'"'"'], additionalProperties: false } } }; const snapshot = { schemaVersion: '"'"'v1'"'"', providerId: '"'"'probe-provider'"'"', revision: '"'"'rev-1'"'"', manifestDigest: computeManifestDigest(manifest), providerVersion: '"'"'0.0.0'"'"', platformVersion: TOOL_CONFIGURATION_PLATFORM_VERSION, compatibilityDigest: computeCompatibilityDigest(manifest), handlersDigest: computeHandlersDigest(handlers), provenance: { approvalRef: '"'"'approval-probe-1'"'"', revision: '"'"'rev-1'"'"', manifestDigest: computeManifestDigest(manifest), reviewedBy: ['"'"'probe-owner'"'"'] }, bindings: [{ toolName: '"'"'probe_tool'"'"', capabilityRef: '"'"'probe_tool'"'"', handlerId: '"'"'local-probe'"'"', values: { maxResults: 5 } }] }; snapshot.provenance.payloadDigest = computePayloadDigest(snapshot); const result = compileToolConfiguration({ snapshot: snapshot, manifest: manifest, handlers: handlers, compatibilityDigest: computeCompatibilityDigest(manifest) }); if (!result.ok) { console.error(JSON.stringify(result.diagnostics)); process.exit(1); } console.log('"'"'CLEAN_CONSUMER_OK payloadDigest='"'"' + result.config.payloadDigest + '"'"' handlersDigest='"'"' + result.config.handlersDigest + '"'"' compiledDigest='"'"' + sha256Hex(canonicalJson(result.config)) + '"'"' fetchCalls='"'"' + fetchCalls); const expectedPayload = '"'"'eb0d45a5a342e09fc9953e3060f5156f7cdffc3504ce7933672bf42839b15c9a'"'"'; const expectedHandlers = '"'"'163e199a420dd97b7832368ab70bd6e572ca7b03b3d217a686526abeeef206b8'"'"'; const expectedCompiled = '"'"'924c6c18c005b532eac9ba3937047dc718f2ccb7771f2de8f015b24a586aca41'"'"'; const compiledDigest = sha256Hex(canonicalJson(result.config)); if (result.config.payloadDigest !== expectedPayload || result.config.handlersDigest !== expectedHandlers || compiledDigest !== expectedCompiled || fetchCalls !== 0) { console.error(JSON.stringify({ payload: result.config.payloadDigest, handlers: result.config.handlersDigest, compiled: compiledDigest, fetchCalls })); process.exit(1); }; const { createProviderRegistry } = await import('"'"'@sentropic/mcp-platform/registry'"'"'); const registry = createProviderRegistry(); const adapter = { appId: '"'"'probe-app'"'"' }; registry.register({ manifest: manifest, adapter: adapter, parameterSchema: { properties: {} }, handlers: handlers, requiredPorts: [], provenance: snapshot.provenance, toolValues: { '"'"'probe_tool'"'"': { handlerId: '"'"'local-probe'"'"', values: { maxResults: 5 } } } }); registry.select(['"'"'probe-provider'"'"']); registry.configure('"'"'probe-provider'"'"', {}); const compiled = registry.compile({ bindings: {}, compatibility: { '"'"'probe-provider'"'"': { manifestDigest: computeManifestDigest(manifest) } } }); if (!compiled.ok) { console.error(JSON.stringify(compiled.diagnostics)); process.exit(1); } if (compiled.registry.resolveTool('"'"'probe_tool'"'"') === undefined) { console.error('"'"'registry resolve failed'"'"'); process.exit(1); }"'

.PHONY: publish-mcp-platform
publish-mcp-platform: build-mcp-platform ## Publish @sentropic/mcp-platform from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/mcp-platform \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,mcp-platform,--access public)'

.PHONY: publish-mcp-platform-token
publish-mcp-platform-token: build-mcp-platform ## Publish @sentropic/mcp-platform using NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-mcp-platform in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/mcp-platform \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,mcp-platform,--access public --provenance=false)'

.PHONY: pack-connector-host
pack-connector-host: build-connector-host ## Validate @sentropic/connector-host npm package contents without publishing
	$(call manifest_guard_pack,connector-host)

.PHONY: publish-connector-host
publish-connector-host: build-connector-host ## Publish @sentropic/connector-host from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/connector-host \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,connector-host,--access public)'

.PHONY: publish-connector-host-token
publish-connector-host-token: build-connector-host ## Publish @sentropic/connector-host using NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-connector-host in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/connector-host \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,connector-host,--access public --provenance=false)'

.PHONY: publish-skills
publish-skills: build-skills ## Publish @sentropic/skills from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/skills \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,skills,--access public)'

.PHONY: publish-skills-token
publish-skills-token: build-skills ## Publish @sentropic/skills using NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-skills in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/skills \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,skills,--access public --provenance=false)'

.PHONY: typecheck-auth-ui
typecheck-auth-ui: ## Run @sentropic/auth-ui type checks
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/auth-ui $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node @simplewebauthn/browser@13.2.2 svelte@5.55.7 >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/@simplewebauthn" node_modules/@simplewebauthn; ln -sfn "$$tool_dir/node_modules/svelte" node_modules/svelte; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'

.PHONY: build-auth-ui
build-auth-ui: ## Build @sentropic/auth-ui dist package
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/auth-ui $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/auth-ui $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node @simplewebauthn/browser@13.2.2 svelte@5.55.7 >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/@simplewebauthn" node_modules/@simplewebauthn; ln -sfn "$$tool_dir/node_modules/svelte" node_modules/svelte; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'

.PHONY: pack-auth-ui
pack-auth-ui: build-auth-ui ## Validate @sentropic/auth-ui npm package contents without publishing
	$(call manifest_guard_pack,auth-ui)

.PHONY: publish-auth-ui
publish-auth-ui: build-auth-ui ## Publish @sentropic/auth-ui from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/auth-ui \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,auth-ui,--access public)'

.PHONY: publish-auth-ui-token
publish-auth-ui-token: build-auth-ui ## Publish @sentropic/auth-ui using NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-auth-ui in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/auth-ui \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,auth-ui,--access public --provenance=false)'

# BR-PKG-EX1 (Makefile exception): publish-chat-ui transiently rewrites package.json to dist-form,
# runs the guarded tarball publication (BRCI-EX1), then restores the src-form package.json.
# The committed repo package.json always stays src-form (exports -> ./src/...).

.PHONY: publish-chat-ui
publish-chat-ui: build-chat-ui ## Publish @sentropic/chat-ui from CI OIDC trusted publishing (dist-form tarball via transient package.json rewrite — BR-PKG-EX1)
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/chat-ui \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; cp package.json /tmp/pkg-src-backup.json; trap "cp /tmp/pkg-src-backup.json package.json" EXIT; node scripts/make-publish-pkgjson.mjs --write; export MANIFEST_ORIGINAL_SOURCE=/tmp/pkg-src-backup.json; $(call manifest_guard_publish,chat-ui,--access public)'

.PHONY: publish-chat-ui-token
publish-chat-ui-token: build-chat-ui ## Publish @sentropic/chat-ui using a token read from NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-chat-ui in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/chat-ui \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; cp package.json /tmp/pkg-src-backup.json; trap "cp /tmp/pkg-src-backup.json package.json" EXIT; node scripts/make-publish-pkgjson.mjs --write; export MANIFEST_ORIGINAL_SOURCE=/tmp/pkg-src-backup.json; $(call manifest_guard_publish,chat-ui,--access public --provenance=false)'

.PHONY: typecheck-cowork-bridge
typecheck-cowork-bridge: ## Run @sentropic/cowork-bridge type checks
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/cowork-bridge $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/cowork-bridge $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node svelte@5.55.7 >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/svelte" node_modules/svelte; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'

.PHONY: test-cowork-bridge
test-cowork-bridge: ## Run @sentropic/cowork-bridge tests
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/cowork-bridge $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/cowork-bridge $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node svelte@5.55.7 >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn "$$tool_dir/node_modules/svelte" node_modules/svelte; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/vitest" run tests --environment node'

.PHONY: build-cowork-bridge
build-cowork-bridge: ## Build @sentropic/cowork-bridge dist package
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/cowork-bridge $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/cowork-bridge $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node svelte@5.55.7 >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/svelte" node_modules/svelte; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'

.PHONY: pack-cowork-bridge
pack-cowork-bridge: build-cowork-bridge ## Validate @sentropic/cowork-bridge npm package contents without publishing
	$(call manifest_guard_pack,cowork-bridge)

.PHONY: publish-cowork-bridge
publish-cowork-bridge: build-cowork-bridge ## Publish @sentropic/cowork-bridge from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/cowork-bridge \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,cowork-bridge,--access public)'

.PHONY: publish-cowork-bridge-token
publish-cowork-bridge-token: build-cowork-bridge ## Publish @sentropic/cowork-bridge using a token read from NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-cowork-bridge in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/cowork-bridge \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,cowork-bridge,--access public --provenance=false)'

# --- @sentropic/harness (BR42h-EX1: additive lane; tooling-only, pure-TS, node test env) ---
.PHONY: typecheck-harness test-harness build-harness pack-harness
typecheck-harness: ## Run @sentropic/harness type checks
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/harness $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/harness $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/@types" node_modules/@types; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'

test-harness: ## Run @sentropic/harness tests
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/harness $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/harness $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node >/dev/null; echo "vitest $$("$$tool_dir/node_modules/.bin/vitest" --version)"; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn "$$tool_dir/node_modules/@types" node_modules/@types; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/vitest" run tests --environment node'

build-harness: ## Build @sentropic/harness dist package
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/harness $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/harness $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/@types" node_modules/@types; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'

pack-harness: build-harness ## Validate @sentropic/harness npm package contents without publishing
	$(call manifest_guard_pack,harness)

.PHONY: publish-harness
publish-harness: build-harness ## Publish @sentropic/harness from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/harness \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,harness,--access public)'

.PHONY: publish-harness-token
publish-harness-token: build-harness ## Publish @sentropic/harness using NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-harness in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/harness \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,harness,--access public --provenance=false)'

# --- @sentropic/local-scheduler (BR-LSCH-EX1a/EX1a': Lot S1 core package; pure-TS, zero-Python, node test env) ---
.PHONY: typecheck-local-scheduler test-local-scheduler build-local-scheduler pack-local-scheduler
typecheck-local-scheduler: ## Run @sentropic/local-scheduler type checks (src + tests)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/local-scheduler $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/local-scheduler $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn "$$tool_dir/node_modules/@types" node_modules/@types; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.test.json'

test-local-scheduler: ## Run @sentropic/local-scheduler tests
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/local-scheduler $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/local-scheduler $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node >/dev/null; echo "vitest $$("$$tool_dir/node_modules/.bin/vitest" --version)"; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn "$$tool_dir/node_modules/@types" node_modules/@types; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/vitest" run tests --environment node'

build-local-scheduler: ## Build @sentropic/local-scheduler dist package
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/local-scheduler $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/local-scheduler $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/@types" node_modules/@types; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'

pack-local-scheduler: build-local-scheduler ## Validate @sentropic/local-scheduler npm package contents without publishing
	$(call manifest_guard_pack,local-scheduler)

.PHONY: test-local-scheduler-systemd-ci publish-local-scheduler publish-local-scheduler-token qualify-local-scheduler-host
LOCAL_SCHEDULER_SYSTEMD_NODE_IMAGE ?= node:24-bookworm-slim@sha256:0e2646ab57e77b7a384a0cb59b6815b182c77e1f9c3ba36bd8435bd9c4e6680e
LOCAL_SCHEDULER_SYSTEMD_IMAGE ?= sentropic-local-scheduler-systemd-ci:$(ENV)
test-local-scheduler-systemd-ci: build-local-scheduler ## Run @sentropic/local-scheduler systemd --user lifecycle suite in Docker (BR-LSCH-EX1b)
	@docker build --build-arg NODE_IMAGE="$(LOCAL_SCHEDULER_SYSTEMD_NODE_IMAGE)" -f packages/local-scheduler/Dockerfile.systemd-ci -t "$(LOCAL_SCHEDULER_SYSTEMD_IMAGE)" packages/local-scheduler
	@set -eu; cid="$$(docker run -d --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock -v "$(CURDIR):/workspace" -w /workspace/packages/local-scheduler "$(LOCAL_SCHEDULER_SYSTEMD_IMAGE)")"; \
	trap 'docker rm -f "$$cid" >/dev/null 2>&1 || true' EXIT; \
	for i in $$(seq 1 40); do \
		st="$$(docker exec "$$cid" systemctl is-system-running 2>/dev/null || true)"; \
		if [ "$$st" = running ] || [ "$$st" = degraded ]; then break; fi; \
		sleep 0.25; \
	done; \
	docker exec "$$cid" systemctl start user@1000.service; \
	for i in $$(seq 1 20); do \
		if docker exec -u 1000:1000 -e XDG_RUNTIME_DIR=/run/user/1000 -e DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus "$$cid" systemctl --user show --property=Version --value >/dev/null 2>&1; then break; fi; \
		sleep 0.25; \
	done; \
	docker exec "$$cid" sh -lc 'set -eu; rm -rf /home/node/pkg && mkdir -p /home/node/pkg && cp -a /workspace/packages/local-scheduler/package.json /workspace/packages/local-scheduler/dist /workspace/packages/local-scheduler/tests /home/node/pkg/ && chmod 0755 /home/node && chown -R 1000:1000 /home/node/pkg && chmod -R go-w /home/node/pkg'; \
	docker exec -u 1000:1000 -e HOME=/home/node -e XDG_RUNTIME_DIR=/run/user/1000 -e DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus -w /home/node/pkg "$$cid" sh -lc 'set -eu; if command -v python3 >/dev/null 2>&1; then exit 1; fi; node tests/fixtures/systemd-ci-suite.mjs'

publish-local-scheduler: build-local-scheduler ## Publish @sentropic/local-scheduler from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/local-scheduler \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,local-scheduler,--access public)'

publish-local-scheduler-token: build-local-scheduler ## Publish @sentropic/local-scheduler using NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-local-scheduler in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/local-scheduler \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,local-scheduler,--access public --provenance=false)'

qualify-local-scheduler-host: build-local-scheduler ## Opt-in host-only qualification for @sentropic/local-scheduler (BR-LSCH-EX2; never run in CI)
	@node packages/local-scheduler/tests/fixtures/qualify-host.mjs

IDP_SYNC_KUBECTL_IMAGE := registry.k8s.io/kubectl:v1.35.0@sha256:0bb95b2a450875fc8ceaea2f9987a99fe27c228846e2e00b93b65ebb0d59034e
# Node-tag step 1 (owner option B): dedicated digest-pinned images replace the
# `$(LLM_MESH_NODE_IMAGE)@sha256:...` concatenations. Same digest bytes, no
# Makefile:115 change, no L5 identity change; step 2 pins the shared default.
IDP_SYNC_NODE_IMAGE := node:24-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6
ARTIFACT_CONTENT_NODE_IMAGE := ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd
ARTIFACT_DATA_GUARD_NODE_IMAGE := ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd
include deploy/ci/artifact-content/tests.mk
include deploy/ci/preprod-a4/targets.mk
include deploy/ci/artifact-data-guard/targets.mk

.PHONY: test-artifact-content
test-artifact-content: ## Qualify content process behavior, types and lint on the API test executor
	@$(MAKE) test-api-endpoints SCOPE=apps/artifact-content/tests API_TEST_ARGS="--config ../apps/artifact-content/vitest.config.ts --no-file-parallelism" API_TEST_WORKERS=1 ENV=$(ENV)
	@$(API_TEST_RUN) api sh -lc 'npx --no-install tsc --project ../apps/artifact-content/tsconfig.json && cd /workspace/apps/artifact-content && npx --no-install eslint src tests'

.PHONY: test-app-cluster-mesh
APP_CLUSTER_MESH_ARGS ?= --no-file-parallelism
test-app-cluster-mesh: test-artifact-content ## Retain the app topic host, reader and catalogue receiving gates
	@$(MAKE) test-api-endpoints SCOPE="tests/services/catalog tests/services/catalog-characterization.spec.ts tests/api/cluster-mesh-catalog.test.ts tests/api/catalog-auth-context.test.ts tests/api/artifacts-host-credentials.test.ts tests/api/app-mcp-registry.test.ts tests/api/app-mcp-installed.test.ts tests/api/app-artifacts-transport.test.ts tests/api/artifacts-reader-activation.test.ts tests/api/artifacts-host-activation-store.test.ts tests/api/artifacts-host-publication.test.ts tests/api/artifacts-host-migrations.test.ts tests/api/artifacts-host-recovery.test.ts tests/api/cluster-mesh-resources.test.ts tests/api/cluster-mesh-namespace-inventory.test.ts tests/api/cluster-mesh-session.test.ts tests/unit/auth/session-manager.test.ts" API_TEST_WORKERS=1 API_TEST_ARGS="$(APP_CLUSTER_MESH_ARGS)" ENV=$(ENV)

.PHONY: test-pages-prod
test-pages-prod: ## Check the sequenced operator without cluster access
	@case "$(ENV)" in test-*) ;; *) exit 1 ;; esac
	@KUBECONFIG=/dev/null nice -n 19 node --test --test-concurrency=1 scripts/ci/pages-prod.test.mjs

.PHONY: test-idp-sync-selftest
test-idp-sync-selftest: test-pages-prod ## Build and check the IdP sync bundles locally without cluster access (BR45-EX1)
	@case "$(ENV)" in test-*) ;; *) echo "ERROR: use ENV=test-*"; exit 1 ;; esac
	@set -eu; rendered="$$(mktemp -d)"; trap 'rm -rf "$$rendered"' EXIT; \
	for tier in prod preprod; do \
		docker run --rm --network none -v "$(CURDIR)/deploy/k8s:/workspace/deploy/k8s:ro" \
			$(IDP_SYNC_KUBECTL_IMAGE) kustomize /workspace/deploy/k8s/overlays/$$tier/idp-identity-sync > "$$rendered/$$tier.yaml"; \
		docker run --rm --network none -v "$(CURDIR)/deploy/k8s:/workspace/deploy/k8s:ro" \
			$(IDP_SYNC_KUBECTL_IMAGE) kustomize /workspace/deploy/k8s/overlays/$$tier > "$$rendered/$$tier-parent.yaml"; \
	done; \
	docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp \
		-v "$(CURDIR)/deploy:/workspace/deploy:ro" -v "$(CURDIR)/.github:/workspace/.github:ro" \
		-v "$(CURDIR)/Makefile:/workspace/Makefile:ro" -v "$$rendered:/rendered:ro" -w /workspace \
		$(LOCKED_INSTALL_MOUNTS) \
		$(IDP_SYNC_NODE_IMAGE) \
		sh -ec 'node /workspace/scripts/ci/locked-tools.mjs --prefix /tmp/idp-tools --ignore-scripts --no-audit --no-fund yaml@2.8.1 >/dev/null; node deploy/ci/idp-identity-sync/idp-sync.selftest.mjs'

.PHONY: test-idp-sync-sql
test-idp-sync-sql: ## Test isolated IdP SQL and imported-client authorize acceptance (BR45-EX1/EX2)
	@case "$(ENV)" in test-*) ;; *) echo "ERROR: use ENV=test-*"; exit 1 ;; esac
	@set -eu; acceptance="$$(mktemp -d)"; trap 'rm -rf "$$acceptance"' EXIT; \
	docker run --rm --network none --tmpfs /tmp:rw,exec \
		-v "$(CURDIR)/api/drizzle:/workspace/api/drizzle:ro" \
		-v "$(CURDIR)/deploy:/workspace/deploy:ro" \
		-v "$$acceptance:/acceptance" \
		--entrypoint sh postgres:17-alpine@sha256:b0f9560a2de083e2cc7382e75f808c7381a32852a7ec49117deedb300e552b24 \
		/workspace/deploy/ci/idp-identity-sync/sql-test.sh; \
	docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR)/deploy:/workspace/deploy:ro" \
		-v "$(CURDIR)/packages/auth-hono/src:/workspace/packages/auth-hono/src:ro" \
		-v "$(CURDIR)/packages/auth-hono/package.json:/workspace/packages/auth-hono/package.json:ro" \
		$(LOCKED_INSTALL_MOUNTS) \
		-v "$$acceptance:/acceptance:ro" -w /workspace \
		$(IDP_SYNC_NODE_IMAGE) \
		sh -ec 'node /workspace/scripts/ci/locked-tools.mjs --prefix /tmp/idp-tools --ignore-scripts --no-audit --no-fund tsx@4.20.6 >/dev/null; /tmp/idp-tools/node_modules/.bin/tsx deploy/ci/idp-identity-sync/authorize.selftest.mjs'

.PHONY: scope-check
include docs/governance/kit/artifact-weight.mk

ifneq ($(filter $(ENV),test-ci10-b test-ci-ten-minute-proof test-861-int test-861-gaps test-sec-zod4 test-artifacts-021 test-artifacts-022 test-e2-int test-mem-batch1 test-mem-e10 test-mem-e10-fin test-resync-752 test-llm-judge test-mem-e11 test-mem-e11b test-mem-release test-artifact-weight test-memory-mcp),)
scope-check: ## Advisory C2 scope-check via the installed host harness (BR861-EX1, BR01-EX2)
	@files="$$( { git diff --cached --name-only $(SCOPE_BASE); git diff --name-only $(SCOPE_BASE); } | sort -u | paste -sd, - )"; \
	harness check scope --branch-md "$(CURDIR)/BRANCH.md" --staged-files "$$files"
else
scope-check: build-harness ## Advisory C2 scope-check of local changes (staged+unstaged) vs BRANCH.md (BR42h-EX1)
	@files="$$( { git diff --cached --name-only; git diff --name-only; } | sort -u | paste -sd, - )"; \
	docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/harness $(LLM_MESH_NODE_IMAGE) node dist/bin/harness.js check scope --branch-md /workspace/BRANCH.md --staged-files "$$files"
endif

.PHONY: typecheck-cowork-desktop
typecheck-cowork-desktop: ## Run @sentropic/cowork-desktop type checks
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/cowork-desktop $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/cowork-desktop $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node svelte@5.55.7 "@sentropic/chat-core@0.3.0" >/dev/null; mkdir -p node_modules/@sentropic; ln -sfn ../../../cowork-bridge node_modules/@sentropic/cowork-bridge; ln -sfn "$$tool_dir/node_modules/@sentropic/chat-core" node_modules/@sentropic/chat-core; ln -sfn "$$tool_dir/node_modules/@types" node_modules/@types;ln -sfn "$$tool_dir/node_modules/svelte" node_modules/svelte; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'

.PHONY: test-cowork-desktop
test-cowork-desktop: ## Run @sentropic/cowork-desktop tests
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/cowork-desktop $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/cowork-desktop $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node svelte@5.55.7 "@sentropic/chat-core@0.3.0" >/dev/null; mkdir -p node_modules/@sentropic; ln -sfn ../../../cowork-bridge node_modules/@sentropic/cowork-bridge; ln -sfn "$$tool_dir/node_modules/@sentropic/chat-core" node_modules/@sentropic/chat-core; ln -sfn "$$tool_dir/node_modules/@types" node_modules/@types;ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn "$$tool_dir/node_modules/svelte" node_modules/svelte; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/vitest" run tests --environment node'

.PHONY: build-cowork-desktop
build-cowork-desktop: ## Build @sentropic/cowork-desktop dist package
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/cowork-desktop $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/cowork-desktop $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node svelte@5.55.7 "@sentropic/chat-core@0.3.0" >/dev/null; mkdir -p node_modules/@sentropic; ln -sfn ../../../cowork-bridge node_modules/@sentropic/cowork-bridge; ln -sfn "$$tool_dir/node_modules/@sentropic/chat-core" node_modules/@sentropic/chat-core; ln -sfn "$$tool_dir/node_modules/@types" node_modules/@types;ln -sfn "$$tool_dir/node_modules/svelte" node_modules/svelte; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'

.PHONY: pack-cowork-desktop
pack-cowork-desktop: build-cowork-desktop ## Validate @sentropic/cowork-desktop npm package contents without publishing
	$(call manifest_guard_pack,cowork-desktop)

.PHONY: publish-cowork-desktop
publish-cowork-desktop: build-cowork-desktop ## Publish @sentropic/cowork-desktop from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/cowork-desktop \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,cowork-desktop,--access public)'

.PHONY: publish-cowork-desktop-token
publish-cowork-desktop-token: build-cowork-desktop ## Publish @sentropic/cowork-desktop using a token read from NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-cowork-desktop in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/cowork-desktop \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,cowork-desktop,--access public --provenance=false)'

# Windows .exe packaging installs osslsigncode + zip via apt-get (needs Debian + root).
COWORK_DESKTOP_NODE_IMAGE ?= node:24-bookworm-slim@sha256:0e2646ab57e77b7a384a0cb59b6815b182c77e1f9c3ba36bd8435bd9c4e6680e
.PHONY: package-desktop-windows
package-desktop-windows: ## Build the signable single Windows .exe for @sentropic/cowork-desktop (BR41a Lot 5). Signing is gated on COWORK_SIGN_PFX (+ COWORK_SIGN_PASS); skipped with a warning if absent.
	@echo "📦 Packaging @sentropic/cowork-desktop -> single Windows .exe (esbuild + @yao-pkg/pkg + osslsigncode)…"
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/cowork-desktop $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules build'
	@docker run --rm \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e COWORK_SIGN_PFX="$${COWORK_SIGN_PFX:-}" \
		-e COWORK_SIGN_PASS="$${COWORK_SIGN_PASS:-}" \
		-e COWORK_SIGN_TS_URL="$${COWORK_SIGN_TS_URL:-}" \
		$(if $(COWORK_SIGN_PFX),-v "$(COWORK_SIGN_PFX):$(COWORK_SIGN_PFX):ro",) \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/cowork-desktop \
		$(COWORK_DESKTOP_NODE_IMAGE) sh -lc 'set -eu; \
			export DEBIAN_FRONTEND=noninteractive; \
			apt-get update -qq >/dev/null && apt-get install -y -qq --no-install-recommends osslsigncode zip ca-certificates >/dev/null; \
			tool_dir="$$(mktemp -d)"; \
			node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund esbuild@0.25.10 @yao-pkg/pkg@6.9.0 typescript@5.4.5 @types/node svelte@5.55.7 "@sentropic/chat-core@0.3.0" >/dev/null; \
			mkdir -p node_modules/@sentropic node_modules/.bin; \
			ln -sfn ../../../cowork-bridge node_modules/@sentropic/cowork-bridge; \
			ln -sfn "$$tool_dir/node_modules/@sentropic/chat-core" node_modules/@sentropic/chat-core; \
			ln -sfn "$$tool_dir/node_modules/@types" node_modules/@types; \
			ln -sfn "$$tool_dir/node_modules/svelte" node_modules/svelte; \
			ln -sfn "$$tool_dir/node_modules/esbuild" node_modules/esbuild; \
			ln -sfn "$$tool_dir/node_modules/.bin/pkg" node_modules/.bin/pkg; \
			export PATH="$$PWD/node_modules/.bin:$$tool_dir/node_modules/.bin:$$PATH"; \
			export NODE_PATH="$$tool_dir/node_modules"; \
			node packaging/package-windows.mjs; \
			rm -rf node_modules'
	@docker run --rm -e HOST_UID=$$(id -u) -e HOST_GID=$$(id -g) -v "$(CURDIR):/workspace" -w /workspace $(COWORK_DESKTOP_NODE_IMAGE) sh -lc 'chown -R "$$HOST_UID:$$HOST_GID" /workspace/packages/cowork-desktop/build /workspace/ui/static/cowork-desktop 2>/dev/null || true'
	@echo "✅ Windows .exe packaged in ui/static/cowork-desktop/"

.PHONY: install-internal-packages
install-internal-packages: ## Install workspace deps and link internal packages into node_modules (no api/ui)
	@$(ARTIFACTS_RUN) -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace" -w /workspace $(ARTIFACTS_RUN_IMAGE) sh -lc 'npm ci --workspace=packages/contracts --workspace=packages/events --workspace=packages/chat-core --workspace=packages/cluster-mesh --workspace=packages/flow --workspace=packages/mcp-platform --workspace=packages/connector-host --workspace=packages/artifacts --include-workspace-root --ignore-scripts --no-audit --no-fund'

.PHONY: build-contracts
build-contracts: install-internal-packages ## Build @sentropic/contracts dist package (standalone, no @sentropic deps)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace" -w /workspace/packages/contracts $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist && npm run build && npm run verify:dist'

.PHONY: build-events
build-events: build-contracts ## Build @sentropic/events dist package (depends on contracts dist)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace" -w /workspace/packages/events $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist && npx --no-install --offline tsc -p tsconfig.json'

.PHONY: build-chat-core
build-chat-core: build-events ## Build @sentropic/chat-core dist package (depends on contracts + events dist)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace" -w /workspace/packages/chat-core $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist && npx --no-install --offline tsc -p tsconfig.json'

.PHONY: build-chat-server
build-chat-server: build-chat-core ## Build @sentropic/chat-server dist package
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/chat-server $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/chat-server $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node hono@4.13.17 >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/hono" node_modules/hono; ln -sfn "$$tool_dir/node_modules/@types" node_modules/@types; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'

.PHONY: build-comments
build-comments: build-contracts ## Build @sentropic/comments dist package (depends on contracts dist)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace" -w /workspace/packages/comments $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist && npx --no-install --offline tsc -p tsconfig.json'

.PHONY: build-ubo-contracts
build-ubo-contracts: ## Build @sentropic/ubo-contracts (private, BR-59) dist package — no @sentropic deps
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace" -w /workspace/packages/ubo-contracts $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist && npx --no-install --offline tsc -p tsconfig.json'

.PHONY: typecheck-contracts
typecheck-contracts: install-internal-packages ## Run @sentropic/contracts type checks
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace" -w /workspace/packages/contracts $(LLM_MESH_NODE_IMAGE) sh -lc 'npx --no-install --offline tsc --noEmit -p tsconfig.json'

.PHONY: typecheck-events
typecheck-events: build-contracts ## Run @sentropic/events type checks (requires contracts dist)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace" -w /workspace/packages/events $(LLM_MESH_NODE_IMAGE) sh -lc 'npx --no-install --offline tsc --noEmit -p tsconfig.json'

.PHONY: typecheck-chat-core
typecheck-chat-core: build-events ## Run @sentropic/chat-core type checks (requires contracts+events dist)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace" -w /workspace/packages/chat-core $(LLM_MESH_NODE_IMAGE) sh -lc 'npx --no-install --offline tsc --noEmit -p tsconfig.json'

.PHONY: typecheck-chat-server
typecheck-chat-server: ## Run @sentropic/chat-server type checks
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/chat-server $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/chat-server $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node hono@4.13.17 >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/hono" node_modules/hono; ln -sfn "$$tool_dir/node_modules/@types" node_modules/@types; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'

.PHONY: typecheck-comments
typecheck-comments: build-contracts ## Run @sentropic/comments type checks (requires contracts dist)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace" -w /workspace/packages/comments $(LLM_MESH_NODE_IMAGE) sh -lc 'npx --no-install --offline tsc --noEmit -p tsconfig.json'

.PHONY: pack-contracts
pack-contracts: build-contracts ## Validate @sentropic/contracts npm package contents without publishing
	$(call manifest_guard_pack,contracts)

.PHONY: pack-events
pack-events: build-events ## Validate @sentropic/events npm package contents without publishing
	$(call manifest_guard_pack,events)

.PHONY: pack-chat-core
pack-chat-core: build-chat-core ## Validate @sentropic/chat-core npm package contents without publishing
	$(call manifest_guard_pack,chat-core)

.PHONY: pack-chat-server
pack-chat-server: build-chat-server ## Validate @sentropic/chat-server npm package contents without publishing
	$(call manifest_guard_pack,chat-server)

.PHONY: pack-comments
pack-comments: build-comments ## Validate @sentropic/comments npm package contents without publishing
	$(call manifest_guard_pack,comments)

.PHONY: pack-flow
pack-flow: build-flow ## Validate @sentropic/flow npm package contents without publishing
	$(call manifest_guard_pack,flow)

.PHONY: publish-contracts
publish-contracts: build-contracts ## Publish @sentropic/contracts from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/contracts \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,contracts,--access public)'

.PHONY: publish-contracts-token
publish-contracts-token: build-contracts ## Publish @sentropic/contracts using NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-contracts in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/contracts \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,contracts,--access public --provenance=false)'

.PHONY: publish-events
publish-events: build-events ## Publish @sentropic/events from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/events \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,events,--access public)'

.PHONY: publish-events-token
publish-events-token: build-events ## Publish @sentropic/events using NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-events in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/events \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,events,--access public --provenance=false)'

.PHONY: publish-chat-core
publish-chat-core: build-chat-core ## Publish @sentropic/chat-core from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/chat-core \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,chat-core,--access public)'

.PHONY: publish-chat-core-token
publish-chat-core-token: build-chat-core ## Publish @sentropic/chat-core using NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-chat-core in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/chat-core \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,chat-core,--access public --provenance=false)'

.PHONY: publish-chat-server
publish-chat-server: build-chat-server ## Publish @sentropic/chat-server from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/chat-server \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,chat-server,--access public)'

.PHONY: publish-chat-server-token
publish-chat-server-token: build-chat-server ## Publish @sentropic/chat-server using NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-chat-server in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/chat-server \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,chat-server,--access public --provenance=false)'

.PHONY: publish-comments
publish-comments: build-comments ## Publish @sentropic/comments from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/comments \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,comments,--access public)'

.PHONY: publish-comments-token
publish-comments-token: build-comments ## Publish @sentropic/comments using NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-comments in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/comments \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,comments,--access public --provenance=false)'

.PHONY: publish-flow
publish-flow: build-flow ## Publish @sentropic/flow from CI OIDC trusted publishing
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/flow \
		$(FLOW_NODE_IMAGE) sh -lc 'set -eu; $(call manifest_guard_publish,flow,--access public)'

.PHONY: publish-flow-token
publish-flow-token: build-flow ## Publish @sentropic/flow using NPM_TOKEN_FILE (bootstrap only; prefer OIDC publish-flow in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/flow \
		$(FLOW_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; $(call manifest_guard_publish,flow,--access public --provenance=false)'

.PHONY: lint
.NOTPARALLEL: lint
lint: prepare-node-workspace lint-ui lint-api ## Run all linters

.PHONY: lint-ui
lint-ui: build-chat-core up-ui ## Run UI linter
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -T ui npm run lint
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -T ui sh -lc 'chown -R '"$$(id -u):$$(id -g)"' /workspace/ui/node_modules/.vite 2>/dev/null || true'

.PHONY: lint-api
lint-api: prepare-node-workspace ## Run API linter
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps api npm run lint

.PHONY: format
format:
	$(COMPOSE_RUN_UI) npm run format
	$(COMPOSE_RUN_API) npm run format

.PHONY: format-check
format-check:
	$(COMPOSE_RUN_UI) npm run format:check
	$(COMPOSE_RUN_API) npm run format:check

.PHONY: audit
audit:
	@echo "Audit placeholder" && exit 0

# -----------------------------------------------------------------------------
# Testing
# -----------------------------------------------------------------------------
.PHONY: test
test: test-api test-ui test-e2e ## Run all tests

.PHONY: test-llm-mesh
test-llm-mesh: ## Run @sentropic/llm-mesh tests
	@$(ARTIFACTS_RUN) $(DOCKER_RUN_USER) -v "$(CURDIR):/workspace" -w /workspace/packages/llm-mesh $(ARTIFACTS_RUN_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/llm-mesh/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node >/dev/null; if [ -n "$$scope" ]; then NODE_PATH="$$tool_dir/node_modules" "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else NODE_PATH="$$tool_dir/node_modules" "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'

# BR04-EX1 — @sentropic/live-speech bench (r3 L3 bench lane; P1-5/P2-1).
# Compiles the session to a scratch dist (never committed), installs the pinned
# engine stack with --ignore-scripts (no cmake in the pinned image, so the native
# bridge cannot build there), then runs bench/run-local-bench.mjs. Without a
# provisioned models directory the bench records pending with the exact blocker
# (exit 2); a measured row requires the qualified host provisioning documented in
# bench/l3-g-native.receipt.json. OUT= selects the receipt path (default /tmp,
# outside the repo, so manual runs never dirty the tree).
.PHONY: bench-live-speech
bench-live-speech: ## Run @sentropic/live-speech bench (OUT=<receipt path>)
	@docker run --rm $(DOCKER_RUN_USER) -v "$(CURDIR):/workspace" -w /workspace/packages/live-speech $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; out="$(OUT)"; out="$${out:-/tmp/live-speech-docker-bench.receipt.json}"; tool_dir="$$(mktemp -d)"; trap "rm -rf $$tool_dir" EXIT; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --ignore-scripts --no-save --no-audit --no-fund typescript@5.4.5 @types/node faster-whisper-ts@1.2.1 onnxruntime-node@1.24.3 >/dev/null; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json --rootDir . --outDir "$$tool_dir/dist" --declaration false --sourceMap false --declarationMap false --typeRoots "$$tool_dir/node_modules/@types" || true; test -f "$$tool_dir/dist/src/node/local-stt.js" || { echo "bench: tsc emit failed" >&2; exit 1; }; mkdir -p "$$tool_dir/dist/src/node/engines"; cp src/node/stt-worker.mjs "$$tool_dir/dist/src/node/stt-worker.mjs"; cp src/node/engines/faster-whisper.mjs "$$tool_dir/dist/src/node/engines/"; node bench/run-local-bench.mjs --dist "$$tool_dir/dist/src" --install-lock "$$tool_dir/package-lock.json" --out "$$out"'

# BR-LB-EX1 — @sentropic/llm-gateway tests (WP16 Layer-B; owner-approved 2026-06-22).
# Mirrors test-auth-hono: build the sibling @sentropic/llm-mesh dist, symlink it + hono +
# vitest into the gateway's node_modules, then run vitest over tests (node env).
.PHONY: test-llm-gateway
test-llm-gateway: build-llm-mesh build-oauth-verify build-mcp-auth build-auth-hono ## Run @sentropic/llm-gateway tests
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/llm-gateway $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/llm-gateway $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/llm-gateway/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node hono@4.13.17 semver@7.7.2 jose@5.10.0 zod@4.6.7 @hono/zod-validator@0.7.5 @simplewebauthn/server@13.2.2 >/dev/null; mkdir -p node_modules/@sentropic node_modules/@types; ln -sfn "$$tool_dir/node_modules/hono" node_modules/hono; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; ln -sfn /workspace/packages/llm-mesh node_modules/@sentropic/llm-mesh; ln -sfn "$$tool_dir/node_modules/semver" node_modules/semver; for pkg in oauth-verify mcp-auth auth-hono; do ln -sfn /workspace/packages/$$pkg node_modules/@sentropic/$$pkg; mkdir -p /workspace/packages/$$pkg/node_modules/@sentropic; ln -sfn /workspace/packages/oauth-verify /workspace/packages/$$pkg/node_modules/@sentropic/oauth-verify; for peer in hono jose zod @hono @simplewebauthn; do ln -sfn "$$tool_dir/node_modules/$$peer" "/workspace/packages/$$pkg/node_modules/$$peer"; done; done; ln -sfn "$$tool_dir/node_modules/jose" node_modules/jose; trap "rm -rf node_modules ../oauth-verify/node_modules ../mcp-auth/node_modules ../auth-hono/node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/llm-gateway $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

# BRDP-EX1a — standalone LLM gateway host (apps/llm-gateway) checks on the existing api Compose
# service and its prepared workspace graph; no new service, overlay or image.
.PHONY: typecheck-llm-gateway-process lint-llm-gateway-process test-llm-gateway-process
typecheck-llm-gateway-process: prepare-node-workspace ## Typecheck the standalone LLM gateway host
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps -u "$$(id -u):$$(id -g)" -e HOME=/tmp -w /workspace/apps/llm-gateway api npm run typecheck

lint-llm-gateway-process: prepare-node-workspace ## Lint the standalone LLM gateway host
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps -u "$$(id -u):$$(id -g)" -e HOME=/tmp -w /workspace/apps/llm-gateway api npm run lint

test-llm-gateway-process: prepare-node-workspace ## Test the standalone LLM gateway host (SCOPE=tests/<file>.test.ts)
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e SCOPE="$(SCOPE)" -w /workspace/apps/llm-gateway api sh -lc 'set -eu; scope="$${SCOPE#apps/llm-gateway/}"; if [ -n "$$scope" ]; then npx --no-install vitest run "$$scope" --environment node; else npm test; fi'

.PHONY: test-chat-ui
test-chat-ui: ## Run @sentropic/chat-ui tests
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/chat-ui $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/chat-ui $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node svelte@5.55.7 "@sentropic/chat-core@0.3.0" >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn "$$tool_dir/node_modules/svelte" node_modules/svelte; mkdir -p node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/@sentropic/chat-core" node_modules/@sentropic/chat-core; mkdir -p "$$tool_dir/node_modules/@sentropic"; ln -sfn /workspace/packages/chat-ui "$$tool_dir/node_modules/@sentropic/chat-ui"; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/vitest" run tests --environment node --exclude "tests/**/*.dom.spec.ts"'

# BR-A0b-EX1 — additive jsdom DOM/ARIA test target for @sentropic/chat-ui Svelte 5 components.
# Rationale: DOM/ARIA harness requires @sveltejs/vite-plugin-svelte + vite + jsdom +
#   @testing-library/svelte@5 (Svelte-5-era), none of which are in the existing node-env target.
#   Scope: additive only — does NOT modify the existing test-chat-ui target.
# Impact: adds ~8 new npm packages installed at test time in an ephemeral docker container;
#   no package.json devDependency changes; no version bump required (test-only infra).
# Rollback: delete this target + tests/spike.dom.spec.ts + tests/model-selector.dom.spec.ts
#   + tests/message-actions.dom.spec.ts + packages/chat-ui/vitest.config.ts.
# BR-CONV-EX1 — add svelte-streamdown@3.0.1 to ephemeral npm install.
# Rationale: StreamMessage.svelte (now statically imported by ChatConversation.svelte) imports
#   Streamdown from svelte-streamdown at the top level. Without svelte-streamdown in the jsdom
#   test environment, any test that mounts ChatConversation (which now statically imports
#   StreamMessage) would fail with a module-not-found error. This mirrors the existing pattern
#   used for @lucide/svelte (same category: Svelte component peer dep).
# Impact: adds svelte-streamdown to the ephemeral Docker npm install; no other target affected;
#   no package.json devDependency or peerDependency change.
# Rollback: remove "svelte-streamdown@3.0.1" from the npm install line and the ln -sfn line
#   below, and remove the chat-conversation.dom.spec.ts StreamMessage wiring test block.
# BR01-EX1 — qualify DS 0.75.2 pane pair (AgentRow, ScopePanel) in the chat-ui DOM graph.
# Rationale: mount the real published pair while keeping the legacy ^0.34.0 graph green.
# Both recipes carry literal spec lists so the lockfile binding guard sees static call sites.
# Impact: test recipes only; each spec string matches its tool-locks.json profile.
# Rollback: delete the legacy target and restore "@sentropic/design-system-svelte@^0.34.0" below.
.PHONY: test-chat-ui-dom
test-chat-ui-dom: ## Run @sentropic/chat-ui DOM/ARIA tests (jsdom, Svelte 5, BR-A0b-EX1 + BR-CONV-EX1)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/chat-ui $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e NODE_OPTIONS=--no-experimental-webstorage -v "$(CURDIR):/workspace" -w /workspace/packages/chat-ui $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 hono@4.13.17 @types/node esbuild@0.28.2 svelte@5.55.7 vite@8.4.4 @sveltejs/vite-plugin-svelte@7.1.2 @testing-library/svelte@5.3.1 jsdom@29.1.1 "@lucide/svelte@0.562.0" "svelte-streamdown@3.0.1" "svelte-preprocess@6.0.3" "@sentropic/design-system-svelte@0.75.2" "@sentropic/chat-core@0.3.0" >/dev/null; mkdir -p node_modules/@sveltejs node_modules/@testing-library node_modules/@lucide node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/@sentropic/design-system-svelte" node_modules/@sentropic/design-system-svelte; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn "$$tool_dir/node_modules/svelte" node_modules/svelte; ln -sfn "$$tool_dir/node_modules/vite" node_modules/vite; ln -sfn "$$tool_dir/node_modules/esbuild" node_modules/esbuild; ln -sfn "$$tool_dir/node_modules/jsdom" node_modules/jsdom; ln -sfn "$$tool_dir/node_modules/@sveltejs/vite-plugin-svelte" node_modules/@sveltejs/vite-plugin-svelte; ln -sfn "$$tool_dir/node_modules/@sveltejs/acorn-typescript" node_modules/@sveltejs/acorn-typescript; ln -sfn "$$tool_dir/node_modules/@testing-library/svelte" node_modules/@testing-library/svelte; ln -sfn "$$tool_dir/node_modules/@testing-library/dom" node_modules/@testing-library/dom; ln -sfn "$$tool_dir/node_modules/@testing-library/svelte-core" node_modules/@testing-library/svelte-core; ln -sfn "$$tool_dir/node_modules/@lucide/svelte" node_modules/@lucide/svelte; ln -sfn "$$tool_dir/node_modules/svelte-streamdown" node_modules/svelte-streamdown; ln -sfn "$$tool_dir/node_modules/svelte-preprocess" node_modules/svelte-preprocess; mkdir -p node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/@sentropic/chat-core" node_modules/@sentropic/chat-core; mkdir -p "$$tool_dir/node_modules/@sentropic"; ln -sfn /workspace/packages/chat-ui "$$tool_dir/node_modules/@sentropic/chat-ui"; ln -sfn "$$tool_dir/node_modules/hono" node_modules/hono; ln -sfn /workspace/packages/chat-ui/node_modules /workspace/packages/chat-server/node_modules; trap "rm -rf node_modules /workspace/packages/chat-server/node_modules" EXIT; "$$tool_dir/node_modules/.bin/vitest" run --config vitest.dom.config.ts $(SCOPE)'

.PHONY: test-chat-ui-dom-legacy
test-chat-ui-dom-legacy: ## Run @sentropic/chat-ui DOM/ARIA tests on the legacy ^0.34.0 DS graph (BR01-EX1)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/chat-ui $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e NODE_OPTIONS=--no-experimental-webstorage -v "$(CURDIR):/workspace" -w /workspace/packages/chat-ui $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 hono@4.13.17 @types/node esbuild@0.28.2 svelte@5.55.7 vite@8.4.4 @sveltejs/vite-plugin-svelte@7.1.2 @testing-library/svelte@5.3.1 jsdom@29.1.1 "@lucide/svelte@0.562.0" "svelte-streamdown@3.0.1" "svelte-preprocess@6.0.3" "@sentropic/design-system-svelte@^0.34.0" "@sentropic/chat-core@0.3.0" >/dev/null; mkdir -p node_modules/@sveltejs node_modules/@testing-library node_modules/@lucide node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/@sentropic/design-system-svelte" node_modules/@sentropic/design-system-svelte; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn "$$tool_dir/node_modules/svelte" node_modules/svelte; ln -sfn "$$tool_dir/node_modules/vite" node_modules/vite; ln -sfn "$$tool_dir/node_modules/esbuild" node_modules/esbuild; ln -sfn "$$tool_dir/node_modules/jsdom" node_modules/jsdom; ln -sfn "$$tool_dir/node_modules/@sveltejs/vite-plugin-svelte" node_modules/@sveltejs/vite-plugin-svelte; ln -sfn "$$tool_dir/node_modules/@sveltejs/acorn-typescript" node_modules/@sveltejs/acorn-typescript; ln -sfn "$$tool_dir/node_modules/@testing-library/svelte" node_modules/@testing-library/svelte; ln -sfn "$$tool_dir/node_modules/@testing-library/dom" node_modules/@testing-library/dom; ln -sfn "$$tool_dir/node_modules/@testing-library/svelte-core" node_modules/@testing-library/svelte-core; ln -sfn "$$tool_dir/node_modules/@lucide/svelte" node_modules/@lucide/svelte; ln -sfn "$$tool_dir/node_modules/svelte-streamdown" node_modules/svelte-streamdown; ln -sfn "$$tool_dir/node_modules/svelte-preprocess" node_modules/svelte-preprocess; mkdir -p node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/@sentropic/chat-core" node_modules/@sentropic/chat-core; mkdir -p "$$tool_dir/node_modules/@sentropic"; ln -sfn /workspace/packages/chat-ui "$$tool_dir/node_modules/@sentropic/chat-ui"; ln -sfn "$$tool_dir/node_modules/hono" node_modules/hono; ln -sfn /workspace/packages/chat-ui/node_modules /workspace/packages/chat-server/node_modules; trap "rm -rf node_modules /workspace/packages/chat-server/node_modules" EXIT; "$$tool_dir/node_modules/.bin/vitest" run --config vitest.dom.config.ts $(SCOPE)'

.PHONY: test-chat-server
test-chat-server: ## Run @sentropic/chat-server tests
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/chat-server $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/chat-server $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node hono@4.13.17 >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn "$$tool_dir/node_modules/hono" node_modules/hono; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/vitest" run tests --environment node'

.PHONY: test-comments
test-comments: ## Run @sentropic/comments tests
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/comments $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/comments $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn "$$tool_dir/node_modules/@types" node_modules/@types; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/vitest" run tests --environment node'

.PHONY: test-auth-hono
test-auth-hono: build-auth-hono ## Run @sentropic/auth-hono tests (builds dist first; site-login package spec reads it)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/auth-hono $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/auth-hono $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/auth-hono/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node hono@4.13.17 @hono/zod-validator@0.7.5 zod@4.6.7 jose@5.10.0 @simplewebauthn/server@13.2.2 >/dev/null; mkdir -p node_modules/@hono node_modules/@simplewebauthn node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/hono" node_modules/hono; ln -sfn "$$tool_dir/node_modules/@hono/zod-validator" node_modules/@hono/zod-validator; ln -sfn "$$tool_dir/node_modules/zod" node_modules/zod; ln -sfn "$$tool_dir/node_modules/jose" node_modules/jose; ln -sfn "$$tool_dir/node_modules/@simplewebauthn/server" node_modules/@simplewebauthn/server; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn /workspace/packages/oauth-verify node_modules/@sentropic/oauth-verify; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/auth-hono $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-auth-client
test-auth-client: build-auth-hono ## Run @sentropic/auth-client tests (needs auth-hono dist for the in-process IdP round-trip)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/auth-client $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules ../auth-hono/node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/auth-client $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/auth-client/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node jose@5.10.0 hono@4.13.17 zod@4.6.7 @hono/zod-validator@0.7.5 @simplewebauthn/server@13.2.2 >/dev/null; mkdir -p node_modules/@sentropic ../auth-hono/node_modules/@hono ../auth-hono/node_modules/@simplewebauthn ../auth-hono/node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/jose" node_modules/jose; ln -sfn "$$tool_dir/node_modules/hono" node_modules/hono; ln -sfn "$$tool_dir/node_modules/zod" node_modules/zod; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn /workspace/packages/auth-hono node_modules/@sentropic/auth-hono; ln -sfn /workspace/packages/oauth-verify ../auth-hono/node_modules/@sentropic/oauth-verify; ln -sfn "$$tool_dir/node_modules/hono" ../auth-hono/node_modules/hono; ln -sfn "$$tool_dir/node_modules/jose" ../auth-hono/node_modules/jose; ln -sfn "$$tool_dir/node_modules/zod" ../auth-hono/node_modules/zod; ln -sfn "$$tool_dir/node_modules/@hono/zod-validator" ../auth-hono/node_modules/@hono/zod-validator; ln -sfn "$$tool_dir/node_modules/@simplewebauthn/server" ../auth-hono/node_modules/@simplewebauthn/server; trap "rm -rf node_modules ../auth-hono/node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/auth-client $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules ../auth-hono/node_modules'

.PHONY: test-auth-ui
# Reuse the committed renderer graph; the browser-transport graph stays independently locked.
AUTH_UI_RENDER_LINKS = render_dir="$$(mktemp -d)"; node /workspace/scripts/ci/locked-tools.mjs --prefix "$$render_dir" --ignore-scripts --no-audit --no-fund @sentropic/design-system-svelte@^0.34.33 @sveltejs/vite-plugin-svelte@6.2.4 @types/node jsdom@29.1.1 svelte@5.56.4 typescript@5.4.5 vite@7.3.8 vitest@4.1.12 >/dev/null; ln -sfn "$$render_dir/node_modules/svelte" node_modules/svelte; ln -sfn "$$render_dir/node_modules/esbuild" node_modules/esbuild; mkdir -p node_modules/@sentropic; ln -sfn "$$render_dir/node_modules/@sentropic/design-system-svelte" node_modules/@sentropic/design-system-svelte;
test-auth-ui: ## Run @sentropic/auth-ui tests
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/auth-ui $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/auth-ui $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/auth-ui/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node @simplewebauthn/browser@13.2.2 >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/@simplewebauthn" node_modules/@simplewebauthn; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; $(AUTH_UI_RENDER_LINKS) trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'

.PHONY: test-packages
test-packages: ## Run package tests by SCOPE path
	@if [ -z "$(SCOPE)" ]; then \
		echo "Usage: make test-packages SCOPE=packages/auth-ui/tests/<file> ENV=<env>"; \
		exit 2; \
	fi; \
	case "$(SCOPE)" in \
		packages/auth-ui|packages/auth-ui/*) $(MAKE) test-auth-ui SCOPE="$(SCOPE)" ENV=$(ENV) ;; \
		*) echo "Unsupported package SCOPE: $(SCOPE)"; exit 2 ;; \
	esac

.PHONY: test-pkg-chat-core
test-pkg-chat-core: build-chat-core ## Run core and client runtime unit tests with coverage
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e SCOPE="$(SCOPE)" -v "$(CURDIR):/workspace" -w /workspace/packages/chat-core $(LLM_MESH_NODE_IMAGE) sh scripts/test.sh
.PHONY: test-skills
test-skills: ## Run @sentropic/skills tests
		@docker run --rm $(DOCKER_RUN_USER) -v "$(CURDIR):/workspace" -w /workspace/packages/skills $(SKILLS_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node gray-matter@4.0.3 zod@4.6.7 isolated-vm@7.0.2 docx@9.5.1 pptxgenjs@4.0.1 >/dev/null; echo "vitest $$("$$tool_dir/node_modules/.bin/vitest" --version)"; ln -s "$$tool_dir/node_modules" node_modules; trap "rm -f node_modules" EXIT; NODE_PATH="$$tool_dir/node_modules" "$$tool_dir/node_modules/.bin/vitest" run tests --environment node'

.PHONY: test-ui
test-ui: build-chat-core up-ui ## Run UI tests (usage: make test-ui, SCOPE=tests/stores/session.test.ts make test-ui)
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -T -e SCOPE="$(SCOPE)" ui sh -lc ' \
	  if [ -n "$$SCOPE" ]; then \
	    echo "▶ Running scoped UI tests: $$SCOPE"; \
	    npm run test -- "$$SCOPE"; \
	  else \
	    echo "▶ Running all UI tests"; \
	    npm run test; \
	  fi'

.PHONY: test-api
test-api: up-api-test test-api-smoke test-api-unit test-api-endpoints test-api-queue test-api-security test-api-ai up-api test-api-limit

.PHONY: test-contract
test-contract:
	@echo "Contract tests placeholder" && exit 0

.PHONY: wait-ready
wait-ready:
	@echo "⏳ Checking API/UI readiness..."
	@bash -c 'for i in {1..30}; do \
	  curl -sf $(API_BASE_URL)/api/v1/health >/dev/null && curl -sf $(UI_BASE_URL) >/dev/null && exit 0; \
	  echo "Waiting for services... ($$i/30)"; sleep 2; \
	done; echo "Services not ready"; exit 1'

.PHONY: wait-ready-api
wait-ready-api:
	@echo "⏳ Checking API readiness..."
	@bash -c 'for i in {1..30}; do \
	  curl -sf $(API_BASE_URL)/api/v1/health >/dev/null && exit 0; \
	  echo "Waiting for API... ($$i/30)"; sleep 2; \
	done; echo "API not ready"; exit 1'

.PHONY: build-e2e
build-e2e:
	@$(DISK_HYGIENE_GUARD)
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.test.yml build e2e

.PHONY: save-e2e
save-e2e:
	@$(MAKE) ci-save-image IMAGE_KIND=e2e IMAGE_REF=$(REGISTRY)/$(E2E_IMAGE_NAME):$(E2E_VERSION) ENV=$(ENV)

.PHONY: load-e2e
load-e2e:
	@$(MAKE) ci-load-image IMAGE_KIND=e2e IMAGE_REF=$(REGISTRY)/$(E2E_IMAGE_NAME):$(E2E_VERSION) ENV=$(ENV)

.PHONY: run-e2e
run-e2e:
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.test.yml run --rm e2e

.PHONY: e2e-set-queue
# Defaults for CI
QUEUE_CONCURRENCY ?= 30
E2E_GROUPS ?= 00 01 02 03 04 05 06 07 08 09 10

.PHONY: check-e2e-inventory
test-ci-provider-fixtures: ## Qualify local HTTP/SSE provider boundary without live credentials
	node --test e2e/fixtures/provider-server.test.mjs

test-ci-browser-shards: ## Verify exact browser membership and measured balancing
	node --test scripts/ci/browser-shards.test.mjs

test-ci-live-provider-receipt: ## Reject incomplete live tuple and missing daily schedule evidence
	node --test scripts/ci/live-provider-receipt.test.mjs

test-ci-dev-image-pin: ## Prove dev-stack startup clears the production image pin
	node --test scripts/ci/dev-image-pin.test.mjs scripts/ci/image-report.test.mjs

ci-live-provider-select: ## Select a complete main application qualification before live dispatch
	node scripts/ci/live-provider-receipt.mjs select

ci-live-provider-health: ## Monitor the daily provider schedule without making provider calls
	node scripts/ci/live-provider-receipt.mjs health

ci-live-provider-prepare: ci-test-env ## Verify the published qualified tuple; build tooling from the same source
	@test "$(CI_PROVIDER_MODE)" = live
	@$(if $(strip $(MISTRAL_API_KEY)),true,false) || { echo 'Daily MISTRAL_API_KEY is missing'; exit 1; }
	@$(if $(strip $(TAVILY_API_KEY)),true,false) || { echo 'Daily TAVILY_API_KEY is missing'; exit 1; }
	@mkdir -p .tmp/live-provider
	@run="$$(node -p 'JSON.parse(require("fs").readFileSync(".tmp/live-provider/selection.json")).run')"; \
	gh run download "$$run" --name live-provider-api-identity --dir . && \
	gh run download "$$run" --name live-provider-ui-identity --dir . && \
	$(MAKE) ci-live-provider-pull GITHUB_RUN_ID="$$run" ENV=$(ENV)
	@$(MAKE) build-api-tool-image build-e2e ENV=$(ENV)
	docker image inspect $(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION) > .tmp/live-provider/api.json
	docker image inspect $(REGISTRY)/$(UI_IMAGE_NAME):$(UI_VERSION) > .tmp/live-provider/ui.json
	@docker run --rm --entrypoint node $(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION) -e 'const fs=require("fs"), dir="/workspace/node_modules/@sentropic", out={}; for(const name of fs.readdirSync(dir)) { const p=JSON.parse(fs.readFileSync(dir+"/"+name+"/package.json","utf8")); out[p.name]=p.version; } console.log(JSON.stringify(out));' > .tmp/live-provider/installed-packages.json
	node scripts/ci/live-provider-receipt.mjs tuple

ci-live-provider-pull: ## Fail closed if registry images differ from the tested identities
	docker pull $(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION)
	docker pull $(REGISTRY)/$(UI_IMAGE_NAME):$(UI_VERSION)
	node scripts/ci/image-receipt.mjs loaded api $(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION) unused api-image.json
	node scripts/ci/image-receipt.mjs loaded ui $(REGISTRY)/$(UI_IMAGE_NAME):$(UI_VERSION) unused ui-image.json
	@$(MAKE) record-api-image ENV=$(ENV)

ci-live-provider-run: ci-test-env ## Preserve every selected API, browser and VSCode assertion on the live tuple
	@test "$(CI_PROVIDER_MODE)" = live
	node scripts/ci/live-provider-receipt.mjs run

ci-live-provider-finish: ## Retain failures, actual wire calls and schedule-health gaps
	node scripts/ci/live-provider-receipt.mjs finish

ci-provider-receipt: ci-test-env ## Verify fixture redirect with fail-closed egress and retain actual fixture traffic
	@test "$(CI_PROVIDER_MODE)" = fixture
	@mkdir -p .tmp/ci-provider
	@docker network inspect $(COMPOSE_PROJECT_NAME)_default --format '{{.Internal}}' > .tmp/ci-provider/network-internal.txt
	@$(E2E_COMPOSE) exec -T provider-fixture node -e 'fetch("http://localhost:7777/receipt").then(r=>r.text()).then(console.log)' > .tmp/ci-provider/traffic.json
	node scripts/ci/live-provider-receipt.mjs fixture .tmp/ci-provider

check-e2e-inventory: ## Fail when a numbered E2E spec has no default group or CI lane
	@./e2e/scripts/check-spec-lanes.sh "$(E2E_GROUPS)"

.PHONY: test-e2e
test-e2e: up-e2e wait-ready db-seed-test e2e-set-queue ## Run E2E tests with Playwright (scope with E2E_SPEC)
	# Options:
	# - WORKERS (default: 4)
	# - RETRIES (default: 0)        -> force "fail fast" (no retries)
	# - MAX_FAILURES (optional)    -> if set, pass --max-failures=<n> (otherwise show all failures)
	# - QUEUE_CONCURRENCY (default: 30) -> upsert settings.ai_concurrency before running tests
	# - QUEUE_PROCESSING_INTERVAL (optional) -> upsert settings.queue_processing_interval (ms)
	# - E2E_GROUPS (default: "00 01 02 03 04 05 06 07 08 09 10") -> list of groups to run
	@$(E2E_COMPOSE) run --rm --no-deps \
	  -v "$(CURDIR)/scripts/ci/browser-shards.mjs:/app/browser-shards.mjs:ro" \
	  -e CI_PROVIDER_MODE -e E2E_SPEC -e E2E_SHARD="$(E2E_SHARD)" -e WORKERS -e RETRIES -e MAX_FAILURES -e E2E_GROUPS="$(E2E_GROUPS)" \
	  e2e sh -lc ' \
	    set -eu; mkdir -p test-results; \
	    workers="$${WORKERS:-4}"; \
	    retries="$${RETRIES:-0}"; \
	    max_fail="$${MAX_FAILURES:-}"; \
	    extra=""; \
	    if [ -n "$$max_fail" ]; then extra="--max-failures=$$max_fail"; fi; \
	    if [ -n "$$E2E_SHARD" ]; then \
	      files="$$(node /app/browser-shards.mjs files "$$E2E_SHARD")" || exit 1; \
	      test -n "$$files"; set -- $$files; \
	    elif [ -n "$$E2E_SPEC" ]; then \
	      set -- $${E2E_SPEC#e2e/}; \
	    else \
	      groups="$$(printf "%s" "$$E2E_GROUPS" | tr " " "|")"; \
	      set -- "tests/($$groups)[-_].*\\.spec\\.ts$$"; \
	    fi; \
	    receipt="test-results/browser-$${E2E_SHARD:-scoped}"; \
	    rm -f "$$receipt.expected.json" "$$receipt.actual.json"; \
	    status=0; CI_BROWSER_EXPECTED_FILE="$$receipt.expected.json" PLAYWRIGHT_JSON_OUTPUT_FILE="$$receipt.actual.json" npx --no-install playwright test "$$@" \
	      --project=chromium --output="test-results/out-$${E2E_SHARD:-scoped}" --workers="$$workers" --retries="$$retries" --reporter=list,json,/app/browser-shards.mjs $$extra || status=$$?; \
	    node /app/browser-shards.mjs reconcile "$$receipt.expected.json" "$$receipt.actual.json" || status=1; \
	    exit "$$status"'
	@echo "🛑 Stopping services..."
	# @$(DOCKER_COMPOSE) down

.PHONY: test-e2e-vscode
test-e2e-vscode: up-e2e-vscode wait-ready db-seed-test e2e-set-queue ## Run VSCode E2E lane (requires E2E_SPEC)
	@if [ -z "$$E2E_SPEC" ]; then \
	  echo "❌ E2E_SPEC is required (example: tests/vscode/01-vscode-chat-streaming.spec.ts)"; \
	  exit 2; \
	fi
	@$(E2E_COMPOSE) -f docker-compose.e2e-vscode.yml run --rm --no-deps \
	  -v "$(CURDIR)/scripts/ci/browser-shards.mjs:/app/browser-shards.mjs:ro" \
	  -e CI_PROVIDER_MODE -e E2E_SPEC -e WORKERS -e RETRIES -e MAX_FAILURES -e OPENVSCODE_BASE_URL="http://localhost:$${OPENVSCODE_PORT:-3115}" \
	  e2e-vscode sh -lc ' \
	    set -eu; mkdir -p test-results; \
	    workers="$${WORKERS:-2}"; \
	    retries="$${RETRIES:-0}"; \
	    max_fail="$${MAX_FAILURES:-}"; \
	    extra=""; \
	    if [ -n "$$max_fail" ]; then extra="--max-failures=$$max_fail"; fi; \
	    spec_path="$${E2E_SPEC#e2e/}"; \
	    echo "▶ Running VSCode scoped Playwright: $$spec_path (workers=$$workers retries=$$retries $${extra:-})"; \
	    rm -f test-results/vscode.expected.json test-results/vscode.actual.json; \
	    status=0; CI_BROWSER_EXPECTED_FILE=test-results/vscode.expected.json PLAYWRIGHT_JSON_OUTPUT_FILE=test-results/vscode.actual.json npx --no-install playwright test "$$spec_path" \
	      --output="test-results/out-vscode" --workers="$$workers" --retries="$$retries" --reporter=list,json,/app/browser-shards.mjs $$extra || status=$$?; \
	    node /app/browser-shards.mjs reconcile test-results/vscode.expected.json test-results/vscode.actual.json || status=1; \
	    exit "$$status"'
	@echo "🛑 Stopping VSCode E2E services..."
	# @$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.test.yml -f docker-compose.e2e-vscode.yml down

.PHONY: test-smoke
test-smoke: up wait-ready ## Run smoke tests (quick E2E subset)
	$(DOCKER_COMPOSE) -f docker-compose.test.yml run --rm e2e npx --no-install playwright test --output="test-results/out-smoke" --grep "devrait charger"
	@echo "🛑 Stopping services..."
	@$(DOCKER_COMPOSE) down

.PHONY: test-load
test-load:
	@echo "Load tests placeholder" && exit 0

.PHONY: coverage
coverage:
	@echo "Coverage placeholder" && exit 0

.PHONY: coverage-report
coverage-report:
	@echo "Coverage report placeholder" && exit 0

# -----------------------------------------------------------------------------
# Cleanup
# -----------------------------------------------------------------------------
.PHONY: clean
clean: ## Clean all containers, volumes and images
	$(DOCKER_COMPOSE) down -v --remove-orphans

.PHONY: clean-all
clean-all: clean ## Clean everything including images
	docker system prune -a -f

.PHONY: clean-db
clean-db: ## Clean database files and restart services [SKIP_CONFIRM=true to skip prompt]
	@echo "⚠️  WARNING: This will DELETE ALL DATA in the database!"
	@echo "This action is IRREVERSIBLE and will remove:"
	@echo "  - All organization"
	@echo "  - All folders"
	@echo "  - All use cases"
	@echo "  - All job queue data"
	@echo ""
	@if [ "$(SKIP_CONFIRM)" != "true" ]; then \
		read -p "Are you sure you want to continue? Type 'DELETE' to confirm: " confirm && [ "$$confirm" = "DELETE" ] || (echo "❌ Operation cancelled" && exit 1); \
	fi
	@echo "🗑️  Cleaning database..."
	$(DOCKER_COMPOSE) down
	@docker volume rm $(COMPOSE_PROJECT_NAME)_pg_data || true
	@echo "✅ Database cleaned!"
	@echo "🚀 Restarting services..."

.PHONY: clean-node-modules
clean-node-modules: ## Remove workspace node_modules (root-owned cruft from containerized runs); next stack bringup reinstalls
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules api/node_modules ui/node_modules packages/*/node_modules'

# -----------------------------------------------------------------------------
# Development environment
# -----------------------------------------------------------------------------
.PHONY: prepare-node-workspace
.NOTPARALLEL: prepare-node-workspace
prepare-node-workspace: install-internal-packages build-chat-server build-cluster-mesh build-llm-mesh build-llm-gateway build-flow build-oauth-verify build-mcp-auth build-auth-hono build-auth-client build-comments build-ubo-contracts build-mcp-platform build-artifacts build-connector-host build-mcp-connector-google ## Prepare mounted workspace node_modules and package dist for dev/test runtime
	@mkdir -p data/backup e2e/.auth e2e/test-results
	@$(DISK_HYGIENE_GUARD)
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml build api
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps -u "0:0" api sh -lc 'chown -R '"$$(id -u):$$(id -g)"' /workspace/node_modules 2>/dev/null || true'
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache api sh -lc 'cd /workspace && npm ci --workspaces --include-workspace-root --ignore-scripts --audit=false'

.PHONY: dev
dev: prepare-node-workspace ## Start UI and API in watch mode
	@$(DISK_HYGIENE_GUARD)
	DISABLE_RATE_LIMIT=true $(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml up --build -d

.PHONY: dev-ui
dev-ui:
	@$(DISK_HYGIENE_GUARD)
	$(DOCKER_COMPOSE) up --build ui

.PHONY: dev-api
dev-api: prepare-node-workspace
	@$(DISK_HYGIENE_GUARD)
	$(DOCKER_COMPOSE) up --build api

.PHONY: up
up: prepare-node-workspace ## Start the full stack in detached mode
	@$(DISK_HYGIENE_GUARD)
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml up --build -d --wait

.PHONY: up-e2e
up-e2e: ci-test-env ## Start stack with test overrides (UI env for API URL)
	DISABLE_RATE_LIMIT=true ADMIN_EMAIL=e2e-admin@example.com TARGET=production $(E2E_COMPOSE) up -d

.PHONY: up-e2e-vscode
up-e2e-vscode: ci-test-env ## Start VSCode E2E stack (api/ui/e2e/openvscode)
	DISABLE_RATE_LIMIT=true ADMIN_EMAIL=e2e-admin@example.com TARGET=production $(E2E_COMPOSE) -f docker-compose.e2e-vscode.yml up -d

.PHONY: down-e2e-vscode
down-e2e-vscode: ## Stop VSCode E2E stack
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.test.yml -f docker-compose.e2e-vscode.yml down

.PHONY: ps-e2e-vscode
ps-e2e-vscode: ## Show VSCode E2E services
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.test.yml -f docker-compose.e2e-vscode.yml ps

.PHONY: logs-e2e-vscode
logs-e2e-vscode: ## Stream VSCode E2E logs
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.test.yml -f docker-compose.e2e-vscode.yml logs -f

.PHONY: up-api
up-api: prepare-node-workspace ## Start the api stack in detached mode
	@$(DISK_HYGIENE_GUARD)
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml up --build -d api --wait api

.PHONY: up-api-test
up-api-test: ci-test-env prepare-node-workspace ## Start the api stack in detached mode with DISABLE_RATE_LIMIT=true
	@$(DISK_HYGIENE_GUARD)
	DISABLE_RATE_LIMIT=true $(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml $(CI_PROVIDER_OVERLAY) up --build -d api --wait api

.PHONY: up-api-test-ci
.NOTPARALLEL: up-api-test-ci
up-api-test-ci: ci-test-env ## Start source API from the cached toolbox; no install, workspace build or mount
	$(CI_COMPOSE) up -d --wait postgres maildev scw-tem-mock
	DISABLE_RATE_LIMIT=true $(CI_COMPOSE) up --no-build -d --wait api

.PHONY: up-api-sut down-api-ci logs-api-ci
up-api-sut: ci-test-env ## Start the shipped API as-is; boot owns migrations
	$(CI_COMPOSE) up -d --wait postgres maildev scw-tem-mock
	# The app treats any nonempty value as disabled; the runner expects literal false.
	# CI_SUT_OVERLAY optionally points at an extra compose file (e.g. the restore
	# rehearsal checkpoint env); empty in every other flow.
	DISABLE_RATE_LIMIT=$(if $(filter false 0,$(DISABLE_RATE_LIMIT)),,$(or $(DISABLE_RATE_LIMIT),true)) $(CI_COMPOSE) $(if $(CI_SUT_OVERLAY),-f $(CI_SUT_OVERLAY)) up --no-build -d --wait api-sut
down-api-ci: ## Stop the isolated CI source/SUT stack
	$(CI_COMPOSE) down
logs-api-ci: ## Print source and production SUT logs
	$(CI_COMPOSE) logs --no-color api api-sut auth-idp

.PHONY: ci-test-env restore-api-sut verify-api-sut-restart
latest-prod-backup: ## Print the latest production dump basename for the restore job
	@find data/backup -maxdepth 1 -name 'prod-*.dump' -printf '%T@ %f\n' | sort -nr | head -n 1 | cut -d' ' -f2-
ci-test-env:
	@case "$(ENV)" in test-*|e2e-*) ;; *) echo 'CI test targets require ENV=test-* or ENV=e2e-*'; exit 1;; esac
	@mkdir -p .tmp/live-provider e2e/.auth e2e/test-results && chmod 777 .tmp/live-provider

CI_DATA_SNAPSHOT = SELECT 'organizations', count(*), md5(coalesce(jsonb_agg(jsonb_build_array(id,name) ORDER BY id)::text,'[]')) FROM organizations UNION ALL SELECT 'folders', count(*), md5(coalesce(jsonb_agg(jsonb_build_array(id,name) ORDER BY id)::text,'[]')) FROM folders UNION ALL SELECT 'initiatives', count(*), md5(coalesce(jsonb_agg(jsonb_build_array(id,data) ORDER BY id)::text,'[]')) FROM initiatives
CI_MIGRATION_SNAPSHOT = SELECT count(*) FROM drizzle.__drizzle_migrations UNION ALL SELECT count(*) FROM public.__drizzle_control_migrations
restore-api-sut: ci-test-env ## Restore a dump before the first production boot; verify business data survives
	@test -n "$(BACKUP_FILE)" && test -f "data/backup/$(BACKUP_FILE)"
	$(CI_COMPOSE) stop api api-sut auth-idp
	$(CI_COMPOSE) up -d --wait postgres
	$(CI_COMPOSE) exec -T postgres pg_restore --exit-on-error --clean --if-exists --no-owner --no-privileges -U app -d app < "data/backup/$(BACKUP_FILE)"
# Restore SUT is single-RP by construction (api-sut only, rehearsal checkpoint): declare the IdP RP so the A4 import provenance guard accepts the carried prod credentials.
	@set -eu; overlay="$$(mktemp)"; genoverlay="$$(mktemp)"; trap 'rm -f "$$overlay" "$$genoverlay"' EXIT; \
	printf '%s\n' 'services:' '  api-sut:' '    environment:' \
		'      CM_IDENTITY_CUTOVER_CHECKPOINT_FILE: /run/cm-checkpoint/checkpoint.json' \
		'      CM_IDENTITY_CUTOVER_IDP_RP_ID: localhost' \
		'      WEBAUTHN_RP_ID: localhost' \
		'      WEBAUTHN_ORIGIN: http://localhost:$(or $(UI_PORT),5173)' > "$$overlay"; \
	printf '%s\n' 'services:' '  api-sut:' '    volumes:' \
		'      - cm-restore-checkpoint:/run/cm-checkpoint' > "$$genoverlay"; \
	$(CI_COMPOSE) -f "$$genoverlay" run --rm --no-deps -w /workspace/api \
		-e WEBAUTHN_RP_ID=localhost \
		-e WEBAUTHN_ORIGIN=http://localhost:$(or $(UI_PORT),5173) \
		-e CANDIDATE_COMMIT="$$(git rev-parse HEAD 2>/dev/null || printf '%040d' 0)" \
		api-sut node dist/index.js --cm-restore-checkpoint; \
	before="$$( $(CI_COMPOSE) exec -T postgres psql -U app -d app -At -v ON_ERROR_STOP=1 -c "$(CI_DATA_SNAPSHOT)" )"; \
	$(MAKE) up-api-sut ENV=$(ENV) CI_SUT_OVERLAY="$$overlay"; \
	after="$$( $(CI_COMPOSE) exec -T postgres psql -U app -d app -At -v ON_ERROR_STOP=1 -c "$(CI_DATA_SNAPSHOT)" )"; \
	test "$$before" = "$$after"; echo "Restored business data preserved across production boot: $$after"

verify-api-sut-restart: ci-test-env ## Verify restart does not replay migrations or alter restored business data
	@set -eu; before="$$( $(CI_COMPOSE) exec -T postgres psql -U app -d app -At -v ON_ERROR_STOP=1 -c "$(CI_MIGRATION_SNAPSHOT); $(CI_DATA_SNAPSHOT)" )"; \
	$(CI_COMPOSE) restart api-sut; \
	$(CI_COMPOSE) up --no-build -d --wait api-sut; \
	after="$$( $(CI_COMPOSE) exec -T postgres psql -U app -d app -At -v ON_ERROR_STOP=1 -c "$(CI_MIGRATION_SNAPSHOT); $(CI_DATA_SNAPSHOT)" )"; \
	test "$$before" = "$$after"; echo "Production restart preserves migration journals and business data: $$after"

.PHONY: up-idp-sut smoke-idp-screens-ci
up-idp-sut: up-api-sut ## Start the compiled IdP on the production API's migrated database
	$(CI_COMPOSE) run --rm --no-deps api npm run oauth:seed-clients
	# Production CSP permits HTTPS RP redirects; this callback is intercepted by Playwright.
	$(CI_COMPOSE) exec -T postgres psql -U app -d app -v ON_ERROR_STOP=1 -c "UPDATE oauth_clients SET redirect_uris=ARRAY['https://ci-rp.invalid/auth/oauth/callback'] WHERE client_id='design-system';"
	@printf '%s\n' 'services:' '  auth-idp:' '    environment:' \
		'      OAUTH_ISSUER_URL: http://localhost:8787' \
		'      AUTH_CALLBACK_BASE_URL: http://localhost:8787' \
		'      UI_BASE_URL: http://localhost:8787' \
		| $(CI_COMPOSE) -f - up --no-build -d --wait auth-idp
smoke-idp-screens-ci: ci-test-env ## Run the screen smoke using the qualified E2E browser against compiled IdP
	@set -eu; seed="$$(mktemp)"; trap 'rm -f "$$seed"' EXIT; \
	smoke_email="idp-screen-smoke-$$(date +%s%N)@example.com"; \
	$(CI_COMPOSE) run --rm --no-deps -w /workspace -e SCREEN_SMOKE_EMAIL="$$smoke_email" -e CM_IDENTITY_EMAIL_CODE_POLICY=sha256 -e CM_IDENTITY_EMAIL_CODE_POLICY_APPROVAL_REF=synthetic-smoke-test-only api npx --no-install tsx --tsconfig apps/auth-idp/tsconfig.json apps/auth-idp/screen-smoke-seed.ts > "$$seed"; \
	user_id="$$(sed -n 's/^USER_ID=//p' "$$seed")"; session_token="$$(sed -n 's/^SESSION_TOKEN=//p' "$$seed")"; \
	test -n "$$user_id"; test -n "$$session_token"; \
	idp_container="$$( $(CI_COMPOSE) ps -q auth-idp )"; test -n "$$idp_container"; \
	docker run --rm --network "container:$$idp_container" -w /app \
		-v "$(CURDIR)/apps/auth-idp/screen-smoke.ts:/app/idp-screen-smoke.ts:ro" \
		-e IDP_BASE_URL=http://localhost:8787 -e USER_ID="$$user_id" -e SESSION_TOKEN="$$session_token" \
		-e SCREEN_SMOKE_REDIRECT_URI=https://ci-rp.invalid/auth/oauth/callback \
		-e SCREEN_SMOKE_EMAIL="$$smoke_email" \
		$(REGISTRY)/$(E2E_IMAGE_NAME):$(E2E_VERSION) node --input-type=module -e \
		'import { chromium } from "playwright"; process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = chromium.executablePath(); console.log("IdP Chromium:", chromium.executablePath()); await import("./idp-screen-smoke.ts");'

.PHONY: up-ui
up-ui: ## Start the ui stack in detached mode
	@$(DISK_HYGIENE_GUARD)
	TARGET=development $(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml up --build -d ui --wait ui

.PHONY: down
# BR92-EX1: optional DOWN_TIMEOUT (seconds) shortens the stop grace period for disposable CI
# stacks whose results are already collected; unset keeps the compose default.
down: ## Stop and remove containers, networks, volumes (optional DOWN_TIMEOUT=<seconds>)
ifneq ($(filter $(ENV),test-861-int test-861-gaps test-e2-int test-mem-batch1 test-mem-e10 test-mem-e10-fin test-mem-e11 test-mem-e11b test-mem-release test-artifacts-021 test-artifacts-022 test-llm-judge test-memory-mcp),)
	$(ARTIFACTS_COMPOSE) down --volumes --remove-orphans $(if $(DOWN_TIMEOUT),--timeout $(DOWN_TIMEOUT))
else
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.test.yml $(CI_PROVIDER_OVERLAY) down --remove-orphans $(if $(DOWN_TIMEOUT),--timeout $(DOWN_TIMEOUT))
endif

# BRDV-EX1 (owner-approved 2026-11-02 « Cible make + nettoyage »): down-volumes removes the
# volumes of a TEST env only, so test lanes stop leaking node_modules/pg/minio volumes.
# The guard is the first recipe line and exits before any compose call: empty, dev and any
# non test-*/e2e-* ENV is refused. Same compose project selection as `down` (ARTIFACTS_COMPOSE
# family included), always with `down --volumes --remove-orphans`. `make down` is unchanged.
.PHONY: down-volumes
down-volumes: ## Stop a TEST env (test-*/e2e-* only; refuses empty/dev/other) and remove containers, networks AND volumes
	@case "$(ENV)" in \
		test-*|e2e-*) ;; \
		*) echo "❌ Error: down-volumes refuses ENV='$(ENV)'. Only test-* or e2e-* environments are allowed (empty and dev are refused)." >&2; exit 1 ;; \
	esac
ifneq ($(filter $(ENV),test-861-int test-861-gaps test-e2-int test-mem-batch1 test-mem-e10 test-mem-e10-fin test-mem-e11 test-mem-e11b test-mem-release test-artifacts-021 test-artifacts-022 test-llm-judge test-memory-mcp),)
	$(ARTIFACTS_COMPOSE) down --volumes --remove-orphans
else
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.test.yml down --volumes --remove-orphans
endif

# -----------------------------------------------------------------------------
# Standalone IdP (BR-39m Phase A0 — exception BR39m-EX1)
# Reuses the api image + shared postgres; no new DB, no migration ownership.
# -----------------------------------------------------------------------------
.PHONY: typecheck-idp
typecheck-idp: ## Typecheck the standalone IdP composition (apps/auth-idp)
	@$(DOCKER_COMPOSE) -f docker-compose.yml run --rm --no-deps -w /workspace api npx --no-install tsc --noEmit --project apps/auth-idp/tsconfig.json

# BR-39m A0-bis — minimal IdP screens front (apps/auth-idp/web). Self-contained
# sub-project (NOT a root workspace member; same isolation as e2e/). It pulls
# @sentropic/auth-ui via a relative file: dependency, so the package source is
# present in the mounted workspace at install time.
.PHONY: lock-idp-web
lock-idp-web: ## Update apps/auth-idp/web package-lock.json using a Node container
	@test -z "$${CI:-}" || { echo 'Lock authoring is forbidden in CI'; exit 1; }
	@echo "🔒 Updating apps/auth-idp/web package-lock.json..."
	docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp -e CI -e npm_config_cache=/tmp/npm-cache \
		-v "$$(pwd):/workspace" \
		-w /workspace/apps/auth-idp/web \
		$(LLM_MESH_NODE_IMAGE) \
		sh -lc "node /workspace/scripts/ci/lock-authoring.mjs --write-locks lock --prefix /workspace/apps/auth-idp/web"

.PHONY: install-idp-web
install-idp-web: ## Install the IdP screens front deps into the mounted workspace
	docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp -e npm_config_cache=/tmp/npm-cache \
		-v "$$(pwd):/workspace" \
		-w /workspace/apps/auth-idp/web \
		$(LLM_MESH_NODE_IMAGE) \
		sh -lc "npm ci --ignore-scripts --no-audit --no-fund"

.PHONY: typecheck-idp-web
typecheck-idp-web: install-idp-web ## Typecheck the IdP screens front
	docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp -e npm_config_cache=/tmp/npm-cache \
		-v "$$(pwd):/workspace" \
		-w /workspace/apps/auth-idp/web \
		$(LLM_MESH_NODE_IMAGE) \
		sh -lc "npm run typecheck"

.PHONY: build-idp-web
build-idp-web: install-idp-web ## Build the IdP screens static front to apps/auth-idp/web/build
	docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp -e npm_config_cache=/tmp/npm-cache \
		-v "$$(pwd):/workspace" \
		-w /workspace/apps/auth-idp/web \
		$(LLM_MESH_NODE_IMAGE) \
		sh -lc "npm run build"
	@test -f apps/auth-idp/web/build/404.html || (echo "❌ IdP front build missing SPA fallback 404.html" && exit 1)
	@echo "✅ IdP screens front built at apps/auth-idp/web/build (SPA fallback: 404.html)"

.PHONY: dev-idp
dev-idp: prepare-node-workspace build-idp-web ## Start the standalone IdP (screens + API) on the shared DB (slot 4 ports)
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml up -d postgres --wait postgres
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps \
		-e OAUTH_SIGNING_KEK=$${OAUTH_SIGNING_KEK:-dev-idp-signing-kek-change-in-production} \
		api sh -lc 'cd /workspace/api && npm run db:migrate && npm run oauth:seed-clients && npm run oauth:init-keys'
	DISABLE_RATE_LIMIT=true $(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.idp.yml up -d auth-idp --wait auth-idp

.PHONY: seed-idp-clients
seed-idp-clients: ## Seed the design-system oauth client on the shared DB
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps api sh -lc 'cd /workspace/api && npm run oauth:seed-clients'

.PHONY: down-idp
down-idp: ## Stop and remove the standalone IdP overlay (+ shared dev/test stack)
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.test.yml -f docker-compose.idp.yml down

.PHONY: logs-idp
logs-idp: ## Stream standalone IdP logs
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.idp.yml logs -f auth-idp

.PHONY: logs-idp-once
logs-idp-once: ## Print standalone IdP logs (no follow)
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.idp.yml logs --no-color auth-idp

.PHONY: exec-idp
exec-idp: ## Exec a command in the running auth-idp container: make exec-idp CMD="node -v"
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.idp.yml exec auth-idp sh -lc "$$CMD"

.PHONY: ps-idp
ps-idp: ## Show standalone IdP service status
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.idp.yml ps

.PHONY: smoke-idp
smoke-idp: ## Run the deterministic SSO authorization_code smoke against the live IdP (needs make dev-idp)
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.idp.yml run --rm --no-deps \
		-e IDP_BASE_URL=http://auth-idp:8787 \
		-e JWT_SECRET=$${JWT_SECRET:-dev-idp-jwt-secret-change-in-production} \
		-e CM_IDENTITY_EMAIL_CODE_POLICY=sha256 \
		-e CM_IDENTITY_EMAIL_CODE_POLICY_APPROVAL_REF=synthetic-smoke-test-only \
		-w /workspace api npx --no-install tsx apps/auth-idp/sso-smoke.ts

.PHONY: smoke-idp-screens
smoke-idp-screens: ## Screen-driven SSO smoke: drives the IdP-SERVED login+consent screens (needs make dev-idp)
	@echo "▶ Pinning the IdP UI origin to the in-network name (auth-idp:8787) so the browser can follow login/consent redirects..."
	@IDP_ORIGIN=http://auth-idp:8787 DISABLE_RATE_LIMIT=true \
		$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.idp.yml up -d auth-idp --wait auth-idp
	@echo "▶ Seeding verified user + session on the shared DB..."
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.idp.yml run --rm --no-deps \
		-e JWT_SECRET=$${JWT_SECRET:-dev-idp-jwt-secret-change-in-production} \
		-e CM_IDENTITY_EMAIL_CODE_POLICY=sha256 \
		-e CM_IDENTITY_EMAIL_CODE_POLICY_APPROVAL_REF=synthetic-smoke-test-only \
		-w /workspace api npx --no-install tsx --tsconfig apps/auth-idp/tsconfig.json apps/auth-idp/screen-smoke-seed.ts > .tmp-idp-seed.env 2>/dev/null; \
	USER_ID=$$(grep '^USER_ID=' .tmp-idp-seed.env | cut -d= -f2-); \
	SESSION_TOKEN=$$(grep '^SESSION_TOKEN=' .tmp-idp-seed.env | cut -d= -f2-); \
	rm -f .tmp-idp-seed.env; \
	if [ -z "$$USER_ID" ] || [ -z "$$SESSION_TOKEN" ]; then echo "❌ seed step did not produce USER_ID/SESSION_TOKEN"; exit 1; fi; \
	echo "▶ Driving the IdP-served screens in headless Chromium..."; \
	USER_ID="$$USER_ID" SESSION_TOKEN="$$SESSION_TOKEN" \
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.idp.yml --profile idp-smoke run --rm --no-deps \
		-e IDP_BASE_URL=http://auth-idp:8787 \
		-e USER_ID="$$USER_ID" \
		-e SESSION_TOKEN="$$SESSION_TOKEN" \
		idp-screen-smoke


# -----------------------------------------------------------------------------
# Logs
# -----------------------------------------------------------------------------
.PHONY: logs
logs: ## Show logs for all services
	$(DOCKER_COMPOSE) logs

.PHONY: logs-% # maildev postgres ui api
logs-%: ## Show logs for MailDev service
	@if [ -n "$$TAIL" ]; then \
		$(DOCKER_COMPOSE) logs --tail=$$TAIL $*; \
	else \
		$(DOCKER_COMPOSE) logs $*; \
	fi

.PHONY: sh-ui
sh-ui:
	$(COMPOSE_RUN_UI) sh

.PHONY: sh-api
sh-api:
	$(COMPOSE_RUN_API) sh

.PHONY: exec-%
exec-%: ## Exec a command in the running api or ui container: make exec-api CMD="node -v"
	@if [ -z "$$CMD" ]; then \
		echo "Usage: make exec-<ui/api> CMD=\"<command>\""; \
		exit 2; \
	fi
	@if [ "$$(docker compose -f docker-compose.yml -f docker-compose.dev.yml ps -q $* 2>/dev/null | wc -l)" -eq 0 ]; then \
		echo "$* container is not running. Start it first (e.g. make up / make dev / make up-api-test)."; \
		exit 1; \
	fi
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec $* sh -lc "$$CMD"

.PHONY: exec-%-sh
exec-%-sh: ## Open a shell in the running api container
	@if [ "$$(docker compose -f docker-compose.yml -f docker-compose.dev.yml ps -q $* 2>/dev/null | wc -l)" -eq 0 ]; then \
		echo "$* container is not running. Start it first (e.g. make up / make dev ...)."; \
		exit 1; \
	fi
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec $* sh

# -----------------------------------------------------------------------------
# Database helpers
# Workflow: 1) Modify schema.ts → 2) make db-generate → 3) make db-migrate → 4) commit schema + migrations
# db-migrate handles both initial creation (empty DB) and incremental updates
# -----------------------------------------------------------------------------
.PHONY: db-generate
db-generate: ## Generate migration files from schema.ts changes (uses exec if container running, otherwise run)
	@if [ "$$(docker compose -f docker-compose.yml -f docker-compose.dev.yml ps -q api 2>/dev/null | wc -l)" -gt 0 ]; then \
		$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec api npm run db:generate; \
	else \
		$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm api sh -lc "npm ci --include=dev && npm run db:generate"; \
	fi

.PHONY: db-generate-control
db-generate-control: ## Generate control-schema migration files (control migration stream; BR-60 ARCH-14)
	@if [ "$$(docker compose -f docker-compose.yml -f docker-compose.dev.yml ps -q api 2>/dev/null | wc -l)" -gt 0 ]; then \
		$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec api npm run db:generate-control; \
	else \
		$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm api sh -lc "npm ci --include=dev && npm run db:generate-control"; \
	fi

.PHONY: db-migrate
db-migrate: ## Apply pending migrations (creates tables if DB is empty)
	$(COMPOSE_RUN_API) npm run db:migrate

.PHONY: db-reset
db-reset: up ## Reset database (WARNING: destroys all data) [SKIP_CONFIRM=true to skip prompt]
	@echo "⚠️  WARNING: This will DELETE ALL DATA in the database!"
	@echo "This action is IRREVERSIBLE and will remove:"
	@echo "  - All users and session"
	@echo "  - All organizations"
	@echo "  - All folders"
	@echo "  - All use cases"
	@echo "  - All job queue data"
	@echo ""
	@if [ "$(SKIP_CONFIRM)" != "true" ]; then \
		read -p "Are you sure you want to continue? Type 'RESET' to confirm: " confirm && [ "$$confirm" = "RESET" ] || (echo "❌ Operation cancelled" && exit 1); \
	fi
	@echo "🗑️  Resetting database..."
	$(COMPOSE_RUN_API) npm run db:reset

.PHONY: db-status
db-status: ## Check database status and tables
	@echo "📊 Database status:"
	$(COMPOSE_RUN_API) npm run db:status

.PHONY: db-inspect
db-inspect: up ## Inspect database directly via postgres container (query database state)
	@echo "📊 Database Inspection:"
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -T postgres psql -U app -d app -c "\
		SELECT 'initiatives' as table_name, COUNT(*) as count FROM initiatives \
		UNION ALL \
		SELECT 'folders', COUNT(*) FROM folders \
		UNION ALL \
		SELECT 'organizations', COUNT(*) FROM organizations \
		UNION ALL \
		SELECT 'users', COUNT(*) FROM users \
		UNION ALL \
		SELECT 'user_sessions', COUNT(*) FROM user_sessions;"

.PHONY: db-query
db-query: up ## Execute a custom SQL query (usage: make db-query QUERY="SELECT * FROM organizations")
	@if [ -z "$(QUERY)" ]; then \
		echo "❌ Error: QUERY parameter is required"; \
		echo "Usage: make db-query QUERY=\"SELECT * FROM organizations\""; \
		exit 1; \
	fi
	@echo "📊 Executing query:"
	@echo "$(QUERY)"
	@echo ""
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -T postgres psql -U app -d app -c "$(QUERY)"

.PHONY: db-inspect-initiatives
db-inspect-initiatives: up ## Inspect initiatives and folders relationship
	@echo "📊 Initiatives Details:"
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -T postgres psql -U app -d app -c "\
		SELECT i.id, i.name, i.folder_id, f.name as folder_name, i.organization_id, o.name as organization_name \
		FROM initiatives i \
		LEFT JOIN folders f ON i.folder_id = f.id \
		LEFT JOIN organizations o ON i.organization_id = o.id \
		ORDER BY i.created_at DESC \
		LIMIT 20;"

.PHONY: db-inspect-folders
db-inspect-folders: up ## Inspect folders and their initiatives count
	@echo "📊 Folders Details:"
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -T postgres psql -U app -d app -c "\
		SELECT f.id, f.name, f.description, COUNT(i.id) as initiatives_count \
		FROM folders f \
		LEFT JOIN initiatives i ON f.id = i.folder_id \
		GROUP BY f.id, f.name, f.description \
		ORDER BY f.created_at DESC;"

.PHONY: db-inspect-users
db-inspect-users: up ## Inspect users and their roles
	@echo "📊 Users Details:"
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -T postgres psql -U app -d app -c "\
		SELECT id, email, display_name, role, created_at \
		FROM users \
		ORDER BY created_at DESC;"

backup-dir:
	@mkdir -p data/backup

.PHONY: db-backup
db-backup: backup-dir up ## Backup local database to file
	@echo "💾 Creating backup from local database..."
	@TIMESTAMP=$$(date +%Y-%m-%dT%H-%M-%S); \
	BACKUP_FILE="data/backup/app-$${TIMESTAMP}.dump"; \
	echo "▶ Backing up to $${BACKUP_FILE}..."; \
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -T postgres sh -lc "\
		if [ -n \"$$DATABASE_URL\" ]; then \
			pg_dump \"$$DATABASE_URL\" -F c -f /backups/app-$${TIMESTAMP}.dump; \
		else \
			export PGPASSWORD=\"app\"; \
			pg_dump -h localhost -U app -d app -F c -f /backups/app-$${TIMESTAMP}.dump; \
		fi" && \
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps -u "0:0" -e HOST_UID=$$(id -u) -e HOST_GID=$$(id -g) -e DUMP_FILE=app-$${TIMESTAMP}.dump postgres sh -lc 'chown -R "$$HOST_UID:$$HOST_GID" /backups/$$DUMP_FILE' && \
	echo "✅ Backup created: $${BACKUP_FILE}"

.PHONY: db-backup-prod
db-backup-prod: require-kubeconfig backup-dir ## Backup the k8s production database to a local dump (uses KUBECONFIG; feeds the pre-merge migration test)
	@echo "💾 Creating backup from the k8s production database (namespace $(K8S_NAMESPACE))..."
	@set -eu ; TIMESTAMP=$$(date +%Y-%m-%dT%H-%M-%S); \
	BACKUP_FILE="data/backup/prod-$${TIMESTAMP}.dump"; \
	echo "▶ Backing up to $${BACKUP_FILE}..."; \
	POD=$$(KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) get pods -l app.kubernetes.io/name=sentropic,app.kubernetes.io/component=postgres -o jsonpath='{.items[0].metadata.name}'); \
	test -n "$$POD" || { echo "❌ Error: no postgres pod found in namespace $(K8S_NAMESPACE)"; exit 1; }; \
	PGPASSWORD=$$(KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) get secret sentropic-postgres -o jsonpath='{.data.POSTGRES_PASSWORD}' | base64 -d); \
	KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) exec -i "$$POD" -- env PGPASSWORD="$$PGPASSWORD" pg_dump -h 127.0.0.1 -U app -d app -F c > "$$BACKUP_FILE"; \
	test -s "$$BACKUP_FILE" || { echo "❌ Error: backup is empty — k8s pg_dump failed"; rm -f "$$BACKUP_FILE"; exit 1; }; \
	echo "✅ Backup created: $${BACKUP_FILE} ($$(wc -c < "$$BACKUP_FILE") bytes)"

.PHONY: db-restore
db-restore: clean ## Restore backup to local database [BACKUP_FILE=filename.dump] ⚠ approval [SKIP_CONFIRM=true to skip prompt]
	@if [ -z "$(BACKUP_FILE)" ]; then \
		echo "❌ Error: BACKUP_FILE must be specified (e.g., BACKUP_FILE=app-2025-01-15T10-30-00.dump or BACKUP_FILE=prod-2025-01-15T10-30-00.dump)"; \
		echo "Available backups:"; \
		ls -1 data/backup/*.dump 2>/dev/null | awk '{print "BACKUP_FILE=" $$1}' || echo "  No backups found"; \
		exit 1; \
	fi
	@echo "⚠️  WARNING: This will REPLACE all data in local database!"
	@echo "This action is DESTRUCTIVE and will remove:"
	@echo "  - All local organizations, folders, use cases"
	@echo "  - All local users and sessions"
	@echo "  - All local settings and configuration"
	@echo ""
	@if [ "$(SKIP_CONFIRM)" != "true" ]; then \
		read -p "Are you sure you want to continue? Type 'RESTORE' to confirm: " confirm && [ "$$confirm" = "RESTORE" ] || (echo "❌ Operation cancelled" && exit 1); \
	fi
	@if [ ! -f "data/backup/$(BACKUP_FILE)" ]; then \
		echo "❌ Error: Backup file not found: data/backup/$(BACKUP_FILE)"; \
		exit 1; \
	fi
	@echo "🚀 Starting PostgreSQL service..."
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml up -d postgres --wait
	@echo "🔄 Restoring backup to local database..."
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml cp data/backup/$(BACKUP_FILE) postgres:/tmp/restore.dump
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -T postgres sh -c " \
		pg_restore -d postgres://app:app@localhost:5432/app --clean --if-exists --no-owner --no-privileges -v /tmp/restore.dump && rm /tmp/restore.dump"
	@echo "📊 Inspecting database after restore (before migrations)..."
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -T postgres psql -v ON_ERROR_STOP=1 -U app -d app -c 'SELECT public.oauth_refresh_invalidate_restore();'
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -T postgres psql -U app -d app -c "\
		SELECT 'initiatives' as table_name, COUNT(*) as count FROM initiatives \
		UNION ALL \
		SELECT 'folders', COUNT(*) FROM folders \
		UNION ALL \
		SELECT 'organizations', COUNT(*) FROM organizations \
		UNION ALL \
		SELECT 'settings', COUNT(*) FROM settings \
		UNION ALL \
		SELECT 'business_config', COUNT(*) FROM business_config \
		UNION ALL \
		SELECT 'job_queue', COUNT(*) FROM job_queue;"
	@echo "📋 Checking for WebAuthn tables (may not exist in old backups)..."
	@$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -T postgres psql -U app -d app -c "\
		SELECT table_name FROM information_schema.tables \
		WHERE table_schema = 'public' \
		AND table_name IN ('users', 'user_sessions', 'webauthn_credentials', 'webauthn_challenges', 'magic_links') \
		ORDER BY table_name;" || echo "  (WebAuthn tables not found - will be created by migrations)"

.PHONY: db-fresh
db-fresh: db-backup db-reset db-init ## Fresh start: backup, reset, and initialize database
	@echo "✅ Fresh database setup completed!"

# -----------------------------------------------------------------------------
# Document storage backup/restore (MinIO / S3)

DOC_BUCKET ?= $(or $(DOC_STORAGE_BUCKET),sentropic-docs-dev)
DOC_SOURCE ?= prod

# Note: mc mirror is not an atomic S3 snapshot — it lists objects at start then copies them.
# Objects created after listing starts are excluded, but an object mid-upload at list time
# may be partially copied. For write-once documents this is safe in practice.

MINIO_EXEC = $(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -T --user $$(id -u):$$(id -g) -e MC_CONFIG_DIR=/tmp/.mc-$$$$ minio

.PHONY: doc-backup
doc-backup: backup-dir up ## Backup local documents to file
	@echo "💾 Creating backup from local documents..."
	@TIMESTAMP=$$(date +%Y-%m-%dT%H-%M-%S); \
	BACKUP_FILE="data/backup/docs-app-$${TIMESTAMP}.tar.gz"; \
	echo "▶ Backing up to $${BACKUP_FILE}..."; \
	$(MINIO_EXEC) sh -c "\
		mc alias set local http://localhost:9000 \$${MINIO_ROOT_USER:-minioadmin} \$${MINIO_ROOT_PASSWORD:-minioadmin} --api s3v4 2>/dev/null; \
		rm -rf /backups/tmp/docs-$${TIMESTAMP} && mkdir -p /backups/tmp/docs-$${TIMESTAMP}; \
		mc mirror --overwrite local/$(DOC_BUCKET) /backups/tmp/docs-$${TIMESTAMP}/ \
	" && \
	cd data/backup/tmp/docs-$${TIMESTAMP} && tar czf ../../docs-app-$${TIMESTAMP}.tar.gz . && cd ../../../.. && \
	rm -rf data/backup/tmp/docs-$${TIMESTAMP} && \
	echo "✅ Backup created: $${BACKUP_FILE}"

.PHONY: doc-backup-prod
doc-backup-prod: backup-dir up ## Backup production documents to local file (uses DOC_STORAGE_*_PROD from .env)
	@echo "💾 Creating backup from production documents..."
	@if [ -z "$$DOC_STORAGE_ENDPOINT_PROD" ]; then \
		echo "❌ Error: DOC_STORAGE_ENDPOINT_PROD must be set in .env file"; \
		exit 1; \
	fi
	@TIMESTAMP=$$(date +%Y-%m-%dT%H-%M-%S); \
	BACKUP_FILE="data/backup/docs-prod-$${TIMESTAMP}.tar.gz"; \
	echo "▶ Backing up to $${BACKUP_FILE}..."; \
	$(MINIO_EXEC) sh -c "\
		mc alias set prodstore $$DOC_STORAGE_ENDPOINT_PROD $$DOC_STORAGE_ACCESS_KEY_PROD $$DOC_STORAGE_SECRET_KEY_PROD --api s3v4 2>/dev/null; \
		rm -rf /backups/tmp/docs-$${TIMESTAMP} && mkdir -p /backups/tmp/docs-$${TIMESTAMP}; \
		mc mirror --overwrite prodstore/$$DOC_STORAGE_BUCKET_NAME_PROD /backups/tmp/docs-$${TIMESTAMP}/ \
	" && \
	cd data/backup/tmp/docs-$${TIMESTAMP} && tar czf ../../docs-prod-$${TIMESTAMP}.tar.gz . && cd ../../../.. && \
	rm -rf data/backup/tmp/docs-$${TIMESTAMP} && \
	echo "✅ Backup created: $${BACKUP_FILE}"

.PHONY: doc-restore
doc-restore: up ## Restore document backup to local MinIO [BACKUP_FILE=filename.tar.gz]
	@if [ -z "$(BACKUP_FILE)" ]; then \
		echo "❌ Error: BACKUP_FILE must be specified (e.g., BACKUP_FILE=docs-prod-2026-03-22T12-00-00.tar.gz or BACKUP_FILE=docs-app-2026-03-22T12-00-00.tar.gz)"; \
		echo "Available backups:"; \
		ls -1 data/backup/docs-*.tar.gz 2>/dev/null | sed 's|data/backup/||' | awk '{print "  BACKUP_FILE=" $$1}' || echo "  No backups found"; \
		exit 1; \
	fi
	@if [ ! -f "data/backup/$(BACKUP_FILE)" ]; then \
		echo "❌ Error: Backup file not found: data/backup/$(BACKUP_FILE)"; \
		exit 1; \
	fi
	@echo "📥 Restoring documents from $(BACKUP_FILE)..."
	@TMPNAME="doc-restore-$$(date +%s)"; \
	mkdir -p data/backup/tmp/$$TMPNAME && \
	tar xzf data/backup/$(BACKUP_FILE) -C data/backup/tmp/$$TMPNAME && \
	$(MINIO_EXEC) sh -c "\
		mc alias set local http://localhost:9000 \$${MINIO_ROOT_USER:-minioadmin} \$${MINIO_ROOT_PASSWORD:-minioadmin} --api s3v4 2>/dev/null; \
		mc mb --ignore-existing local/$(DOC_BUCKET); \
		mc mirror --overwrite /backups/tmp/$$TMPNAME/ local/$(DOC_BUCKET)/ \
	" && \
	rm -rf data/backup/tmp/$$TMPNAME
	@echo "✅ Documents restored to local bucket $(DOC_BUCKET)"

.PHONY: restart-api
restart-api: ## Restart API service
	@echo "🔄 Restarting API service..."
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml restart api

.PHONY: restart-db
restart-db: ## Restart database service
	@echo "🔄 Restarting database service..."
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml restart sqlite

.PHONY: db-seed
db-seed:
	$(COMPOSE_RUN_API) npm run db:seed

.PHONY: db-seed-test
db-seed-test: ## Seed database with test data for E2E tests
	$(DOCKER_COMPOSE) exec api sh -lc 'if [ -f dist/tests/utils/seed-test-data.js ]; then node dist/tests/utils/seed-test-data.js; else npx --no-install tsx tests/utils/seed-test-data.ts; fi'

.PHONY: db-migrate-data
db-migrate-data: ## Migrate initiatives data to JSONB data field
	$(COMPOSE_RUN_API) npm run db:migrate-data

.PHONY: db-create-indexes
db-create-indexes: ## Create recommended indexes for initiatives table
	$(COMPOSE_RUN_API) npm run db:create-indexes

.PHONY: db-lint
db-lint:
	@echo "Database lint placeholder" && exit 0

# -----------------------------------------------------------------------------
# Component auditing
# -----------------------------------------------------------------------------

# Generic component audit pattern: audit-<service> COMPONENT=<component>
# Usage examples:
#   make audit-api COMPONENT=node          # Check Node.js version
#   make audit-api COMPONENT=hono          # Check Hono library version
#   make audit-api COMPONENT=drizzle-orm   # Check Drizzle ORM library version
#   make audit-api COMPONENT=npm           # Check all outdated npm packages
#   make audit-ui COMPONENT=node           # Check Node.js version
#   make audit-ui COMPONENT=svelte         # Check Svelte library version
#   make audit-ui COMPONENT=vite           # Check Vite library version
#   make audit-ui COMPONENT=npm            # Check all outdated npm packages
#   make audit-infra COMPONENT=node        # Check Node.js base image version
#   make audit-infra COMPONENT=docker      # Check Docker version
# Services: api, ui, infra
# Component: node (for Node.js version) or any npm package name (for library version check)
.PHONY: audit-%
audit-%: ## Audit components for service (usage: make audit-<service> COMPONENT=<component>)
	@if [ -z "$(COMPONENT)" ]; then \
		echo "❌ Error: COMPONENT variable not set"; \
		echo "Usage: make audit-$* COMPONENT=<component>"; \
		echo "Examples:"; \
		echo "  make audit-$* COMPONENT=node     # Check Node.js version"; \
		echo "  make audit-$* COMPONENT=<lib>    # Check library version (e.g., hono, svelte, vite)"; \
		echo "  make audit-$* COMPONENT=npm      # Check all outdated npm packages"; \
		exit 1; \
	fi; \
	if [ "$*" = "api" ] || [ "$*" = "ui" ]; then \
		if [ "$(COMPONENT)" = "node" ]; then \
			echo "📦 Checking Node.js version for $*..."; \
			$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps -e TARGET=development --entrypoint="" $* node --version; \
		elif [ "$(COMPONENT)" = "npm" ]; then \
			echo "📦 Auditing NPM packages for $*..."; \
			$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps -e TARGET=development $* npm outdated || echo 'No outdated packages'; \
		elif [ "$(COMPONENT)" = "nginx" ] && [ "$*" = "ui" ]; then \
			echo "🌐 Checking Nginx version (ui production)..."; \
			$(DOCKER_COMPOSE) -f docker-compose.yml run --rm --no-deps -e TARGET=production ui nginx -v; \
		else \
			echo "📦 Checking $(COMPONENT) version for $*..."; \
			$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps -e TARGET=development $* sh -c "grep '\"$(COMPONENT)\"' package.json && npm view $(COMPONENT) version"; \
		fi; \
	elif [ "$*" = "infra" ]; then \
		if [ "$(COMPONENT)" = "docker" ]; then \
			echo "🐳 Checking Docker version..."; \
			docker --version; \
			$(DOCKER_COMPOSE) --version; \
		elif [ "$(COMPONENT)" = "postgres" ]; then \
			echo "🐘 Checking PostgreSQL version..."; \
			$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps postgres postgres --version; \
		elif [ "$(COMPONENT)" = "nginx" ]; then \
			echo "🌐 Checking Nginx version..."; \
			TARGET=production $(DOCKER_COMPOSE) -f docker-compose.yml run --rm --no-deps ui nginx -v; \
		elif [ "$(COMPONENT)" = "maildev" ]; then \
			echo "📧 Checking MailDev version..."; \
			$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml run --rm --no-deps maildev --version 2>/dev/null || \
			grep "image:" docker-compose.yml | grep maildev | sed 's/.*image: *\(.*\)/\1/' || echo "maildev/maildev:2.0.5"; \
		else \
			echo "❌ Unknown component for infra: $(COMPONENT)"; \
			echo "Available components: docker, postgres, nginx, maildev"; \
			exit 1; \
		fi; \
	else \
		echo "❌ Unknown service: $*"; \
		echo "Available services: api, ui, infra"; \
		exit 1; \
	fi

# -----------------------------------------------------------------------------
# Security & compliance
# -----------------------------------------------------------------------------

# Generic security test pattern: test-<service>-security-<type>
# Usage: make test-api-security-sast, make test-ui-security-sca, etc.
# Services: api, ui
# Types: sast (Semgrep), sca (Trivy SCA), container (Trivy image)
.PHONY: test-%-security-sast
test-%-security-sast: ## Run SAST scan (Semgrep) on service (usage: make test-api-security-sast, make test-ui-security-sast)
	@echo "🔒 Security: Running SAST scan on $*..."
	@mkdir -p .security
	@echo "  📋 Step 1: Executing Semgrep scan..."
	@docker run --rm -v "${PWD}/$*/src:/src" semgrep/semgrep semgrep scan --config auto --severity ERROR --json > .security/sast-$*.json || true
	@echo "  📋 Step 2: Parsing results to structured format..."
	@bash scripts/security/security-parser.sh sast .security/sast-$*.json .security/sast-$*-parsed.yaml $* || exit 1
	@echo "  📋 Step 3: Checking compliance against vulnerability register..."
	@bash scripts/security/security-compliance.sh sast $* || exit 1
	@echo "✅ SAST scan completed for $*"

.PHONY: test-%-security-sca
test-%-security-sca: ## Run SCA scan (Trivy) on service (usage: make test-api-security-sca, make test-ui-security-sca)
	@echo "🔒 Security: Running SCA scan on $*..."
	@mkdir -p .security
	@echo "  📋 Step 1: Executing SCA scan..."
	@if [ "$*" = "api" ] || [ "$*" = "ui" ]; then \
		docker run --rm $(DOCKER_RUN_USER) -v "${PWD}:/workspace" -w /workspace $(HONO_NPM_IMAGE) sh -lc "npm audit --json --workspace sentropic-$* || true" > .security/sca-$*.json; \
	else \
		docker run --rm -v "${PWD}/$*:/src" aquasec/trivy fs --security-checks vuln --severity HIGH,CRITICAL --format json --quiet /src > .security/sca-$*.json || true; \
	fi
	@test -s .security/sca-$*.json || (echo "❌ SCA scanner emitted an empty report for $*" && exit 1)
	@echo "  📋 Step 2: Parsing results to structured format..."
	@bash scripts/security/security-parser.sh sca .security/sca-$*.json .security/sca-$*-parsed.yaml $* || exit 1
	@echo "  📋 Step 3: Checking compliance against vulnerability register..."
	@bash scripts/security/security-compliance.sh sca $* || exit 1
	@echo "✅ SCA scan completed for $*"

.PHONY: test-security-parser
test-security-parser: ## Verify security reports fail closed and preserve real findings
	@bash -n scripts/security/security-parser.sh scripts/security/security-compliance.sh scripts/security/security-parser-test.sh
	@bash scripts/security/security-parser-test.sh

# SECDAILY-EX1: raw daily adapter; immutable scanner/DB and native SAST await S2b/S2c.
.PHONY: security-daily-scan test-security-daily
security-daily-scan: ## Emit a local raw receipt; incomplete coverage exits nonzero
	@set -eu; source_sha="$$(git rev-parse --verify HEAD)"; \
		tree_status="$$(git status --porcelain --untracked-files=normal)"; \
		if [ -n "$$tree_status" ]; then echo 'incomplete-scan: clean source tree required (including untracked files)' >&2; exit 1; fi; \
		docker run --rm --read-only --cap-drop=ALL --security-opt=no-new-privileges --memory=512m --cpus=1 --tmpfs /tmp:rw,nosuid,nodev,size=128m \
		-u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -e SECURITY_DAILY_SOURCE_SHA="$$source_sha" \
		-v "$(CURDIR):/workspace:ro" -w /workspace $(MEMORY_L5_NODE_IMAGE) \
		sh -ec 'tool_dir="$$(mktemp -d)"; node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --ignore-scripts --no-save --no-audit --no-fund yaml@2.8.1 semver@7.7.2 >/dev/null; export MANIFEST_GUARD_TOOL_DIR="$$tool_dir"; node scripts/security/daily/scan.mjs'

test-security-daily: ## Run daily inventory, schema and adapter regressions in the approved pinned Node lane
	@$(MAKE) test-publishable-manifests MANIFEST_GUARD_IMAGE="$(MEMORY_L5_NODE_IMAGE)" SCOPE="scripts/security/daily/schema.test.mjs scripts/security/daily/inventory.test.mjs scripts/security/daily/scan.test.mjs scripts/security/daily/toolchain-contract.test.mjs scripts/security/daily/trivy.test.mjs scripts/security/daily/scanner-provenance.test.mjs scripts/security/daily/scanner-image-publish.test.mjs scripts/security/daily/workflow-contract.test.mjs scripts/security/daily/rebuild-isolation.test.mjs scripts/security/daily/report-branch-integrity.test.mjs scripts/security/daily/report-format.test.mjs scripts/security/daily/report-transfer.test.mjs scripts/security/daily/control-permit.test.mjs scripts/security/daily/control-permit-channel.test.mjs scripts/security/daily/control-clock.test.mjs scripts/security/daily/control-provisioning.test.mjs scripts/security/daily/resource-envelope.test.mjs scripts/security/daily/deadline-report.test.mjs scripts/security/daily/collector-provenance.test.mjs scripts/security/daily/control-image-publish.test.mjs scripts/security/daily/enable.test.mjs scripts/security/daily/cancellation.test.mjs scripts/security/daily/target-custody.test.mjs scripts/security/daily/ci-trigger-bridge.test.mjs scripts/security/daily/post-merge-effects.test.mjs scripts/security/daily/review.test.mjs scripts/security/daily/sast-contract.test.mjs scripts/security/daily/iac-contract.test.mjs" ENV=$(ENV)

# SECDAILY-EX1: explicit DB preparation, never scanner admission or scheduled activation.
include scripts/security/daily/qualify.mk
.PHONY: security-daily-trivy-status security-daily-trivy-prepare
security-daily-trivy-status: ## Emit frozen option B identities and qualification gaps (exits nonzero)
	@docker run --rm --network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges \
		-u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace:ro" -w /workspace \
		$(MEMORY_L5_NODE_IMAGE) node scripts/security/daily/toolchain-preflight.mjs status

security-daily-trivy-prepare: ## Ingest trusted OCI DB snapshots; qualification remains blocked (exits nonzero)
	@mkdir -p tmp/security-daily/trivy-cache && chmod 700 tmp/security-daily/trivy-cache
	@docker run --rm --read-only --cap-drop=ALL --security-opt=no-new-privileges --memory=512m --cpus=1 \
		--pids-limit=128 --tmpfs /tmp:rw,nosuid,nodev,noexec,size=128m -u "$$(id -u):$$(id -g)" \
		-v "$(CURDIR):/workspace:ro" -v "$(CURDIR)/tmp/security-daily/trivy-cache:/cache" -w /workspace \
		$(MEMORY_L5_NODE_IMAGE) node scripts/security/daily/toolchain-preflight.mjs acquire

.PHONY: test-%-security-container
test-%-security-container: ## Run container scan (Trivy) on service image (usage: make test-api-security-container, make test-ui-security-container)
	@echo "🔒 Security: Running container scan on $*..."
	@mkdir -p .security
	@echo "  📋 Step 1: Executing container scan..."
	@if [ "$*" = "api" ]; then \
		IMAGE_NAME="$(or $(API_IMAGE_REF),$(REGISTRY)/$(API_IMAGE_NAME):$(API_VERSION))"; \
		echo "  Scanning image: $$IMAGE_NAME"; \
		docker run --rm -v /var/run/docker.sock:/var/run/docker.sock aquasec/trivy image --severity HIGH,CRITICAL --format json --quiet $$IMAGE_NAME > .security/container-$*.json; \
	elif [ "$*" = "ui" ]; then \
		IMAGE_NAME="$(REGISTRY)/$(UI_IMAGE_NAME):$(UI_VERSION)"; \
		echo "  Scanning image: $$IMAGE_NAME"; \
		docker run --rm -v /var/run/docker.sock:/var/run/docker.sock aquasec/trivy image --severity HIGH,CRITICAL --format json --quiet $$IMAGE_NAME > .security/container-$*.json; \
	elif [ "$*" = "api-tool" ]; then \
		IMAGE_NAME="$(API_TOOL_IMAGE)"; \
		echo "  Scanning image: $$IMAGE_NAME"; \
		docker run --rm -v /var/run/docker.sock:/var/run/docker.sock aquasec/trivy image --severity HIGH,CRITICAL --format json --quiet $$IMAGE_NAME > .security/container-$*.json; \
	elif [ "$*" = "e2e" ]; then \
		IMAGE_NAME="$(REGISTRY)/$(E2E_IMAGE_NAME):$(E2E_VERSION)"; \
		echo "  Scanning image: $$IMAGE_NAME"; \
		docker run --rm -v /var/run/docker.sock:/var/run/docker.sock aquasec/trivy image --severity HIGH,CRITICAL --format json --quiet $$IMAGE_NAME > .security/container-$*.json; \
	else \
		IMAGE_NAME="sentropic-$*:latest"; \
		echo "  Scanning image: $$IMAGE_NAME"; \
		docker run --rm -v /var/run/docker.sock:/var/run/docker.sock aquasec/trivy image --severity HIGH,CRITICAL --format json --quiet $$IMAGE_NAME > .security/container-$*.json; \
	fi
	@test -s .security/container-$*.json || (echo "❌ Container scanner emitted an empty report for $*" && exit 1)
	@echo "  📋 Step 2: Parsing results to structured format..."
	@bash scripts/security/security-parser.sh container .security/container-$*.json .security/container-$*-parsed.yaml $* || exit 1
	@echo "  📋 Step 3: Checking compliance against vulnerability register..."
	@bash scripts/security/security-compliance.sh container $* || exit 1
	@echo "✅ Container scan completed for $*"

.PHONY: test-security-iac
test-security-iac: ## Run IaC scan (Trivy) on infrastructure configs (docker-compose.yml, Makefile)
	@echo "🔒 Security: Running IaC scan on infrastructure..."
	@mkdir -p .security
	@echo "  📋 Step 1: Executing Trivy IaC scan..."
	@docker run --rm -v "${PWD}:/src" aquasec/trivy config --severity HIGH,CRITICAL --format json --quiet /src/docker-compose.yml > .security/iac-infra.json || true
	@docker run --rm -v "${PWD}:/src" aquasec/trivy config --severity HIGH,CRITICAL --format json --quiet /src/Makefile >> .security/iac-infra.json || true
	@echo "  📋 Step 2: Parsing results to structured format..."
	@bash scripts/security/security-parser.sh iac .security/iac-infra.json .security/iac-infra-parsed.yaml infra || exit 1
	@echo "  📋 Step 3: Checking compliance against vulnerability register..."
	@bash scripts/security/security-compliance.sh iac infra || exit 1
	@echo "✅ IaC scan completed"

# Aggregate security tests by type
.PHONY: test-security-sast
test-security-sast: test-api-security-sast test-ui-security-sast ## Run SAST scans on all services
	@echo "✅ All SAST tests completed"

.PHONY: test-security-sca
test-security-sca: test-api-security-sca test-ui-security-sca ## Run SCA scans on all services
	@echo "✅ All SCA tests completed"

.PHONY: test-security-container
test-security-container: test-api-security-container test-ui-security-container ## Run container scans on all service images
	@echo "✅ All container tests completed"

# Main security test aggregate
.PHONY: test-security
test-security: test-security-sast test-security-sca test-security-container test-security-iac ## Run all security tests (SAST, SCA, Container, IaC)
	@echo "✅ All security tests completed"

# -----------------------------------------------------------------------------
# API Backend Tests (Vitest)
# -----------------------------------------------------------------------------
API_TEST_WORKERS ?= 4
API_TEST_ARGS ?=

.PHONY: test-api-%

test-api-%: ## Run API tests (usage: make test-api-unit, make test-api-queue, SCOPE=admin make test-api-unit)
	@$(API_TEST_RUN) $(if $(and $(filter 1,$(API_TEST_CI)),$(filter unit,$*)),--volume "$(CURDIR)/spec/CLI5_PRODUCT.md:/workspace/spec/CLI5_PRODUCT.md:ro") \
	  $(if $(filter 1,$(API_TEST_CI)),-e API_BASE_URL=$(API_TEST_URL)) $(if $(filter unit endpoints,$*),-e NODE_ENV=test) -e SCOPE="$(SCOPE)" -e VITEST_MAX_WORKERS="$(API_TEST_WORKERS)" -e API_TEST_ARGS="$(API_TEST_ARGS)" api sh -lc ' \
	  TEST_TYPE="$*"; \
	  requested_workers="$${VITEST_MAX_WORKERS:-4}"; \
	  extra_args="$${API_TEST_ARGS:-}"; \
	  workers=1; \
	  cleanup_scope=global; \
	  if [ "$$TEST_TYPE" = "smoke" ] || [ "$$TEST_TYPE" = "endpoints" ]; then \
	    workers="$$requested_workers"; \
	  fi; \
	  if [ "$$workers" != "1" ]; then \
	    cleanup_scope=tracked; \
	  fi; \
	  export VITEST_MAX_WORKERS="$$workers"; \
	  export TEST_CLEANUP_SCOPE="$$cleanup_scope"; \
	  if [ -n "$$SCOPE" ]; then \
	    echo "▶ Running scoped $$TEST_TYPE tests: $$SCOPE (workers=$$workers, cleanup=$$cleanup_scope, args=$${extra_args:-<none>})"; \
	    if [ -n "$$extra_args" ]; then \
	      npx --no-install vitest run $$SCOPE $$extra_args; \
	    else \
	      npx --no-install vitest run $$SCOPE; \
	    fi; \
	  else \
	    echo "▶ Running all $$TEST_TYPE tests (workers=$$workers, cleanup=$$cleanup_scope, args=$${extra_args:-<none>})"; \
	    if [ -n "$$extra_args" ]; then \
	      npm run test:$$TEST_TYPE -- $$extra_args; \
	    else \
	      npm run test:$$TEST_TYPE; \
	    fi; \
	  fi'

.PHONY: test-api-smoke-restore
test-api-smoke-restore: ## Run smoke tests in production mode (for restore validation)
	@$(API_TEST_RUN) $(if $(filter 1,$(API_TEST_CI)),-e API_BASE_URL=$(API_TEST_URL)) api sh -lc 'npm run test:smoke:restore'

.PHONY: test-canvas-live-harness
test-canvas-live-harness: ## Run the canvas-live H3 offline harness suite (DS witness 8)
	@$(API_TEST_RUN) api sh -lc 'npm run test:canvas-live-harness'

# -----------------------------------------------------------------------------
# Queue Management
# -----------------------------------------------------------------------------
.PHONY: queue-clear queue-status queue-reset

queue-clear: ## Clear all pending jobs from the queue
	@echo "🧹 Clearing job queue..."
	@curl -X POST $(API_BASE_URL)/api/v1/queue/purge -H "Content-Type: application/json" -d '{"status": "force"}' || echo "API not available, using fallback"
	@echo "✅ Queue cleared"

queue-status: ## Show current queue status
	@echo "📊 Queue status:"
	@curl -s $(API_BASE_URL)/api/v1/queue/stats | jq . || echo "API not available"

queue-reset: queue-clear ## Reset queue and clear all jobs (alias for queue-clear)

.PHONY: up-maildev
up-maildev: ## Start MailDev service in detached mode
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml up -d maildev

.PHONY: down-maildev
down-maildev: ## Stop MailDev service
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml stop maildev

# === OVH Kubernetes (poc-k8s tenant) =================================
# Tenant-scoped Make targets. The namespace + ResourceQuota + LimitRange +
# NetworkPolicy baseline are NOT applied here; they live in
# https://github.com/rhanka/poc-k8s/tree/main/tenants/sentropic — run
# `make -C ~/src/poc-k8s apply-sentropic` first.
# Every kubectl-bearing target REQUIRES KUBECONFIG: there is deliberately no
# default. The former `?= $(HOME)/.kube/poc.yaml` pointed at the retired
# Scaleway Kapsule cluster, which still holds a stale `sentropic` namespace, so
# a bare `make k8s-deploy` could apply prod manifests to the wrong cluster.
# Real prod is OVH (hlhedx.c1.bhs5.k8s.ovh.net). `require-kubeconfig` is the
# single guard: every target that runs kubectl lists it after its `:`.
K8S_NAMESPACE ?= sentropic
K8S_PREPROD_NAMESPACE ?= sentropic-preprod
K8S_ENV_FILE  ?= .env
K8S_LOG_SELECTOR ?= app.kubernetes.io/name=sentropic,app.kubernetes.io/component=api
K8S_LOG_TAIL ?= 200
K8S_LOG_PREVIOUS ?= 0
K8S_API_SMOKE_PORT ?= 18787
K8S_UI_SMOKE_PORT ?= 15173
K8S_EMAIL_SMOKE_TO ?=
K8S_EMAIL_SMOKE_TIMEOUT ?= 160
K8S_NETCHECK_HOST ?= smtp.tem.scaleway.com
K8S_NETCHECK_PORT ?= 465
K8S_NETCHECK_TIMEOUT ?= 8000
GH_REPO ?= rhanka/sentropic
GH_K8S_SECRET_NAME ?= KUBECONFIG_B64
GH_DEPLOY_RUN_ID ?=

.PHONY: require-kubeconfig
require-kubeconfig: ## Fail when KUBECONFIG is empty (dependency of every kubectl-bearing target)
	@if [ -z "$(KUBECONFIG)" ]; then \
		echo "❌ Error: KUBECONFIG must be set — pass KUBECONFIG=<path to the target cluster kubeconfig> (there is no default: the retired Scaleway cluster is not a fallback)"; \
		exit 1; \
	fi

.PHONY: k8s-deploy k8s-deploy-preprod k8s-db-restore-preprod k8s-undeploy k8s-bundle-secret k8s-status k8s-debug k8s-logs k8s-smoke k8s-api-netcheck k8s-email-smoke gh-k8s-secret gh-k8s-secret-check gh-k8s-rerun-deploy gh-k8s-watch

.PHONY: test-pages-prod-recovery
test-pages-prod-recovery: ## Rehearse against disposable PostgreSQL with no cluster access
	@set -euo pipefail; test "$(ENV)" = test-prod-as; test "$(COMPOSE_PROJECT_NAME)" = "$(ENV)"; \
	pg() { $(DOCKER_COMPOSE) -f docker-compose.yml exec -T postgres "$$@"; }; \
	$(DOCKER_COMPOSE) -f docker-compose.yml up -d --wait postgres; \
	db="pages_rehearsal_$$$$"; log=$$(mktemp); \
	pg createdb -U app "$$db"; trap 'pg dropdb -U app "$$db"; rm -f "$$log"' EXIT; \
	psql_test() { pg psql -XAtq --set ON_ERROR_STOP=on -U app -d "$$db" "$$@"; }; \
	rc=0; node deploy/ci/pages-prod/rehearse.mjs | psql_test -f - >"$$log" 2>&1 || rc=$$?; \
	cat "$$log"; test "$$rc" = 3; grep -q 'ERROR:  Resume refused: receipt or slot already active' "$$log"; \
	test "$$(psql_test -c 'SELECT count(*) FROM public.__drizzle_control_migrations WHERE asset_id IS NOT NULL')" = 15; \
	echo 'PASS repeat refused and 15 active assets preserved'

# BR1263-EX1. Private tenant KUBECONFIG inherited by name only.
.PHONY: k8s-deploy-pages-sequenced k8s-pages-image-rollback k8s-pages-image-resume
k8s-deploy-pages-sequenced k8s-pages-image-rollback k8s-pages-image-resume: require-kubeconfig
	@node deploy/ci/pages-prod/operator.mjs $(if $(filter k8s-deploy-pages-sequenced,$@),deploy,$(patsubst k8s-pages-image-%,%,$@))

k8s-deploy: require-kubeconfig ## Apply the prod-a4 overlay (kustomize) on the poc cluster — ingress is part of the overlay
	# BR-55a: one kustomize apply (base + overlays/prod-a4, T3 A4 cutover). The standalone IdP
	# (auth.sent-tech.ca) runs from the SAME api image; the api owns migrations on the
	# shared DB and the IdP runs none of its own. The prod overlay sets
	# namespace=sentropic and includes the ingress (the old K8S_INGRESS gate is gone).
	# Image = base default (:main) until the release pipeline pins a tag (BR-55c/d).
	KUBECONFIG=$(KUBECONFIG) kubectl apply -k deploy/k8s/overlays/prod-a4
	-KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) delete deployment/maildev service/maildev networkpolicy/allow-api-to-maildev --ignore-not-found
	KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) rollout status deploy/api      --timeout=300s
	KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) rollout status deploy/auth-idp --timeout=300s
	KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) rollout status deploy/ui       --timeout=300s

k8s-deploy-preprod: require-kubeconfig ## BR-55c: apply overlays/preprod-a4 (ns sentropic-preprod) with the digests pinned in overlays/preprod. NEVER touches the prod (sentropic) ns.
	# The preprod-scoped KUBECONFIG (poc-k8s, namespace-scoped to sentropic-preprod) can ONLY
	# write this ns — the prod `sentropic` ns is unreachable. The auth-idp shares the api
	# image. deploy-preprod runs `make preprod-repin` first (BRREPIN-EX1).
	KUBECONFIG=$(KUBECONFIG) kubectl apply -k deploy/k8s/overlays/preprod-a4
	KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_PREPROD_NAMESPACE) rollout status deploy/api      --timeout=300s
	KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_PREPROD_NAMESPACE) rollout status deploy/auth-idp --timeout=300s
	KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_PREPROD_NAMESPACE) rollout status deploy/ui       --timeout=300s

k8s-db-restore-preprod: require-kubeconfig ## Seed the preprod DB from a prod dump [BACKUP_FILE=prod-*.dump] ⚠ approval [SKIP_CONFIRM=true to skip prompt]
	# MANUAL ONLY — never wire this into a push-triggered job. It copies real
	# production data into the less-protected preprod namespace (owner-requested,
	# 2026-07-29). Produce the dump with `make db-backup-prod KUBECONFIG=<prod>`,
	# then run this with the PREPROD kubeconfig. The namespace guard below refuses
	# to run when K8S_PREPROD_NAMESPACE has been pointed at the prod namespace, so
	# a copy/paste of the prod kubeconfig cannot silently overwrite production.
	@test "$(K8S_PREPROD_NAMESPACE)" != "$(K8S_NAMESPACE)" || { echo "❌ Refusing: K8S_PREPROD_NAMESPACE equals the prod namespace ($(K8S_NAMESPACE))"; exit 1; }
	@if [ -z "$(KUBECONFIG)" ]; then echo "❌ Error: KUBECONFIG must be set (preprod kubeconfig)"; exit 1; fi
	@if [ -z "$(BACKUP_FILE)" ]; then \
		echo "❌ Error: BACKUP_FILE must be specified (e.g. BACKUP_FILE=prod-2026-07-29T04-00-00.dump)"; \
		echo "Available backups:"; \
		ls -1 data/backup/prod-*.dump 2>/dev/null | awk '{print "BACKUP_FILE=" $$1}' || echo "  No prod backups found"; \
		exit 1; \
	fi
	@test -f "data/backup/$(BACKUP_FILE)" || { echo "❌ Error: backup file not found: data/backup/$(BACKUP_FILE)"; exit 1; }
	@echo "⚠️  WARNING: this REPLACES all data in the $(K8S_PREPROD_NAMESPACE) database with production data."
	@if [ "$(SKIP_CONFIRM)" != "true" ]; then \
		read -p "Type 'RESTORE' to confirm: " confirm && [ "$$confirm" = "RESTORE" ] || (echo "❌ Operation cancelled" && exit 1); \
	fi
	@set -eu ; \
	POD=$$(KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_PREPROD_NAMESPACE) get pods -l app.kubernetes.io/name=sentropic,app.kubernetes.io/component=postgres -o jsonpath='{.items[0].metadata.name}'); \
	test -n "$$POD" || { echo "❌ Error: no postgres pod found in namespace $(K8S_PREPROD_NAMESPACE)"; exit 1; }; \
	PGPASSWORD=$$(KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_PREPROD_NAMESPACE) get secret sentropic-postgres -o jsonpath='{.data.POSTGRES_PASSWORD}' | base64 -d); \
	KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_PREPROD_NAMESPACE) exec -i "$$POD" -- env PGPASSWORD="$$PGPASSWORD" \
		psql -q -h 127.0.0.1 -U app -d app < deploy/ci/artifact-data-guard/refuse-artifact-data.sql \
		|| { echo "❌ Refusing: $(K8S_PREPROD_NAMESPACE) holds artifact data that this restore would delete (BRREPIN-EX1)"; exit 1; }; \
	echo "▶ Restoring data/backup/$(BACKUP_FILE) into $(K8S_PREPROD_NAMESPACE)/$$POD..."; \
	KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_PREPROD_NAMESPACE) exec -i "$$POD" -- env PGPASSWORD="$$PGPASSWORD" \
		pg_restore -h 127.0.0.1 -U app -d app --clean --if-exists --no-owner --no-privileges < "data/backup/$(BACKUP_FILE)"; \
	KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_PREPROD_NAMESPACE) exec "$$POD" -- env PGPASSWORD="$$PGPASSWORD" \
		psql -v ON_ERROR_STOP=1 -h 127.0.0.1 -U app -d app -c 'SELECT public.oauth_refresh_invalidate_restore();'; \
	echo "✅ Preprod database restored from data/backup/$(BACKUP_FILE)"

k8s-undeploy: require-kubeconfig ## Delete the tenant workload (namespace + quotas owned by poc-k8s stay)
	-KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) delete deployment/maildev service/maildev networkpolicy/allow-api-to-maildev --ignore-not-found
	-KUBECONFIG=$(KUBECONFIG) kubectl delete -k deploy/k8s/overlays/prod --ignore-not-found
	-KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) delete secret sentropic-postgres sentropic-api --ignore-not-found

k8s-bundle-secret: require-kubeconfig ## Create/update the namespace Secrets from $(K8S_ENV_FILE) (.env)
	@echo 'ERROR: generic secret regeneration is frozen after T3; use the reviewed tenant key custody procedure.' >&2; exit 1
	@test -f $(K8S_ENV_FILE) || { echo "missing $(K8S_ENV_FILE)" >&2; exit 1; }
	@set -eu ; \
	get() { awk -v key="$$1" '\
		BEGIN { value = "" } \
		{ \
			line = $$0; \
			sub(/\r$$/, "", line); \
			if (line ~ /^[[:space:]]*#/) next; \
			sub(/^[[:space:]]*export[[:space:]]+/, "", line); \
			if (index(line, key "=") == 1) { \
				value = substr(line, length(key) + 2); \
				if (value ~ /^"/) { \
					sub(/^"/, "", value); \
					sub(/"[[:space:]]*(#.*)?$$/, "", value); \
				} else { \
					sub(/[[:space:]]+#.*$$/, "", value); \
				} \
			} \
		} \
		END { printf "%s", value }' "$(K8S_ENV_FILE)" ; } ; \
	get_poc_export() { awk -v key="$$1" '\
		BEGIN { value = "" } \
		{ \
			line = $$0; \
			sub(/\r$$/, "", line); \
			if (line !~ /^[[:space:]]*#[[:space:]]*export[[:space:]]+/) next; \
			sub(/^[[:space:]]*#[[:space:]]*export[[:space:]]+/, "", line); \
			if (index(line, key "=") == 1) { \
				value = substr(line, length(key) + 2); \
				sub(/[[:space:]]+#.*$$/, "", value); \
				gsub(/^"/, "", value); \
				gsub(/"$$/, "", value); \
			} \
		} \
		END { printf "%s", value }' "$(K8S_ENV_FILE)" ; } ; \
	JWT_SECRET=$$(get JWT_SECRET) ; SECRET_ENC_KEY=$$(get SECRET_ENCRYPTION_KEY) ; \
	require_secret() { \
	  if ! printf '%s' "$$2" | awk 'BEGIN { RS = "\0" } { gsub(/^[[:space:]]+|[[:space:]]+$$/, ""); valid = length($$0) >= 32 } END { exit !valid }'; then \
	    echo "$$1 must contain at least 32 non-padding characters" >&2; exit 1; \
	  fi; \
	} ; \
	require_secret JWT_SECRET "$$JWT_SECRET" ; require_secret SECRET_ENCRYPTION_KEY "$$SECRET_ENC_KEY" ; \
	POSTGRES_PASSWORD=$$(get POSTGRES_PASSWORD) ; [ -n "$$POSTGRES_PASSWORD" ] || POSTGRES_PASSWORD=app ; \
	KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) create secret generic sentropic-postgres \
	  --from-literal=POSTGRES_PASSWORD="$$POSTGRES_PASSWORD" \
	  --dry-run=client -o yaml | KUBECONFIG=$(KUBECONFIG) kubectl apply -f - ; \
	OPENAI=$$(get OPENAI_API_KEY) ; ANTHROPIC=$$(get ANTHROPIC_API_KEY) ; GEMINI=$$(get GEMINI_API_KEY) ; \
	JEV=$$(get JEV_API_KEY) ; DECISION_PROFILE=$$(get DECISION_EXECUTION_PROFILE) ; \
	MISTRAL=$$(get MISTRAL_API_KEY) ; COHERE=$$(get COHERE_API_KEY) ; TAVILY=$$(get TAVILY_API_KEY) ; \
	GD_CID=$$(get GOOGLE_DRIVE_CLIENT_ID) ; GD_CS=$$(get GOOGLE_DRIVE_CLIENT_SECRET) ; \
	GD_PK=$$(get GOOGLE_DRIVE_PICKER_API_KEY) ; GD_PID=$$(get GOOGLE_DRIVE_PICKER_APP_ID) ; \
	DS_AK=$$(get DOC_STORAGE_ACCESS_KEY) ; DS_SK=$$(get DOC_STORAGE_SECRET_KEY) ; DS_BK=$$(get DOC_STORAGE_BUCKET) ; \
	DS_EP=$$(get DOC_STORAGE_ENDPOINT) ; DS_RG=$$(get DOC_STORAGE_REGION) ; \
	SCW_TEM=$$(get SCW_TEM_SECRET_KEY) ; OAUTH_KEK=$$(get OAUTH_SIGNING_KEK) ; \
	GOA_CID=$$(get GOOGLE_OAUTH_CLIENT_ID) ; GOA_CS=$$(get GOOGLE_OAUTH_CLIENT_SECRET) ; \
	GOA_RU=$$(get GOOGLE_OAUTH_REDIRECT_URI) ; \
	GHOA_CID=$$(get GITHUB_OAUTH_CLIENT_ID) ; GHOA_CS=$$(get GITHUB_OAUTH_CLIENT_SECRET) ; \
	GHOA_RU=$$(get GITHUB_OAUTH_REDIRECT_URI) ; \
	MSOA_CID=$$(get MICROSOFT_OAUTH_CLIENT_ID) ; MSOA_CS=$$(get MICROSOFT_OAUTH_CLIENT_SECRET) ; \
	MSOA_RU=$$(get MICROSOFT_OAUTH_REDIRECT_URI) ; MSOA_TENANT=$$(get MICROSOFT_OAUTH_TENANT) ; \
	APOA_CID=$$(get APPLE_OAUTH_CLIENT_ID) ; APOA_TEAM=$$(get APPLE_TEAM_ID) ; APOA_KEY=$$(get APPLE_KEY_ID) ; \
	APOA_RU=$$(get APPLE_OAUTH_REDIRECT_URI) ; \
	APOA_PK_B64=$$(get APPLE_PRIVATE_KEY_B64) ; \
	APOA_PK=$$(printf '%s' "$$APOA_PK_B64" | base64 -d; printf x) ; APOA_PK=$${APOA_PK%x} ; \
	FBOA_CID=$$(get FACEBOOK_OAUTH_CLIENT_ID) ; FBOA_CS=$$(get FACEBOOK_OAUTH_CLIENT_SECRET) ; \
	FBOA_RU=$$(get FACEBOOK_OAUTH_REDIRECT_URI) ; \
	DATABASE_URL=$$(get DATABASE_URL) ; [ -n "$$DATABASE_URL" ] || DATABASE_URL="postgres://app:$${POSTGRES_PASSWORD}@postgres:5432/app" ; \
	KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) create secret generic sentropic-api \
	  --from-literal=DATABASE_URL="$$DATABASE_URL" \
	  --from-literal=OPENAI_API_KEY="$$OPENAI" \
	  --from-literal=JEV_API_KEY="$$JEV" \
	  --from-literal=DECISION_EXECUTION_PROFILE="$$DECISION_PROFILE" \
	  --from-literal=ANTHROPIC_API_KEY="$$ANTHROPIC" \
	  --from-literal=GEMINI_API_KEY="$$GEMINI" \
	  --from-literal=MISTRAL_API_KEY="$$MISTRAL" \
	  --from-literal=COHERE_API_KEY="$$COHERE" \
	  --from-literal=TAVILY_API_KEY="$$TAVILY" \
	  --from-literal=DOC_STORAGE_ACCESS_KEY="$$DS_AK" \
	  --from-literal=DOC_STORAGE_SECRET_KEY="$$DS_SK" \
	  --from-literal=DOC_STORAGE_BUCKET="$$DS_BK" \
	  --from-literal=DOC_STORAGE_ENDPOINT="$$DS_EP" \
	  --from-literal=DOC_STORAGE_REGION="$$DS_RG" \
	  --from-literal=GOOGLE_DRIVE_CLIENT_ID="$$GD_CID" \
	  --from-literal=GOOGLE_DRIVE_CLIENT_SECRET="$$GD_CS" \
	  --from-literal=GOOGLE_DRIVE_PICKER_API_KEY="$$GD_PK" \
	  --from-literal=GOOGLE_DRIVE_PICKER_APP_ID="$$GD_PID" \
	  --from-literal=SCW_TEM_SECRET_KEY="$$SCW_TEM" \
	  --from-literal=OAUTH_SIGNING_KEK="$$OAUTH_KEK" \
	  --from-literal=JWT_SECRET="$$JWT_SECRET" \
	  --from-literal=SECRET_ENCRYPTION_KEY="$$SECRET_ENC_KEY" \
	  --from-literal=GOOGLE_OAUTH_CLIENT_ID="$$GOA_CID" \
	  --from-literal=GOOGLE_OAUTH_CLIENT_SECRET="$$GOA_CS" \
	  --from-literal=GOOGLE_OAUTH_REDIRECT_URI="$$GOA_RU" \
	  --from-literal=GITHUB_OAUTH_CLIENT_ID="$$GHOA_CID" \
	  --from-literal=GITHUB_OAUTH_CLIENT_SECRET="$$GHOA_CS" \
	  --from-literal=GITHUB_OAUTH_REDIRECT_URI="$$GHOA_RU" \
	  --from-literal=MICROSOFT_OAUTH_CLIENT_ID="$$MSOA_CID" \
	  --from-literal=MICROSOFT_OAUTH_CLIENT_SECRET="$$MSOA_CS" \
	  --from-literal=MICROSOFT_OAUTH_REDIRECT_URI="$$MSOA_RU" \
	  --from-literal=MICROSOFT_OAUTH_TENANT="$$MSOA_TENANT" \
	  --from-literal=APPLE_OAUTH_CLIENT_ID="$$APOA_CID" \
	  --from-literal=APPLE_TEAM_ID="$$APOA_TEAM" \
	  --from-literal=APPLE_KEY_ID="$$APOA_KEY" \
	  --from-literal=APPLE_PRIVATE_KEY="$$APOA_PK" \
	  --from-literal=APPLE_OAUTH_REDIRECT_URI="$$APOA_RU" \
	  --from-literal=FACEBOOK_OAUTH_CLIENT_ID="$$FBOA_CID" \
	  --from-literal=FACEBOOK_OAUTH_CLIENT_SECRET="$$FBOA_CS" \
	  --from-literal=FACEBOOK_OAUTH_REDIRECT_URI="$$FBOA_RU" \
	  --dry-run=client -o yaml | KUBECONFIG=$(KUBECONFIG) kubectl apply -f - ; \
	S3_AK=$$(get S3_ACCESS_KEY) ; S3_SK=$$(get S3_SECRET_KEY) ; S3_BK=$$(get S3_BUCKET) ; \
	S3_EP=$$(get S3_ENDPOINT) ; S3_RG=$$(get S3_REGION) ; \
	KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) create secret generic sentropic-pgbackup \
	  --from-literal=S3_ACCESS_KEY="$$S3_AK" \
	  --from-literal=S3_SECRET_KEY="$$S3_SK" \
	  --from-literal=S3_BUCKET="$$S3_BK" \
	  --from-literal=S3_ENDPOINT="$$S3_EP" \
	  --from-literal=S3_REGION="$$S3_RG" \
	  --dry-run=client -o yaml | KUBECONFIG=$(KUBECONFIG) kubectl apply -f -
	@echo "==> Secrets sentropic-postgres + sentropic-api + sentropic-pgbackup ready in $(K8S_NAMESPACE)."


k8s-status: require-kubeconfig ## Snapshot of the sentropic tenant on the poc cluster
	@KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) get deploy,statefulset,svc,ingress 2>/dev/null || true
	@echo "" ; KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) get pods -o wide 2>/dev/null || true

k8s-debug: require-kubeconfig ## Show pod descriptions and recent events for the sentropic tenant
	@echo "==> Pods"
	@KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) get pods -o wide
	@echo ""
	@echo "==> Network policies"
	@KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) get networkpolicy -o wide
	@echo ""
	@echo "==> Pod descriptions"
	@KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) describe pods -l app.kubernetes.io/name=sentropic
	@echo ""
	@echo "==> Recent events"
	@KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) get events --sort-by=.lastTimestamp

k8s-logs: require-kubeconfig ## Show recent logs for a tenant pod selector (K8S_LOG_SELECTOR=..., K8S_LOG_TAIL=...)
	@if [ "$(K8S_LOG_PREVIOUS)" = "1" ]; then \
	  KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) logs -l "$(K8S_LOG_SELECTOR)" --tail="$(K8S_LOG_TAIL)" --all-containers=true --prefix=true --previous; \
	else \
	  KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) logs -l "$(K8S_LOG_SELECTOR)" --tail="$(K8S_LOG_TAIL)" --all-containers=true --prefix=true; \
	fi

k8s-smoke: require-kubeconfig ## Smoke-test api and ui through temporary port-forwards
	@set -eu ; \
	smoke() { \
	  name="$$1"; local_port="$$2"; remote_port="$$3"; path="$$4"; log="$$(mktemp)"; \
	  KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) port-forward "svc/$$name" "$$local_port:$$remote_port" >"$$log" 2>&1 & pid="$$!"; \
	  ok=0; \
	  for _ in $$(seq 1 30); do \
	    if curl -fsS "http://127.0.0.1:$$local_port$$path" >/dev/null 2>&1; then ok=1; break; fi; \
	    sleep 1; \
	  done; \
	  kill "$$pid" >/dev/null 2>&1 || true; \
	  wait "$$pid" >/dev/null 2>&1 || true; \
	  if [ "$$ok" != "1" ]; then echo "ERROR: $$name smoke failed"; cat "$$log"; rm -f "$$log"; exit 1; fi; \
	  rm -f "$$log"; echo "OK: $$name $$path"; \
	}; \
	smoke api "$(K8S_API_SMOKE_PORT)" 8787 /api/v1/health; \
	smoke ui "$(K8S_UI_SMOKE_PORT)" 5173 /

k8s-api-netcheck: require-kubeconfig ## Check TCP connectivity from the k8s api pod (K8S_NETCHECK_HOST=..., K8S_NETCHECK_PORT=...)
	@KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) exec deploy/api -- env \
	  K8S_NETCHECK_HOST="$(K8S_NETCHECK_HOST)" \
	  K8S_NETCHECK_PORT="$(K8S_NETCHECK_PORT)" \
	  K8S_NETCHECK_TIMEOUT="$(K8S_NETCHECK_TIMEOUT)" \
	  node -e 'const net = require("node:net"); const host = process.env.K8S_NETCHECK_HOST; const port = Number(process.env.K8S_NETCHECK_PORT); const timeout = Number(process.env.K8S_NETCHECK_TIMEOUT); const started = Date.now(); const socket = net.createConnection({ host, port }); let finished = false; function finish(code, msg) { if (finished) return; finished = true; console.log(msg + " elapsed_ms=" + (Date.now() - started)); socket.destroy(); process.exit(code); } socket.setTimeout(timeout); socket.once("connect", () => finish(0, "OK: " + host + ":" + port + " reachable")); socket.once("timeout", () => finish(2, "ERROR: " + host + ":" + port + " timed out after " + timeout + "ms")); socket.once("error", (err) => finish(1, "ERROR: " + host + ":" + port + " " + (err.code || err.message)));'

k8s-email-smoke: require-kubeconfig ## Send a live email verification smoke via the k8s api (K8S_EMAIL_SMOKE_TO=...)
	@test -n "$(K8S_EMAIL_SMOKE_TO)" || { echo "ERROR: set K8S_EMAIL_SMOKE_TO=<recipient email>" >&2; exit 1; }
	@set -eu ; \
	log="$$(mktemp)" ; body="$$(mktemp)" ; pid="" ; \
	cleanup() { \
	  if [ -n "$$pid" ]; then kill "$$pid" >/dev/null 2>&1 || true; wait "$$pid" >/dev/null 2>&1 || true; fi; \
	  rm -f "$$log" "$$body"; \
	} ; \
	trap cleanup EXIT ; \
	KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) port-forward svc/api "$(K8S_API_SMOKE_PORT):8787" >"$$log" 2>&1 & pid="$$!" ; \
	ok=0 ; \
	for _ in $$(seq 1 30); do \
	  if curl -fsS "http://127.0.0.1:$(K8S_API_SMOKE_PORT)/api/v1/health" >/dev/null 2>&1; then ok=1; break; fi; \
	  sleep 1; \
	done ; \
	if [ "$$ok" != "1" ]; then echo "ERROR: api port-forward failed"; cat "$$log"; exit 1; fi ; \
	status="$$(curl -sS -o "$$body" -w "%{http_code}" \
	  --max-time "$(K8S_EMAIL_SMOKE_TIMEOUT)" \
	  -H "Content-Type: application/json" \
	  --data '{"email":"$(K8S_EMAIL_SMOKE_TO)"}' \
	  "http://127.0.0.1:$(K8S_API_SMOKE_PORT)/api/v1/auth/email/verify-request")" ; \
	if [ "$$status" != "200" ]; then echo "ERROR: email smoke returned HTTP $$status"; cat "$$body"; exit 1; fi ; \
	if ! grep -q '"success"[[:space:]]*:[[:space:]]*true' "$$body"; then echo "ERROR: email smoke response did not confirm success"; cat "$$body"; exit 1; fi ; \
	echo "OK: verification email request accepted for $(K8S_EMAIL_SMOKE_TO)"

gh-k8s-secret: ## Create/update GH Actions secret KUBECONFIG_B64 from $(KUBECONFIG)
	@test -s "$(KUBECONFIG)" || (echo "ERROR: missing or empty KUBECONFIG=$(KUBECONFIG)" >&2; exit 1)
	@command -v gh >/dev/null 2>&1 || (echo "ERROR: gh CLI is required" >&2; exit 1)
	@echo "Setting GitHub Actions secret $(GH_K8S_SECRET_NAME) in $(GH_REPO) from $(KUBECONFIG)."
	@echo "The secret value is piped to gh and is not printed or written to disk."
	@base64 "$(KUBECONFIG)" | tr -d '\n' | gh secret set "$(GH_K8S_SECRET_NAME)" --repo "$(GH_REPO)"
	@echo "GitHub Actions secret $(GH_K8S_SECRET_NAME) updated in $(GH_REPO)."

gh-k8s-secret-check: ## Check that the GH Actions kubeconfig secret exists
	@command -v gh >/dev/null 2>&1 || (echo "ERROR: gh CLI is required" >&2; exit 1)
	@gh secret list --repo "$(GH_REPO)" | awk -v name="$(GH_K8S_SECRET_NAME)" 'BEGIN { found=0 } $$1 == name { found=1 } END { if (found) { printf "OK: GitHub Actions secret %s exists\n", name; exit 0 } printf "ERROR: GitHub Actions secret %s not found\n", name; exit 1 }'

gh-k8s-rerun-deploy: ## Rerun failed jobs of a GitHub Actions deploy run (GH_DEPLOY_RUN_ID=...)
	@test -n "$(GH_DEPLOY_RUN_ID)" || (echo "ERROR: GH_DEPLOY_RUN_ID is required, for example GH_DEPLOY_RUN_ID=26159456218" >&2; exit 1)
	gh run rerun "$(GH_DEPLOY_RUN_ID)" --failed --repo "$(GH_REPO)"

gh-k8s-watch: ## Watch a GitHub Actions deploy run until completion (GH_DEPLOY_RUN_ID=...)
	@test -n "$(GH_DEPLOY_RUN_ID)" || (echo "ERROR: GH_DEPLOY_RUN_ID is required, for example GH_DEPLOY_RUN_ID=26159456218" >&2; exit 1)
	gh run watch "$(GH_DEPLOY_RUN_ID)" --repo "$(GH_REPO)" --interval 30 --exit-status

# --- Email-code HMAC key custody (Q-K=A, method qk-secret-custody-r2, BR900-EX1) --
# Generation and rotation bookkeeping run ONLY through these reviewed targets
# (node deploy/ci/email-code-hmac/custody.mjs). The key value never prints, never
# enters argv or a child environment: the .env write goes through a private
# exclusive 0600 descriptor (fsync + atomic rename) and the GitHub deposit pipes
# the value to `gh secret set` on stdin. ENV selects the tier and is always last:
# preprod|prod write the central .env, test-*/e2e-* write the git-ignored .env.$(ENV).
EMAIL_CODE_HMAC_TIER = $(if $(filter preprod prod,$(ENV)),$(ENV),$(if $(filter test-% e2e-%,$(ENV)),test,))
EMAIL_CODE_HMAC_ENV_FILE ?= $(if $(filter test-% e2e-%,$(ENV)),.env.$(ENV),.env)
EMAIL_CODE_HMAC_DRY_RUN_FLAG = $(if $(filter 1 true yes,$(EMAIL_CODE_HMAC_DRY_RUN)),--dry-run,)
EMAIL_CODE_HMAC_DEPOSIT_FLAG = $(if $(filter preprod prod,$(ENV)),--deposit,)

.PHONY: email-code-hmac-generate
email-code-hmac-generate: ## Generate the email-code HMAC ACTIVE key into $(EMAIL_CODE_HMAC_ENV_FILE) and deposit the GH env secret (BR900-EX1; EMAIL_CODE_HMAC_DRY_RUN=1 for dry-run)
	@case "$(ENV)" in preprod|prod|test-*|e2e-*) ;; *) echo "ERROR: ENV must be preprod, prod or test-*/e2e-* (never dev)"; exit 1 ;; esac
	@test -n "$(EMAIL_CODE_HMAC_TIER)" || { echo "ERROR: cannot derive tier from ENV=$(ENV)"; exit 1; }
	@node deploy/ci/email-code-hmac/custody.mjs generate "$(EMAIL_CODE_HMAC_TIER)" --envfile "$(EMAIL_CODE_HMAC_ENV_FILE)" --repo "$(GH_REPO)" $(EMAIL_CODE_HMAC_DRY_RUN_FLAG) $(EMAIL_CODE_HMAC_DEPOSIT_FLAG)

.PHONY: email-code-hmac-rotate-begin
email-code-hmac-rotate-begin: ## Install the next key as PREVIOUS reader (rotation phase P1, BR900-EX1)
	@case "$(ENV)" in preprod|prod|test-*|e2e-*) ;; *) echo "ERROR: ENV must be preprod, prod or test-*/e2e-* (never dev)"; exit 1 ;; esac
	@node deploy/ci/email-code-hmac/custody.mjs rotate-begin "$(EMAIL_CODE_HMAC_TIER)" --envfile "$(EMAIL_CODE_HMAC_ENV_FILE)" --repo "$(GH_REPO)" $(EMAIL_CODE_HMAC_DRY_RUN_FLAG) $(EMAIL_CODE_HMAC_DEPOSIT_FLAG)

.PHONY: email-code-hmac-rotate-promote
email-code-hmac-rotate-promote: ## Swap ACTIVE/PREVIOUS atomically (rotation phase P2, BR900-EX1)
	@case "$(ENV)" in preprod|prod|test-*|e2e-*) ;; *) echo "ERROR: ENV must be preprod, prod or test-*/e2e-* (never dev)"; exit 1 ;; esac
	@node deploy/ci/email-code-hmac/custody.mjs rotate-promote "$(EMAIL_CODE_HMAC_TIER)" --envfile "$(EMAIL_CODE_HMAC_ENV_FILE)" --repo "$(GH_REPO)" $(EMAIL_CODE_HMAC_DRY_RUN_FLAG) $(EMAIL_CODE_HMAC_DEPOSIT_FLAG)

.PHONY: email-code-hmac-rotate-retire
email-code-hmac-rotate-retire: ## Remove the PREVIOUS pair after the §4.4 zero-count proof (PROOF=<attestation file>, BR900-EX1)
	@test -n "$(PROOF)" || { echo "ERROR: PROOF=<retirement proof attestation file> is required"; exit 1; }
	@case "$(ENV)" in preprod|prod|test-*|e2e-*) ;; *) echo "ERROR: ENV must be preprod, prod or test-*/e2e-* (never dev)"; exit 1 ;; esac
	@node deploy/ci/email-code-hmac/custody.mjs rotate-retire "$(EMAIL_CODE_HMAC_TIER)" --envfile "$(EMAIL_CODE_HMAC_ENV_FILE)" --repo "$(GH_REPO)" --proof "$(PROOF)" $(EMAIL_CODE_HMAC_DRY_RUN_FLAG) $(EMAIL_CODE_HMAC_DEPOSIT_FLAG)

.PHONY: email-code-hmac-fingerprint
email-code-hmac-fingerprint: ## Print refs and keyed fingerprints only (BR900-EX1)
	@case "$(ENV)" in preprod|prod|test-*|e2e-*) ;; *) echo "ERROR: ENV must be preprod, prod or test-*/e2e-* (never dev)"; exit 1 ;; esac
	@node deploy/ci/email-code-hmac/custody.mjs fingerprint "$(EMAIL_CODE_HMAC_TIER)" --envfile "$(EMAIL_CODE_HMAC_ENV_FILE)"

.PHONY: email-code-hmac-verify-vector
email-code-hmac-verify-vector: ## Recompute test vectors and compare with EXPECTS="ref=vector ..." (BR900-EX1)
	@case "$(ENV)" in preprod|prod|test-*|e2e-*) ;; *) echo "ERROR: ENV must be preprod, prod or test-*/e2e-* (never dev)"; exit 1 ;; esac
	@node deploy/ci/email-code-hmac/custody.mjs verify-vector "$(EMAIL_CODE_HMAC_TIER)" --envfile "$(EMAIL_CODE_HMAC_ENV_FILE)" $(foreach e,$(EXPECTS),--expect "$(e)")

.PHONY: test-email-code-hmac-selftest
test-email-code-hmac-selftest: ## Offline selftests (K2/K3) of the custody tool and workflow materialize logic, no cluster (BR900-EX1)
	@case "$(ENV)" in test-*) ;; *) echo "ERROR: use ENV=test-*"; exit 1 ;; esac
	@docker run --rm --network none -u "$$(id -u):$$(id -g)" -e HOME=/tmp \
		-v "$(CURDIR)/deploy:/workspace/deploy:ro" -v "$(CURDIR)/.github:/workspace/.github:ro" \
		-v "$(CURDIR)/Makefile:/workspace/Makefile:ro" -w /workspace \
		$(LLM_MESH_NODE_IMAGE) node deploy/ci/email-code-hmac/selftest.mjs

# --- Secrets provisioning: cluster-only (mode 2) -----------------------------
# Secrets are provisioned DIRECTLY into the live cluster from a gitignored env
# file via `make k8s-bundle-secret K8S_ENV_FILE=.env.prod` (target above). No
# SealedSecrets, no controller, no secret material in git. The prod .env holds
# 24 keys (api 17 + OAUTH_SIGNING_KEK, postgres POSTGRES_PASSWORD, pgbackup S3_*)
# and lives ONLY on the operator machine + the live cluster.

# --- Postgres backup (BR37c-EX1, append-only; operator-side, live cluster) ----
# Manual trigger / restore helpers around deploy/k8s/base/70-pgbackup-cronjob.yaml.
# Backup S3 creds + bucket come from the sentropic-pgbackup SealedSecret; the
# CronJob dumps with pg_dump (initContainer) and uploads via pinned s5cmd.
# Restore downloads with an s5cmd initContainer into a shared volume before
# PostgreSQL verifies the scratch DB. These targets never hardcode a secret value.
.PHONY: k8s-pgbackup-now k8s-pgbackup-restore

k8s-pgbackup-now: require-kubeconfig ## Trigger an immediate Postgres backup Job from the CronJob and wait for completion
	@set -eu ; job="pgbackup-manual-$$(date -u +%Y%m%d%H%M%S)" ; \
	echo "==> Creating Job $$job from cronjob/pgbackup" ; \
	KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) create job "$$job" --from=cronjob/pgbackup ; \
	KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) wait --for=condition=complete --timeout=180s "job/$$job" || { \
	  echo "Job did not complete; recent logs:" >&2 ; \
	  KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) logs "job/$$job" --all-containers --tail=40 >&2 || true ; exit 1 ; } ; \
	KUBECONFIG=$(KUBECONFIG) kubectl -n $(K8S_NAMESPACE) logs "job/$$job" -c upload --tail=10 ; \
	echo "==> Backup Job $$job complete."

# --- Isolated pgbackup restore (W0-close.b, W0-EX1 lease; operator-side) ----
# Restores ONE backup object into the ISOLATED namespace/PG/DB only and prints
# the B03 backup/object manifest (key, bytes, sha256, etag, versions, counts).
# It refuses the default/prod/preprod identities, namespaces, PG hosts, DB
# names and unsafe values, ALL BEFORE any kubectl write. Guard lines
# interpolate untrusted values only inside single quotes and never print them;
# only charset-validated values reach the later lines. The source bucket is
# intentionally the live backup bucket (read-only credential). The tenant
# confirms every actual allocated name/credential (referenced by name only,
# never printed) before running. `k8s-db-restore-preprod` is excluded/untouched.
RESTORE_NAMESPACE ?= sentropic-restore-app-cm
RESTORE_PGHOST ?= postgres-restore
RESTORE_PGPORT ?= 5432
RESTORE_PGUSER ?= app_cm_restore
RESTORE_PGDB ?= app_cm_restore
RESTORE_PG_SECRET ?= postgres-restore
RESTORE_READ_SECRET ?= app-cm-restore-backup-ro
RESTORE_KEEP_DB ?= false
# BR-PGS-EX1 (scope exception, PR #1140): the CronJob writes one object per
# database at <db>/<ts>.sql.gz. `app` is the default so the everyday restore needs
# no argument; the other two are named explicitly.
PG_BACKUP_DB ?= app
PG_BACKUP_KEY ?= $(PG_BACKUP_DB)/$(PG_BACKUP_TS).sql.gz
PG_BACKUP_SHA256 ?=
RESTORE_KUBECONFIG ?=

k8s-pgbackup-restore: ## Restore a dump from S3 into the ISOLATED restore PG/DB and print the B03 manifest [PG_BACKUP_KEY=<db>/<ts>.sql.gz, RESTORE_KUBECONFIG=<restore kubeconfig>]
	@test -n "$(RESTORE_KUBECONFIG)" || { echo "ERROR: RESTORE_KUBECONFIG is required: set it to the dedicated restore-namespace kubeconfig (credential referenced by name only, never printed)" >&2; exit 1; }
	@echo '$(RESTORE_KUBECONFIG)' | grep -Eq '^/[A-Za-z0-9._/-]+$$' || { echo "ERROR: RESTORE_KUBECONFIG must be an absolute path" >&2; exit 1; }
	@test -f '$(RESTORE_KUBECONFIG)' || { echo "ERROR: RESTORE_KUBECONFIG file not found" >&2; exit 1; }
	@test '$(RESTORE_KUBECONFIG)' != "$(HOME)/.kube/poc.yaml" || { echo "ERROR: refusing default kubeconfig: it carries the production admin identity" >&2; exit 1; }
	@echo '$(PG_BACKUP_KEY)' | grep -Eq '^(app|pages|remote)/[0-9]{8}T[0-9]{6}Z\.sql\.gz$$' || { echo "ERROR: PG_BACKUP_KEY must match ^(app|pages|remote)/<YYYYMMDD>T<HHMMSS>Z.sql.gz (the per-database CronJob object format; pass PG_BACKUP_DB=<db> with PG_BACKUP_TS=<ts>)" >&2; exit 1; }
	@echo '$(RESTORE_NAMESPACE)' | grep -Eq '^[a-z0-9-]+$$' || { echo "ERROR: RESTORE_NAMESPACE must be a lowercase DNS name" >&2; exit 1; }
	@test '$(RESTORE_NAMESPACE)' != '$(K8S_NAMESPACE)' || { echo "ERROR: refusing production namespace" >&2; exit 1; }
	@test '$(RESTORE_NAMESPACE)' != '$(K8S_PREPROD_NAMESPACE)' || { echo "ERROR: refusing preprod namespace" >&2; exit 1; }
	@case '$(RESTORE_NAMESPACE)' in sentropic|sentropic-preprod) echo "ERROR: refusing reserved live namespace" >&2; exit 1 ;; esac
	@case '$(RESTORE_NAMESPACE)' in sentropic-restore-*) ;; *) echo "ERROR: RESTORE_NAMESPACE is not an isolated restore namespace (expected sentropic-restore-*)" >&2; exit 1 ;; esac
	@echo '$(RESTORE_PGHOST)' | grep -Eq '^[A-Za-z0-9.-]+$$' || { echo "ERROR: RESTORE_PGHOST must be a bare hostname" >&2; exit 1; }
	@set -eu ; \
	host_lc="$$(printf '%s' '$(RESTORE_PGHOST)' | tr '[:upper:]' '[:lower:]')" ; \
	case "$$host_lc" in postgres|postgres.sentropic*|postgres.sentropic-preprod*) echo "ERROR: refusing live Postgres host (proposed: postgres-restore)" >&2; exit 1 ;; esac ; \
	case "$$host_lc" in *[/:]*) echo "ERROR: RESTORE_PGHOST must be a bare hostname" >&2; exit 1 ;; esac ; \
	if echo "$$host_lc" | grep -Eq '^[0-9.]+$$'; then echo "ERROR: refusing IP-literal Postgres host" >&2; exit 1; fi ; \
	case "$$host_lc" in *0x*) echo "ERROR: refusing hex IP-literal Postgres host" >&2; exit 1 ;; esac ; \
	if echo "$$host_lc" | grep -Eq '\.'; then \
	  echo "$$host_lc" | grep -Eq '^[a-z0-9.-]+$$' || { echo "ERROR: RESTORE_PGHOST has illegal characters" >&2; exit 1; } ; \
	  case "$$host_lc" in *."$(RESTORE_NAMESPACE)".svc|*."$(RESTORE_NAMESPACE)".svc.cluster.local) ;; *) echo "ERROR: FQDN restore host must end in .$(RESTORE_NAMESPACE).svc[.cluster.local]" >&2; exit 1 ;; esac ; \
	else \
	  echo "$$host_lc" | grep -Eq '^[a-z][a-z0-9-]*$$' || { echo "ERROR: RESTORE_PGHOST has illegal characters" >&2; exit 1; } ; \
	fi
	@case '$(RESTORE_PGDB)' in app|postgres|template0|template1) echo "ERROR: refusing live database name (proposed: app_cm_restore)" >&2; exit 1 ;; esac
	@echo '$(RESTORE_PGDB)' | grep -Eq '^[a-z_]+_restore$$' || { echo "ERROR: RESTORE_PGDB must be lowercase with a _restore suffix (proposed: app_cm_restore)" >&2; exit 1; }
	@echo '$(RESTORE_PGPORT)' | grep -Eq '^[0-9]+$$' || { echo "ERROR: RESTORE_PGPORT must be numeric" >&2; exit 1; }
	@echo '$(RESTORE_PGUSER)' | grep -Eq '^[a-z0-9_-]+$$' || { echo "ERROR: RESTORE_PGUSER must be a valid role name" >&2; exit 1; }
	@echo '$(RESTORE_READ_SECRET)' | grep -Eq '^[a-z0-9-]+$$' || { echo "ERROR: RESTORE_READ_SECRET must be a valid secret name" >&2; exit 1; }
	@echo '$(RESTORE_PG_SECRET)' | grep -Eq '^[a-z0-9-]+$$' || { echo "ERROR: RESTORE_PG_SECRET must be a valid secret name" >&2; exit 1; }
	@test -n '$(PG_BACKUP_SHA256)' || { echo "ERROR: PG_BACKUP_SHA256 is required: pass the B03 object digest" >&2; exit 1; } ;
	@echo '$(PG_BACKUP_SHA256)' | grep -Eq '^[0-9a-f]{64}$$' || { echo "ERROR: PG_BACKUP_SHA256 must be a 64-char hex digest" >&2; exit 1; } ;
	@set -eu ; \
	echo "==> Isolated restore of $(PG_BACKUP_KEY) into $(RESTORE_NAMESPACE) / $(RESTORE_PGHOST):$(RESTORE_PGDB)" ; \
	KC="$(RESTORE_KUBECONFIG)" ; \
	can_i="$$(KUBECONFIG="$$KC" kubectl -n "$(RESTORE_NAMESPACE)" auth can-i create pods --request-timeout=15s)" || { echo "ERROR: cannot check identity for the restore namespace (failing closed)" >&2; exit 1; } ; \
	test "$$can_i" = "yes" || { echo "ERROR: this identity cannot create pods in the restore namespace" >&2; exit 1; } ; \
	for scope in sentropic sentropic-preprod "$(K8S_NAMESPACE)" "$(K8S_PREPROD_NAMESPACE)"; do \
	  for verb in "create pods" "get secrets"; do \
	    ans="$$(KUBECONFIG="$$KC" kubectl -n "$$scope" auth can-i $$verb --request-timeout=15s)" || { echo "ERROR: cannot verify absence of live-cluster rights (failing closed)" >&2; exit 1; } ; \
	    test "$$ans" = "no" || { echo "ERROR: refusing admin-capable identity: it holds live-cluster rights" >&2; exit 1; } ; \
	  done ; \
	done ; \
	src_b64="$$(KUBECONFIG="$$KC" kubectl -n "$(RESTORE_NAMESPACE)" get secret "$(RESTORE_READ_SECRET)" -o jsonpath='{.data.S3_BUCKET}')" || { echo "ERROR: cannot read backup credential in the restore namespace (failing closed)" >&2; exit 1; } ; \
	src_bucket="$$(printf '%s' "$$src_b64" | base64 -d)" ; \
	test -n "$$src_bucket" || { echo "ERROR: backup credential exposes no S3_BUCKET in the restore namespace" >&2; exit 1; } ; \
	printf '%s' "$$src_bucket" | grep -Eq '^[a-z0-9.-]+$$' || { echo "ERROR: backup credential exposes an invalid S3_BUCKET" >&2; exit 1; } ; \
	pod="pgbackup-restore-$$(date -u +%Y%m%d%H%M%S)" ; \
	echo "==> Running restore pod $$pod in namespace $(RESTORE_NAMESPACE)" ; \
	KUBECONFIG="$$KC" kubectl -n "$(RESTORE_NAMESPACE)" run "$$pod" --rm -i --restart=Never --image=postgres:17-alpine@sha256:b0f9560a2de083e2cc7382e75f808c7381a32852a7ec49117deedb300e552b24 \
	  --labels="app.kubernetes.io/name=sentropic,app.kubernetes.io/component=pgbackup" \
	  --env PGHOST=$(RESTORE_PGHOST) --env PGPORT=$(RESTORE_PGPORT) --env PGUSER=$(RESTORE_PGUSER) --env PGDATABASE=$(RESTORE_PGDB) \
	  --env PG_BACKUP_KEY="$(PG_BACKUP_KEY)" --env PG_BACKUP_SHA256="$(PG_BACKUP_SHA256)" --env SRC_BUCKET="$$src_bucket" --env KEEP_DB="$(RESTORE_KEEP_DB)" --env RESTORE_NAMESPACE="$(RESTORE_NAMESPACE)" \
	  --override-type=strategic --overrides="$$(printf '%s' \
	    '{"spec":{' \
	    '"volumes":[{"name":"work","emptyDir":{}}],' \
	    '"initContainers":[{"name":"download",' \
	      '"image":"peakcom/s5cmd:v2.2.2@sha256:6e551552f7c6ffde461e3cfe6fab82cd3345b574bd256193194081fd9022da4a",' \
	      '"resources":{"requests":{"cpu":"20m","memory":"32Mi"},"limits":{"cpu":"200m","memory":"128Mi"}},' \
	      '"command":["sh","-c","set -e; set -f; /s5cmd --endpoint-url $$S3_ENDPOINT cp s3://$$S3_BUCKET/$$PG_BACKUP_KEY /work/d.sql.gz; test -s /work/d.sql.gz; /s5cmd --endpoint-url $$S3_ENDPOINT ls --etag s3://$$S3_BUCKET/$$PG_BACKUP_KEY > /work/listing; test -s /work/listing; if /s5cmd --endpoint-url $$S3_ENDPOINT ls --all-versions s3://$$S3_BUCKET/$$PG_BACKUP_KEY > /work/versions 2>/dev/null; then :; else echo VERSIONS_NOT_LISTED > /work/versions; fi"],' \
	      '"env":[' \
	        '{"name":"AWS_ACCESS_KEY_ID","valueFrom":{"secretKeyRef":{"name":"$(RESTORE_READ_SECRET)","key":"S3_ACCESS_KEY"}}},' \
	        '{"name":"AWS_SECRET_ACCESS_KEY","valueFrom":{"secretKeyRef":{"name":"$(RESTORE_READ_SECRET)","key":"S3_SECRET_KEY"}}},' \
	        '{"name":"AWS_REGION","valueFrom":{"secretKeyRef":{"name":"$(RESTORE_READ_SECRET)","key":"S3_REGION"}}},' \
	        '{"name":"S3_BUCKET","valueFrom":{"secretKeyRef":{"name":"$(RESTORE_READ_SECRET)","key":"S3_BUCKET"}}},' \
	        '{"name":"S3_ENDPOINT","valueFrom":{"secretKeyRef":{"name":"$(RESTORE_READ_SECRET)","key":"S3_ENDPOINT"}}},' \
	        '{"name":"PG_BACKUP_KEY","value":"$(PG_BACKUP_KEY)"}],' \
	      '"volumeMounts":[{"name":"work","mountPath":"/work"}]}],' \
	    '"containers":[{"name":"'"$$pod"'",' \
	      '"env":[' \
	        '{"name":"PGPASSWORD","valueFrom":{"secretKeyRef":{"name":"$(RESTORE_PG_SECRET)","key":"POSTGRES_PASSWORD"}}}],' \
	      '"volumeMounts":[{"name":"work","mountPath":"/work"}]}]}}')" \
	  --command -- sh -c 'set -e; set -o pipefail; set -f; \
	    test -s /work/d.sql.gz; test -s /work/listing; \
	    stat -c%s /work/d.sql.gz > /work/bytes; sha256sum /work/d.sql.gz | cut -d" " -f1 > /work/sha256; \
	    bytes=$$(cat /work/bytes); sha=$$(cat /work/sha256); test -n "$$sha"; \
	    test "$$PG_BACKUP_SHA256" = "$$sha" || { echo "ERROR: sha256 mismatch" >&2; exit 1; }; sha_checked=true; \
	    gzip -t /work/d.sql.gz; \
	    gunzip -c /work/d.sql.gz > /work/restore.sql; test -s /work/restore.sql; \
	    psql -d postgres -c "DROP DATABASE IF EXISTS $$PGDATABASE;" -c "CREATE DATABASE $$PGDATABASE;"; \
	    psql -v ON_ERROR_STOP=1 --single-transaction -d "$$PGDATABASE" -f /work/restore.sql; \
	    orgs=$$(psql -d "$$PGDATABASE" -tA -c "SELECT count(*) FROM organizations;"); \
	    set -- $$(cat /work/listing); etag="$$3"; test -n "$$etag"; \
	    listing=$$(tr -d "\n" < /work/listing); \
	    versions=$$(tr -d "\042\012" < /work/versions | head -c 512); test -n "$$versions"; \
	    at=$$(date -u +%Y-%m-%dT%H:%M:%SZ); \
	    echo MANIFEST-BEGIN; \
    printf "{\\042manifest\\042:\\042b03-backup-object\\042,\\042key\\042:\\042%s\\042,\\042bucket\\042:\\042%s\\042,\\042bytes\\042:%s,\\042sha256\\042:\\042%s\\042,\\042sha256_checked\\042:true,\\042etag\\042:\\042%s\\042,\\042versions\\042:\\042%s\\042,\\042listing\\042:\\042%s\\042,\\042restore_namespace\\042:\\042%s\\042,\\042pg_host\\042:\\042%s\\042,\\042pg_db\\042:\\042%s\\042,\\042organizations\\042:%s,\\042pod\\042:\\042%s\\042,\\042at\\042:\\042%s\\042}\\n" "$$PG_BACKUP_KEY" "$$SRC_BUCKET" "$$bytes" "$$sha" "$$etag" "$$versions" "$$listing" "$$RESTORE_NAMESPACE" "$$PGHOST" "$$PGDATABASE" "$$orgs" "$$HOSTNAME" "$$at"; \
	    echo MANIFEST-END; \
	    if [ "$$KEEP_DB" != "true" ]; then psql -d postgres -c "DROP DATABASE $$PGDATABASE;"; fi; \
	    echo \"restore verification OK\"'

.PHONY: test-pgbackup-restore-isolation
test-pgbackup-restore-isolation: ## Run pgbackup restore isolation guard tests (fake kubectl, no cluster)
	@bash scripts/test-pgbackup-restore-isolation.sh

# --- Public DNS/TLS smoke (BR37c-EX1, append-only; operator-side) --------------
# Verify the public host reaches the cluster through the shared Traefik LB with a
# browser-trusted certificate. No -k: a self-signed/staging cert makes curl fail,
# which is what we want (the gate is a trusted letsencrypt-prod cert). Also checks
# /api/v1/health, proxied by the UI nginx to api:8787.
K8S_HOST ?= sentropic.sent-tech.ca
.PHONY: k8s-dns-smoke

k8s-dns-smoke: ## Smoke-test the public host: HTTPS 200 + trusted cert on / and /api/v1/health (K8S_HOST=...)
	@set -eu ; host="$(K8S_HOST)" ; \
	echo "==> Resolving $$host" ; getent hosts "$$host" || { echo "ERROR: $$host does not resolve" >&2; exit 1; } ; \
	for path in / /api/v1/health ; do \
	  status="$$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 "https://$$host$$path")" ; \
	  if [ "$$status" != "200" ]; then echo "ERROR: https://$$host$$path returned HTTP $$status (or untrusted cert)" >&2; exit 1; fi ; \
	  echo "OK: https://$$host$$path -> 200 (trusted cert)" ; \
	done ; \
	echo "==> Public DNS/TLS smoke passed for $$host"

# -----------------------------------------------------------------------------
# OAuth2 / OIDC IdP key management (BR-39c, BR39c-EX4)
# Requires a running API container. Always pass API_PORT, UI_PORT, MAILDEV_UI_PORT, ENV.
# -----------------------------------------------------------------------------
.PHONY: oauth-init-keys
oauth-init-keys: ## Bootstrap the first active Ed25519 signing key (idempotent; exits if key already exists)
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec api sh -lc "npm run oauth:init-keys"

.PHONY: oauth-rotate-keys
oauth-rotate-keys: ## Rotate the active Ed25519 signing key; old key stays in JWKS for ≥65 min
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec api sh -lc "npm run oauth:rotate-keys"

.PHONY: oauth-rotate-service-client
oauth-rotate-service-client: ## Rotate a service client secret (single-secret cutover). Usage: make oauth-rotate-service-client CLIENT_ID=<id> ENV=<env>
	@test -n "$(CLIENT_ID)" || { echo "ERROR: CLIENT_ID is required: make oauth-rotate-service-client CLIENT_ID=<id> ENV=<env>"; exit 1; }
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -e CLIENT_ID="$(CLIENT_ID)" api sh -lc "npm run oauth:rotate-service-client"

# ATX-EX4 — additive target for the 2-IdP workload creation path (M3).
# Rationale: the repo is Make-only; protected creation needs a runnable target.
# Additive only — no existing target modified.
# Rollback: delete the target below.
.PHONY: oauth-provision-exchange-client
oauth-provision-exchange-client: ## Create the exchange-only workload client once (idempotent replay). Usage: make oauth-provision-exchange-client ENV=<env>
	$(DOCKER_COMPOSE) -f docker-compose.yml -f docker-compose.dev.yml exec -e OAUTH_WORKLOAD_CLIENT_ID="$(OAUTH_WORKLOAD_CLIENT_ID)" -e OAUTH_WORKLOAD_CLIENT_SECRET="$(OAUTH_WORKLOAD_CLIENT_SECRET)" -e OAUTH_WORKLOAD_SUBJECT_AUD="$(OAUTH_WORKLOAD_SUBJECT_AUD)" -e OAUTH_WORKLOAD_TARGET_AUD="$(OAUTH_WORKLOAD_TARGET_AUD)" api sh -lc "npm run oauth:provision-exchange-client"

# BR-CSV-EX1 — additive targets for @sentropic/cited-source-viewer (Lot 2 first cut, feat/cited-source-viewer-lot2).
# Rationale: the repo is Make-only; the new package needs its quality gates runnable through make.
#   Mirrors the chat-ui docker ephemeral-install pattern (BR-A0b-EX1 precedent). Additive only —
#   no existing target modified. Publish/pack wiring deliberately deferred to the architect API review.
# Rollback: delete the four targets below.
.PHONY: typecheck-cited-source-viewer
typecheck-cited-source-viewer: ## Run @sentropic/cited-source-viewer type checks
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/cited-source-viewer $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node svelte@5.55.7 >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/svelte" node_modules/svelte; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'

.PHONY: test-cited-source-viewer
test-cited-source-viewer: ## Run @sentropic/cited-source-viewer pure tests (node env: quote match, pdf geometry, body registry, purity gates)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/cited-source-viewer $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/cited-source-viewer $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node svelte@5.55.7 >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn "$$tool_dir/node_modules/svelte" node_modules/svelte; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/vitest" run tests --environment node --exclude "tests/**/*.dom.spec.ts"'

.PHONY: test-cited-source-viewer-dom
# Toolchain note (differs from the chat-ui dom recipe on three pins, all forced):
#   - svelte@5.56.4: svelte 5.55.7's ESM compiler build fails to strip TS optional-parameter
#     markers (`foo?`) from lang="ts" components, so the DS dist .svelte files compile into
#     invalid JS under vite/vitest (CJS build unaffected). Fixed upstream by 5.56.x; still
#     within the workspace override range ^5.55.7.
#   - vite@7.3.8 + @sveltejs/vite-plugin-svelte@6.2.4: vitest 4.1.12 peers vite ^6||^7||^8 (a
#     top-level vite@8 gets shadowed by a nested vite@7 copy anyway), so pin ONE vite 7 and
#     the plugin major that peers with it (plugin 7.x peers vite ^8 only).
test-cited-source-viewer-dom: ## Run @sentropic/cited-source-viewer frame tests (jsdom, Svelte 5 + real DS components)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/cited-source-viewer $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e NODE_OPTIONS=--no-experimental-webstorage -v "$(CURDIR):/workspace" -w /workspace/packages/cited-source-viewer $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node svelte@5.56.4 vite@7.3.8 @sveltejs/vite-plugin-svelte@6.2.4 jsdom@29.1.1 "@sentropic/design-system-svelte@^0.34.33" >/dev/null; mkdir -p node_modules/@sveltejs node_modules/@sentropic node_modules/@lucide; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn "$$tool_dir/node_modules/svelte" node_modules/svelte; ln -sfn "$$tool_dir/node_modules/vite" node_modules/vite; ln -sfn "$$tool_dir/node_modules/jsdom" node_modules/jsdom; ln -sfn "$$tool_dir/node_modules/@sveltejs/vite-plugin-svelte" node_modules/@sveltejs/vite-plugin-svelte; ln -sfn "$$tool_dir/node_modules/@sentropic/design-system-svelte" node_modules/@sentropic/design-system-svelte; ln -sfn "$$tool_dir/node_modules/@sentropic/design-system-themes" node_modules/@sentropic/design-system-themes; ln -sfn "$$tool_dir/node_modules/@lucide/svelte" node_modules/@lucide/svelte; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/vitest" run --config vitest.dom.config.ts'

# BR-CSVP-EX1: build-cited-source-viewer produces the PUBLISHABLE dist via svelte-package
# (transpiled .ts -> .js + .d.ts, copied plain-JS .svelte, copied hand-written .svelte.d.ts).
# The package svelte.config.js imports @sveltejs/vite-plugin-svelte (test-time preprocess),
# not installed here — the target swaps in a no-preprocess config during the build (our
# .svelte sources are plain-JS script, nothing to strip — no chat-ui lang="ts" sed needed),
# then restores it. Mirrors build-chat-ui (BR-PKG-EX1 precedent).
.PHONY: build-cited-source-viewer
build-cited-source-viewer: ## Build @sentropic/cited-source-viewer publishable dist via svelte-package (BR-CSVP-EX1)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/cited-source-viewer $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/cited-source-viewer $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund "@sveltejs/package@2.3.9" svelte@5.55.7 typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules/@sveltejs; ln -sfn "$$tool_dir/node_modules/svelte" node_modules/svelte; ln -sfn "$$tool_dir/node_modules/@sveltejs/package" node_modules/@sveltejs/package; trap "cp /tmp/svelte.config.orig.js svelte.config.js; rm -rf node_modules" EXIT; cp svelte.config.js /tmp/svelte.config.orig.js; printf "export default {};\n" > svelte.config.js; "$$tool_dir/node_modules/.bin/svelte-package" -i src -o dist'

# BR-CSVP-EX1: pack validates the dist-form tarball without publishing (transient
# package.json rewrite via scripts/make-publish-pkgjson.mjs; repo stays src-form).
.PHONY: pack-cited-source-viewer
pack-cited-source-viewer: build-cited-source-viewer ## Validate @sentropic/cited-source-viewer npm package contents without publishing (dist-form tarball via transient package.json rewrite — BR-CSVP-EX1)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/cited-source-viewer $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; echo "--- dist sanity check ---"; test -f dist/index.js || { echo "FAIL: dist/index.js missing"; exit 1; }; test -f dist/index.d.ts || { echo "FAIL: dist/index.d.ts missing"; exit 1; }; test -f dist/CitedSourceViewer.svelte || { echo "FAIL: dist/CitedSourceViewer.svelte missing"; exit 1; }; test -f dist/CitedSourceViewer.svelte.d.ts || { echo "FAIL: dist/CitedSourceViewer.svelte.d.ts missing"; exit 1; }; test -f dist/bodies/PdfBody.svelte || { echo "FAIL: dist/bodies/PdfBody.svelte missing"; exit 1; }; if grep -rl "lang=\"ts\"" dist --include "*.svelte" 2>/dev/null | grep -q .; then echo "FAIL: dist .svelte files contain lang=ts"; exit 1; fi; echo "PASS: dist complete (js + d.ts + plain-JS svelte)"'
	$(call manifest_guard_pack,cited-source-viewer,$(MANIFEST_DIST_FORM))

# BR-CSVP-EX1: publish-cited-source-viewer transiently rewrites package.json to dist-form,
# runs the guarded tarball publication (OIDC trusted publishing, BRCI-EX1), then restores the src-form package.json.
# The committed repo package.json always stays src-form (exports -> ./src/...).
.PHONY: publish-cited-source-viewer
publish-cited-source-viewer: build-cited-source-viewer ## Publish @sentropic/cited-source-viewer from CI OIDC trusted publishing (dist-form tarball via transient package.json rewrite — BR-CSVP-EX1)
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-e GITHUB_ACTIONS \
		-e GITHUB_REPOSITORY \
		-e GITHUB_REF \
		-e GITHUB_SHA \
		-e GITHUB_EVENT_NAME \
		-e GITHUB_RUN_ID \
		-e GITHUB_RUN_ATTEMPT \
		-e GITHUB_SERVER_URL \
		-e GITHUB_REPOSITORY_ID \
		-e GITHUB_REPOSITORY_OWNER_ID \
		-e GITHUB_WORKFLOW \
		-e GITHUB_WORKFLOW_REF \
		-e GITHUB_WORKFLOW_SHA \
		-e ACTIONS_ID_TOKEN_REQUEST_URL \
		-e ACTIONS_ID_TOKEN_REQUEST_TOKEN \
		-v "$(CURDIR):/workspace" \
		-w /workspace/packages/cited-source-viewer \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; cp package.json /tmp/pkg-src-backup.json; trap "cp /tmp/pkg-src-backup.json package.json" EXIT; node scripts/make-publish-pkgjson.mjs --write; export MANIFEST_ORIGINAL_SOURCE=/tmp/pkg-src-backup.json; $(call manifest_guard_publish,cited-source-viewer,--access public)'

.PHONY: publish-cited-source-viewer-token
publish-cited-source-viewer-token: build-cited-source-viewer ## Publish @sentropic/cited-source-viewer using a token read from NPM_TOKEN_FILE (first-publish bootstrap only; prefer OIDC publish-cited-source-viewer in CI)
	@test -s "$(NPM_TOKEN_FILE)" || { echo "ERROR: $(NPM_TOKEN_FILE) is missing or empty"; exit 1; }
	@docker run --rm \
		-u "$$(id -u):$$(id -g)" \
		-e HOME=/tmp \
		-e npm_config_cache=/tmp/npm-cache \
		-v "$(CURDIR):/workspace" \
		-v "$(NPM_TOKEN_FILE):/run/npm-token:ro" \
		-w /workspace/packages/cited-source-viewer \
		$(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; token="$$(cat /run/npm-token)"; printf "//registry.npmjs.org/:_authToken=%s\n" "$$token" > /tmp/.npmrc; export NPM_CONFIG_USERCONFIG=/tmp/.npmrc; npm whoami --registry=https://registry.npmjs.org; cp package.json /tmp/pkg-src-backup.json; trap "cp /tmp/pkg-src-backup.json package.json" EXIT; node scripts/make-publish-pkgjson.mjs --write; export MANIFEST_ORIGINAL_SOURCE=/tmp/pkg-src-backup.json; $(call manifest_guard_publish,cited-source-viewer,--access public --provenance=false)'
# ---- BR-72 Wave-1 connector recoding proofs (read-only, private, not published) ----
.PHONY: typecheck-mcp-connector-github
typecheck-mcp-connector-github: ## Run @sentropic/mcp-connector-github type checks (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-github $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-github $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-github $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-mcp-connector-github
test-mcp-connector-github: ## Run @sentropic/mcp-connector-github tests (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-github $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-github $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/mcp-connector-github/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.0 typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-github $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: typecheck-mcp-connector-google
typecheck-mcp-connector-google: ## Run @sentropic/mcp-connector-google type checks (BR-72 Google read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-google $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-google $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-google $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-mcp-connector-google
test-mcp-connector-google: ## Run @sentropic/mcp-connector-google tests (BR-72 Google read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-google $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-google $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/mcp-connector-google/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.0 typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-google $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: smoke-mcp-connector-github-live
smoke-mcp-connector-github-live: ## Run the REAL live-network GitHub smoke (BR-72 DEPTH Lot 1, BR72-EX1) — hits https://api.github.com, not hermetic
	@docker run --rm -e GITHUB_TOKEN -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-github $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund tsx@4.19.2 >/dev/null; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsx" scripts/smoke-github-live.mjs'

.PHONY: smoke-mcp-connector-google-live
smoke-mcp-connector-google-live: ## Run the opt-in REAL Google API smoke (BR-72, BR72-EX1) — skips without GOOGLE_OAUTH_ACCESS_TOKEN
	@docker run --rm -e GOOGLE_OAUTH_ACCESS_TOKEN -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-google $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund tsx@4.19.2 >/dev/null; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsx" scripts/smoke-google-live.mjs'


.PHONY: typecheck-mcp-connector-gmail
typecheck-mcp-connector-gmail: ## Run @sentropic/mcp-connector-gmail type checks (BR-72 Wave-1 read-only proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-gmail $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-gmail $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-gmail $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-mcp-connector-gmail
test-mcp-connector-gmail: ## Run @sentropic/mcp-connector-gmail tests (BR-72 Wave-1 read-only proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-gmail $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-gmail $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/mcp-connector-gmail/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.0 typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-gmail $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'


.PHONY: typecheck-mcp-connector-googledrive
typecheck-mcp-connector-googledrive: ## Run @sentropic/mcp-connector-googledrive type checks
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googledrive $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googledrive $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googledrive $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-mcp-connector-googledrive
test-mcp-connector-googledrive: ## Run @sentropic/mcp-connector-googledrive tests
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googledrive $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googledrive $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/mcp-connector-googledrive/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.0 typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googledrive $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'


.PHONY: typecheck-mcp-connector-slack
typecheck-mcp-connector-slack: ## Run @sentropic/mcp-connector-slack type checks (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-slack $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-slack $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-slack $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-mcp-connector-slack
test-mcp-connector-slack: ## Run @sentropic/mcp-connector-slack tests (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-slack $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-slack $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/mcp-connector-slack/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.0 typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-slack $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'


.PHONY: typecheck-mcp-connector-notion
typecheck-mcp-connector-notion: ## Run @sentropic/mcp-connector-notion type checks (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-notion $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-notion $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-notion $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-mcp-connector-notion
test-mcp-connector-notion: ## Run @sentropic/mcp-connector-notion tests (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-notion $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-notion $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/mcp-connector-notion/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.0 typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-notion $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: typecheck-mcp-connector-airtable
typecheck-mcp-connector-airtable: ## Run @sentropic/mcp-connector-airtable type checks (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-airtable $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-airtable $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-airtable $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-mcp-connector-airtable
test-mcp-connector-airtable: ## Run @sentropic/mcp-connector-airtable tests (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-airtable $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-airtable $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/mcp-connector-airtable/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.0 typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-airtable $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'


.PHONY: typecheck-mcp-connector-dropbox
typecheck-mcp-connector-dropbox: ## Run @sentropic/mcp-connector-dropbox type checks (BR-72 Wave-1 read-only proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-dropbox $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-dropbox $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-dropbox $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-mcp-connector-dropbox
test-mcp-connector-dropbox: ## Run @sentropic/mcp-connector-dropbox tests (BR-72 Wave-1 read-only proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-dropbox $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-dropbox $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/mcp-connector-dropbox/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.0 typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-dropbox $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'


.PHONY: typecheck-mcp-connector-linear
typecheck-mcp-connector-linear: ## Run @sentropic/mcp-connector-linear type checks (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-linear $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-linear $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-linear $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-mcp-connector-linear
test-mcp-connector-linear: ## Run @sentropic/mcp-connector-linear tests (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-linear $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-linear $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/mcp-connector-linear/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.0 typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-linear $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'


.PHONY: typecheck-mcp-connector-hubspot
typecheck-mcp-connector-hubspot: ## Run @sentropic/mcp-connector-hubspot type checks (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-hubspot $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-hubspot $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-hubspot $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-mcp-connector-hubspot
test-mcp-connector-hubspot: ## Run @sentropic/mcp-connector-hubspot tests (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-hubspot $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-hubspot $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/mcp-connector-hubspot/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.0 typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-hubspot $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'


.PHONY: typecheck-mcp-connector-stripe
typecheck-mcp-connector-stripe: ## Run @sentropic/mcp-connector-stripe type checks (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-stripe $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-stripe $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-stripe $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-mcp-connector-stripe
test-mcp-connector-stripe: ## Run @sentropic/mcp-connector-stripe tests (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-stripe $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-stripe $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/mcp-connector-stripe/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.0 typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-stripe $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'


.PHONY: typecheck-mcp-connector-googlesheets
typecheck-mcp-connector-googlesheets: ## Run @sentropic/mcp-connector-googlesheets type checks (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googlesheets $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googlesheets $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googlesheets $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-mcp-connector-googlesheets
test-mcp-connector-googlesheets: ## Run @sentropic/mcp-connector-googlesheets tests (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googlesheets $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googlesheets $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/mcp-connector-googlesheets/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.0 typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googlesheets $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'


.PHONY: typecheck-mcp-connector-googledocs
typecheck-mcp-connector-googledocs: ## Run @sentropic/mcp-connector-googledocs type checks (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googledocs $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googledocs $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googledocs $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-mcp-connector-googledocs
test-mcp-connector-googledocs: ## Run @sentropic/mcp-connector-googledocs tests (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googledocs $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googledocs $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/mcp-connector-googledocs/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.0 typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googledocs $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'


.PHONY: typecheck-mcp-connector-googlecalendar
typecheck-mcp-connector-googlecalendar: ## Run @sentropic/mcp-connector-googlecalendar type checks (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googlecalendar $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googlecalendar $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules/@types; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googlecalendar $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-mcp-connector-googlecalendar
test-mcp-connector-googlecalendar: ## Run @sentropic/mcp-connector-googlecalendar tests (BR-72 read-only benchmark proof)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googlecalendar $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googlecalendar $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/mcp-connector-googlecalendar/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.0 typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-connector-googlecalendar $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

# ---- BR-72 DEPTH Lot 2 — connector-AGNOSTIC broker proof (private, not published, BR72-EX1) ----
.PHONY: typecheck-connector-host
typecheck-connector-host: install-internal-packages ## Run @sentropic/connector-host type checks
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-platform $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node@22.10.10 >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/@types" node_modules/@types; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/connector-host $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/connector-host $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node@22.10.10 >/dev/null; mkdir -p node_modules/@sentropic; ln -sfn ../../../mcp-platform node_modules/@sentropic/mcp-platform; ln -sfn "$$tool_dir/node_modules/@types" node_modules/@types; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/connector-host $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-connector-host
test-connector-host: install-internal-packages ## Run hermetic @sentropic/connector-host tests (requires ENV=test-*)
	@if [ -z "$(ENV)" ] || [ "$(ENV)" = "$${ENV#test-}" ]; then echo "❌ Error: ENV=test-* is required"; exit 1; fi
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-platform $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node@22.10.10 >/dev/null; mkdir -p node_modules; ln -sfn "$$tool_dir/node_modules/@types" node_modules/@types; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/connector-host $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/connector-host $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/connector-host/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.12 typescript@5.4.5 @types/node@22.10.10 >/dev/null; echo "vitest $$("$$tool_dir/node_modules/.bin/vitest" --version)"; mkdir -p node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn ../../../mcp-platform node_modules/@sentropic/mcp-platform; ln -sfn "$$tool_dir/node_modules/@types" node_modules/@types; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/connector-host $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: typecheck-mcp-broker
typecheck-mcp-broker: build-mcp-platform ## Run @sentropic/mcp-broker type checks (L5 Lot 1: plan-bound broker, public platform contracts)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-broker $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-broker $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules/@types node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; ln -sfn /workspace/packages/mcp-platform node_modules/@sentropic/mcp-platform; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" --noEmit -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-broker $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: test-mcp-broker
test-mcp-broker: build-mcp-platform ## Run @sentropic/mcp-broker tests (L5 Lot 1: plan-bound broker, public platform contracts)
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-broker $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-broker $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; scope="$(SCOPE)"; scope="$${scope#packages/mcp-broker/}"; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.0 typescript@5.4.5 @types/node >/dev/null; mkdir -p node_modules node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/vitest" node_modules/vitest; ln -sfn /workspace/packages/mcp-platform node_modules/@sentropic/mcp-platform; trap "rm -rf node_modules" EXIT; if [ -n "$$scope" ]; then "$$tool_dir/node_modules/.bin/vitest" run "$$scope" --environment node; else "$$tool_dir/node_modules/.bin/vitest" run tests --environment node; fi'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-broker $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

.PHONY: build-mcp-broker
build-mcp-broker: build-mcp-platform ## Build @sentropic/mcp-broker dist package (L5 Lot 1: public platform contracts)
	@case " $(origin LLM_MESH_NODE_IMAGE) " in " command line "|" environment override ") test "$(LLM_MESH_NODE_IMAGE)" = "$(MEMORY_L5_NODE_IMAGE)" || { echo "ERROR: LLM_MESH_NODE_IMAGE from the command line (or make -e) must equal the frozen MEMORY_L5_NODE_IMAGE" >&2; exit 1; };; esac
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-broker $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf dist node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-broker $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache cp ../../tools/memory-mcp-l5/artifacts/toolchain/toolchain.package.json "$$tool_dir/package.json"; cp ../../tools/memory-mcp-l5/artifacts/toolchain/toolchain.package-lock.json "$$tool_dir/package-lock.json"; npm_config_cache=/tmp/npm-cache npm ci --prefix "$$tool_dir" --no-audit --no-fund >/dev/null; mkdir -p node_modules/@types node_modules/@sentropic; ln -sfn "$$tool_dir/node_modules/@types/node" node_modules/@types/node; ln -sfn /workspace/packages/mcp-platform node_modules/@sentropic/mcp-platform; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsc" -p tsconfig.json'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-broker $(LLM_MESH_NODE_IMAGE) sh -lc 'rm -rf node_modules'

MEMORY_L5_NODE_IMAGE := node:24-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6
MEMORY_L5_TOOLCHAIN := typescript@5.4.5 @types/node@22.20.1 @microsoft/api-extractor@7.58.9
memory-l5-lint memory-l5-tooling memory-l5-test memory-l5-packed memory-l5-pack memory-l5-receipt memory-l5-verify memory-l5-gate: export LLM_MESH_NODE_IMAGE = $(MEMORY_L5_NODE_IMAGE)

.PHONY: memory-l5-runtime
memory-l5-runtime: ## Verify the frozen Node image, version floor and unflagged execution
	@docker run --rm -u "$$(id -u):$$(id -g)" -e MEMORY_L5_IMAGE="$(MEMORY_L5_NODE_IMAGE)" -v "$(CURDIR):/workspace:ro" -w /workspace $(MEMORY_L5_NODE_IMAGE) node tools/memory-mcp-l5/runtime.mjs

.PHONY: memory-l5-lint
memory-l5-lint: memory-l5-runtime build-mcp-platform build-mcp-broker ## L5 static source/packed import-graph lint (L5-EX1)
	@test -n "$(ENV)" || { echo "ERROR: memory-l5-lint requires ENV=<env> last" >&2; exit 1; }
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace $(MEMORY_L5_NODE_IMAGE) node tools/memory-mcp-l5/import-graph.mjs --mode source --root /workspace

.PHONY: memory-l5-tooling
memory-l5-tooling: memory-l5-runtime ## L5 tooling contract tests via Vitest JSON-capable runner (L5-EX1)
	@test -n "$(ENV)" || { echo "ERROR: memory-l5-tooling requires ENV=<env> last" >&2; exit 1; }
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace $(MEMORY_L5_NODE_IMAGE) sh -lc 'rm -rf tools/memory-mcp-l5/node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace $(MEMORY_L5_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.0 >/dev/null; mkdir -p tools/memory-mcp-l5/node_modules; ln -sfn "$$tool_dir/node_modules/vitest" tools/memory-mcp-l5/node_modules/vitest; trap "rm -rf tools/memory-mcp-l5/node_modules" EXIT; "$$tool_dir/node_modules/.bin/vitest" run tools/memory-mcp-l5/tests --environment node'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace $(MEMORY_L5_NODE_IMAGE) sh -lc 'rm -rf tools/memory-mcp-l5/node_modules'

.PHONY: memory-l5-test
memory-l5-test: memory-l5-runtime ## L5 lot-scoped package tests, LOT=<n> enumerates the exact lot file set (L5-EX1)
	@test -n "$(ENV)" || { echo "ERROR: memory-l5-test requires ENV=<env> last" >&2; exit 1; }
	@test "$(LOT)" = "1" || { echo "ERROR: memory-l5-test LOT=$(LOT) is owned by a later lot (only LOT=1 exists)" >&2; exit 1; }
	@$(MAKE) test-mcp-platform SCOPE=tests/memory API_PORT=$(API_PORT) UI_PORT=$(UI_PORT) MAILDEV_UI_PORT=$(MAILDEV_UI_PORT) ENV=$(ENV)
	@$(MAKE) test-mcp-platform SCOPE=tests/request-identity.test.ts API_PORT=$(API_PORT) UI_PORT=$(UI_PORT) MAILDEV_UI_PORT=$(MAILDEV_UI_PORT) ENV=$(ENV)
	@$(MAKE) test-mcp-platform SCOPE=tests/wire-parity.test.ts API_PORT=$(API_PORT) UI_PORT=$(UI_PORT) MAILDEV_UI_PORT=$(MAILDEV_UI_PORT) ENV=$(ENV)
	@$(MAKE) test-mcp-platform SCOPE=tests/registry-dispatch.test.ts API_PORT=$(API_PORT) UI_PORT=$(UI_PORT) MAILDEV_UI_PORT=$(MAILDEV_UI_PORT) ENV=$(ENV)
	@$(MAKE) test-mcp-broker SCOPE=tests API_PORT=$(API_PORT) UI_PORT=$(UI_PORT) MAILDEV_UI_PORT=$(MAILDEV_UI_PORT) ENV=$(ENV)

.PHONY: memory-l5-packed
memory-l5-packed: memory-l5-runtime ## L5 installed-consumer packed SDK suite, SCOPE=packed/<file> against ARTIFACT_MANIFEST (Lot 4)
	@test -n "$(ENV)" || { echo "ERROR: memory-l5-packed requires ENV=<env> last" >&2; exit 1; }
	@test -n "$(ARTIFACT_MANIFEST)" || { echo "ERROR: memory-l5-packed requires ARTIFACT_MANIFEST=<path>" >&2; exit 1; }
	@test -d tools/memory-mcp-l5/packed || { echo "ERROR: tools/memory-mcp-l5/packed is absent (arrives in Lot 4)" >&2; exit 1; }
	@test -n "$(SCOPE)" || { echo "ERROR: memory-l5-packed requires SCOPE=packed/<file>" >&2; exit 1; }
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace $(MEMORY_L5_NODE_IMAGE) sh -lc 'rm -rf tools/memory-mcp-l5/node_modules'
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace $(MEMORY_L5_NODE_IMAGE) sh -lc 'set -eu; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund vitest@4.1.0 >/dev/null; mkdir -p tools/memory-mcp-l5/node_modules; ln -sfn "$$tool_dir/node_modules/vitest" tools/memory-mcp-l5/node_modules/vitest; trap "rm -rf tools/memory-mcp-l5/node_modules" EXIT; ARTIFACT_MANIFEST="$(ARTIFACT_MANIFEST)" "$$tool_dir/node_modules/.bin/vitest" run "$(SCOPE)" --environment node --root tools/memory-mcp-l5'
	@docker run --rm -u "$$(id -u):$$(id -g)" -v "$(CURDIR):/workspace" -w /workspace $(MEMORY_L5_NODE_IMAGE) sh -lc 'rm -rf tools/memory-mcp-l5/node_modules'

.PHONY: memory-l5-toolchain-snapshot
memory-l5-toolchain-snapshot: memory-l5-runtime ## Regenerate the P1 union toolchain snapshot from the pinned specs (explicit; review the diff)
	@test -n "$(ENV)" || { echo "ERROR: memory-l5-toolchain-snapshot requires ENV=<env> last" >&2; exit 1; }
	@test -z "$${CI:-}" || { echo 'Lock authoring is forbidden in CI'; exit 1; }
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e CI -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR):/workspace" -w /workspace $(MEMORY_L5_NODE_IMAGE) node tools/memory-mcp-l5/pack.mjs --snapshot-toolchain --write-locks --root /workspace

.PHONY: memory-l5-pack
memory-l5-pack: memory-l5-runtime build-mcp-platform build-mcp-broker api-extract-mcp-platform ## L5 packer: writes then validates ARTIFACT_MANIFEST from exact built contracts (L5-EX1)
	@test -n "$(ENV)" || { echo "ERROR: memory-l5-pack requires ENV=<env> last" >&2; exit 1; }
	@test "$(STAGE)" = "pre-candidate" || { echo "ERROR: memory-l5-pack STAGE=$(STAGE) is owned by a later lot (only pre-candidate exists)" >&2; exit 1; }
	@test -n "$(ARTIFACT_MANIFEST)" || { echo "ERROR: memory-l5-pack requires ARTIFACT_MANIFEST=<path>" >&2; exit 1; }
	@case " $(origin LLM_MESH_NODE_IMAGE) " in " command line "|" environment override ") test "$(LLM_MESH_NODE_IMAGE)" = "$(MEMORY_L5_NODE_IMAGE)" || { echo "ERROR: LLM_MESH_NODE_IMAGE from the command line (or make -e) must equal the frozen MEMORY_L5_NODE_IMAGE" >&2; exit 1; };; esac
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace $(MEMORY_L5_NODE_IMAGE) node tools/memory-mcp-l5/pack.mjs --stage "$(STAGE)" --manifest "$(ARTIFACT_MANIFEST)" --l5-head "$$(git rev-parse HEAD)" --base "$$(git rev-parse origin/main)" --head-lock-sha "$$(git show HEAD:package-lock.json | sha256sum | cut -d' ' -f1)" --root /workspace

.PHONY: memory-l5-receipt
memory-l5-receipt: memory-l5-runtime ## L5 receipt verifier: MODE=preflight reports obligations, MODE=checkpoint gates strictly (L5-EX1)
	@test -n "$(ENV)" || { echo "ERROR: memory-l5-receipt requires ENV=<env> last" >&2; exit 1; }
	@test -n "$(ARTIFACT_MANIFEST)" || { echo "ERROR: memory-l5-receipt requires ARTIFACT_MANIFEST=<path>" >&2; exit 1; }
	@test -n "$(CHECKPOINT)" || { echo "ERROR: memory-l5-receipt requires CHECKPOINT=<path> (arrives in Lot 5+)" >&2; exit 1; }
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace $(MEMORY_L5_NODE_IMAGE) node tools/memory-mcp-l5/receipt.mjs --mode "$(MODE)" --checkpoint "$(CHECKPOINT)" --manifest "$(ARTIFACT_MANIFEST)" --base-dir /workspace

.PHONY: memory-l5-verify
memory-l5-verify: memory-l5-runtime ## Verify retained P1 manifest, exact inventory and packed runtime/declaration graph
	@test -n "$(ARTIFACT_MANIFEST)" || { echo "ERROR: ARTIFACT_MANIFEST is required" >&2; exit 1; }
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace:ro" -w /workspace $(MEMORY_L5_NODE_IMAGE) node tools/memory-mcp-l5/import-graph.mjs --mode packed --root /workspace --manifest "$(ARTIFACT_MANIFEST)"

.PHONY: memory-l5-gate
memory-l5-gate: memory-l5-runtime ## L5 lot gate aggregate: lint, tooling, LOT tests (L5-EX1; later lots extend it)
	@test -n "$(ENV)" || { echo "ERROR: memory-l5-gate requires ENV=<env> last" >&2; exit 1; }
	@test -n "$(LOT)" || { echo "ERROR: memory-l5-gate requires LOT=<n>" >&2; exit 1; }
	@$(MAKE) memory-l5-verify ARTIFACT_MANIFEST=$(ARTIFACT_MANIFEST) API_PORT=$(API_PORT) UI_PORT=$(UI_PORT) MAILDEV_UI_PORT=$(MAILDEV_UI_PORT) ENV=$(ENV)
	@$(MAKE) typecheck-mcp-platform API_PORT=$(API_PORT) UI_PORT=$(UI_PORT) MAILDEV_UI_PORT=$(MAILDEV_UI_PORT) ENV=$(ENV)
	@$(MAKE) typecheck-mcp-broker API_PORT=$(API_PORT) UI_PORT=$(UI_PORT) MAILDEV_UI_PORT=$(MAILDEV_UI_PORT) ENV=$(ENV)
	@$(MAKE) memory-l5-lint API_PORT=$(API_PORT) UI_PORT=$(UI_PORT) MAILDEV_UI_PORT=$(MAILDEV_UI_PORT) ENV=$(ENV)
	@$(MAKE) memory-l5-tooling API_PORT=$(API_PORT) UI_PORT=$(UI_PORT) MAILDEV_UI_PORT=$(MAILDEV_UI_PORT) ENV=$(ENV)
	@$(MAKE) memory-l5-test LOT=$(LOT) API_PORT=$(API_PORT) UI_PORT=$(UI_PORT) MAILDEV_UI_PORT=$(MAILDEV_UI_PORT) ENV=$(ENV)

.PHONY: smoke-mcp-broker-github
smoke-mcp-broker-github: ## Run the REAL live-network github-through-the-generic-broker smoke (BR-72 DEPTH Lot 2, BR72-EX1) — hits https://api.github.com, not hermetic
	@docker run --rm -e GITHUB_TOKEN -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace/packages/mcp-broker $(LLM_MESH_NODE_IMAGE) sh -lc 'set -eu; rm -rf node_modules; tool_dir="$$(mktemp -d)"; npm_config_cache=/tmp/npm-cache node /workspace/scripts/ci/locked-tools.mjs --prefix "$$tool_dir" --no-save --no-audit --no-fund tsx@4.19.2 >/dev/null; trap "rm -rf node_modules" EXIT; "$$tool_dir/node_modules/.bin/tsx" scripts/smoke-broker-github.mjs'

-include packages/live-speech/verify.mk
include .security/ci-lockfile-installs.mk

.PHONY: check-image-registry
check-image-registry: ## Reject the retired registry anywhere in tracked files
	@node scripts/ci/check-image-registry.mjs

.PHONY: check-preprod-images preprod-repin test-ghcr-images
check-preprod-images: ## Check the actual rendered preprod pins by anonymous digest
	@node scripts/ci/check-preprod-images.mjs

# BRREPIN-EX1: deploy-preprod pins this commit's images (same-run publications first) unless a hold is committed.
PREPROD_PUBLICATIONS_DIR ?= tmp/preprod-publications
PREPROD_PUBLISHED_KINDS ?=
preprod-repin: ## Repin overlays/preprod to the deployed commit's API/UI digests; keeps a committed preprod-image-hold
	@PREPROD_PUBLISHED_KINDS="$(PREPROD_PUBLISHED_KINDS)" node scripts/ci/preprod-repin.mjs deploy/k8s/overlays/preprod/kustomization.yaml "$(PREPROD_PUBLICATIONS_DIR)"

test-ghcr-images: ci-test-env test-ghcr-login test-ui-image-version ## Reject registry collisions and private or altered manifests
	@docker run --rm -v "$(CURDIR):/workspace:ro" -w /workspace $(LLM_MESH_NODE_IMAGE) node --test scripts/ci/ghcr-images.test.mjs scripts/ci/publish-image.test.mjs scripts/ci/resolve-api-image.test.mjs scripts/ci/resolve-ui-image.test.mjs scripts/ci/resolve-e2e-image.test.mjs scripts/ci/preprod-repin.test.mjs

.PHONY: test-ghcr-login
test-ghcr-login: ci-test-env ## Exercise the real Make login recipe with fixture credentials
	@bash scripts/ci/ghcr-login.test.sh

.PHONY: test-ui-image-version
test-ui-image-version: ci-test-env ## Prove shipped inputs and production profiles select a new canonical UI tag
	@bash scripts/ci/ui-image-version.test.sh

# BR92-EX1: freeze the image content hashes once per make invocation, after every input above
# is defined (see the unexport next to their definitions). Command-line and environment
# values still win; recipes and sub-makes receive the same exported value as before.
export API_VERSION := $(API_VERSION)
export UI_VERSION := $(UI_VERSION)
export E2E_VERSION := $(E2E_VERSION)
