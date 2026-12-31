# Package-local Makefile. The build, typecheck, lint and test-pages targets live
# in the repository root Makefile; the database gate lives here.
PAGES_NODE_IMAGE ?= node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00

# Database gate, run from the repository root, ENV last:
#   make -f packages/pages/Makefile test-pages-db [SCOPE="tests/x.test.ts"] [PAGES_NODE_IMAGE=...] ENV=test-...
# It runs the same suite as the root test-pages, with one throwaway PostgreSQL.
# Without SCOPE every tests/*.test.ts file runs, so a new database suite joins
# the gate without a list to maintain. A skip is a failure, except for the two
# tests that start their own containers: the test container has no Docker.
ENV ?=
SCOPE ?=
PAGES_DB_EXPECTED_SKIPS ?= $(if $(strip $(SCOPE)),,2)
PAGES_PACKAGE_DIR := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
PAGES_ROOT_MAKEFILE := $(abspath $(PAGES_PACKAGE_DIR)/../../Makefile)
# The database image is the deployed one: its manifest is the only pin.
PAGES_PG_IMAGE = $(shell sed -nE 's/^ *image: (postgres:17-alpine@sha256:[0-9a-f]{64})$$/\1/p' "$(PAGES_PACKAGE_DIR)/deploy/k8s/db/preprod/statefulset.yaml")
PAGES_DB_PROJECT = sentropic-$(ENV)-pages
# The last log of each ENV stays here, in the ignored root tmp/.
PAGES_DB_STATE := $(abspath $(PAGES_PACKAGE_DIR)/../../tmp/pages-db)
PAGES_PUBLIC_ACCESS_SCREENSHOTS ?=
PAGES_DB_SCREENSHOTS = $(if $(filter 1,$(PAGES_PUBLIC_ACCESS_SCREENSHOTS)),$(PAGES_DB_STATE)/$(ENV)-public-access-screenshots)
PAGES_FOLLOW_SCREENSHOTS ?=
PAGES_DB_FOLLOW_SCREENSHOTS = $(if $(filter 1,$(PAGES_FOLLOW_SCREENSHOTS)),$(PAGES_DB_STATE)/$(ENV)-comment-follow-screenshots)
PAGES_HEADER_LANGUAGE_SCREENSHOTS ?=
PAGES_DB_HEADER_LANGUAGE_SCREENSHOTS = $(if $(filter 1,$(PAGES_HEADER_LANGUAGE_SCREENSHOTS)),$(PAGES_DB_STATE)/$(ENV)-header-language-screenshots)
PAGES_DB_DOCKER_TESTS := pinned postgres boots, answers and is cleaned up|ledger applies, reruns as no-op, aborts drift and rolls back failure
# Local opt-in with the meaning it has in the root Makefile; refused in CI.
PAGES_TEST_APPARMOR ?=
# Same layout as the root test-pages: tests read ../../../Makefile.
PAGES_DB_SUITE = set -eu; mkdir -p /tmp/ws/packages; cp /repo/Makefile /tmp/ws/Makefile; cp -a /work /tmp/ws/packages/pages; \
	cp -a /site-header /tmp/ws/packages/site-header; cd /tmp/ws/packages/pages; rm -rf dist; npm ci --no-audit --no-fund; \
	npm run build; exec node scripts/run-pages-tests.mjs --concurrency 1 --scope "$$SCOPE"

.PHONY: test-pages-frame check-pages-db-env test-pages-db
check-pages-db-env:
	@case "$(ENV)" in *[!a-z0-9-]*) false;; test-?*|e2e-?*) ;; *) false;; esac || { echo 'A dedicated test ENV is required (ENV=test-...)' >&2; exit 1; }
	@case "$(PAGES_TEST_APPARMOR)" in '') ;; unconfined) test -z "$${CI:-}";; *) false;; esac || { echo "PAGES_TEST_APPARMOR must be empty, or 'unconfined' outside CI" >&2; exit 1; }
	@test -n "$(PAGES_PG_IMAGE)" || { echo 'No pinned PostgreSQL 17 image in the preprod manifest' >&2; exit 1; }

# The suite shares the network namespace of PostgreSQL and reaches it on
# 127.0.0.1. With a named network, Docker DNS stalled for 5 s (EAI_AGAIN) on a
# loaded host, longer than the 2 s connection limit of the Pages pools.
# The data is thrown away, so it stays in memory: on a busy disk, one INSERT took
# longer than the 1.5 s statement limit of the comments storage (503 in the test).
# When the Docker host dies, its client can wait for ever: `watch` then ends the
# run, and the message says that the outcome is not a test result.
# It also ends a run that hangs, after PAGES_DB_LIMIT seconds.
PAGES_DB_LIMIT ?= 1800
test-pages-db: SHELL := /bin/bash
test-pages-db: check-pages-db-env ## Run the Pages suites against a throwaway PostgreSQL (SCOPE=<test files> narrows)
	@set -euo pipefail; pg="$(PAGES_DB_PROJECT)-pg-1"; suite="$(PAGES_DB_PROJECT)-suite-1"; watcher=; status=0; \
	state="$(PAGES_DB_STATE)/$(ENV)"; log="$$state.log"; mkdir -p "$(PAGES_DB_STATE)"; : > "$$log"; : > "$$state.lost"; : > "$$state.client"; \
	$(if $(PAGES_DB_SCREENSHOTS),mkdir -p "$(PAGES_DB_SCREENSHOTS)";) \
	$(if $(PAGES_DB_FOLLOW_SCREENSHOTS),mkdir -p "$(PAGES_DB_FOLLOW_SCREENSHOTS)";) \
	$(if $(PAGES_DB_HEADER_LANGUAGE_SCREENSHOTS),mkdir -p "$(PAGES_DB_HEADER_LANGUAGE_SCREENSHOTS)";) \
	cleanup() { timeout 60 docker rm -f -v "$$suite" "$$pg" >/dev/null 2>&1 || true; }; \
	trap '[ -z "$$watcher" ] || kill "$$watcher" 2>/dev/null || true; cleanup' EXIT; trap 'exit 130' INT TERM; \
	alive() { [ "$$(timeout 20 docker inspect -f '{{.State.Running}}' "$$pg" 2>/dev/null)" = true ]; }; \
	watch() { misses=0; while sleep 5; do if alive; then misses=0; else misses=$$((misses + 1)); fi; \
		reason=; [ $$misses -lt 3 ] || reason=lost; [ $$SECONDS -lt $(PAGES_DB_LIMIT) ] || reason=late; \
		[ -z "$$reason" ] || { echo "$$reason" > "$$state.lost"; kill -KILL "$$(cat "$$state.client")"; return; }; done; }; \
	cleanup; timeout 300 docker run -d --name "$$pg" --tmpfs /var/lib/postgresql/data --memory 2g --memory-swap 2g --pids-limit 4096 \
		-e POSTGRES_USER=pages -e POSTGRES_PASSWORD=pages -e POSTGRES_DB=pages "$(PAGES_PG_IMAGE)" >/dev/null; \
	ready=; for _ in $$(seq 1 60); do \
		if [ "$$(timeout 10 docker exec -e PGPASSWORD=pages "$$pg" psql -h 127.0.0.1 -U pages -d pages -tAc 'SELECT 1' 2>/dev/null)" = 1 ]; then ready=1; break; fi; alive || break; sleep 2; \
	done; \
	[ -n "$$ready" ] || { timeout 20 docker logs --tail 50 "$$pg" >&2 || true; echo 'PostgreSQL stopped or never became ready. This is not a test result: run the gate again.' >&2; exit 1; }; \
	watch & watcher=$$!; \
	{ docker run --rm --name "$$suite" --network "container:$$pg" $(if $(PAGES_TEST_APPARMOR),--security-opt apparmor=unconfined) \
		-u "$$(id -u):$$(id -g)" --memory 6g --memory-swap 6g --pids-limit 4096 \
		-e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -e SCOPE="$(SCOPE)" -e DATABASE_URL=postgres://pages:pages@127.0.0.1:5432/pages \
		$(if $(PAGES_DB_SCREENSHOTS),-e PAGES_PUBLIC_ACCESS_SCREENSHOTS=/screenshots -v "$(PAGES_DB_SCREENSHOTS):/screenshots") \
		$(if $(PAGES_DB_FOLLOW_SCREENSHOTS),-e PAGES_FOLLOW_SCREENSHOTS=/screenshots-follow -v "$(PAGES_DB_FOLLOW_SCREENSHOTS):/screenshots-follow") \
		$(if $(PAGES_DB_HEADER_LANGUAGE_SCREENSHOTS),-e PAGES_HEADER_LANGUAGE_CAPTURE_DIR=/screenshots-header-language -v "$(PAGES_DB_HEADER_LANGUAGE_SCREENSHOTS):/screenshots-header-language") \
		-v "$(PAGES_PACKAGE_DIR):/work:ro" -v "$(PAGES_PACKAGE_DIR)/../site-header:/site-header:ro" -v "$(PAGES_ROOT_MAKEFILE):/repo/Makefile:ro" $(PAGES_NODE_IMAGE) sh -lc '$(PAGES_DB_SUITE)' & \
		echo $$! > "$$state.client"; wait $$!; } 2>&1 | tee "$$log" || status=$$?; \
	if [ "$$(cat "$$state.lost")" = late ]; then echo "The suite was still running after $(PAGES_DB_LIMIT) s and was stopped: look for a test that hangs." >&2; exit 1; fi; \
	if [ -s "$$state.lost" ] || ! alive; then echo 'PostgreSQL disappeared during the run. This is not a test result: run the gate again.' >&2; exit 1; fi; \
	[ $$status -eq 0 ] || { echo "PostgreSQL log of this failed run (last lines):" >&2; timeout 20 docker logs --tail 60 "$$pg" >&2 || true; exit $$status; }; \
	total() { sed -nE "s/^(#|ℹ) $$1 ([0-9]+)$$/\2/p" "$$log" | tail -n 1; }; \
	skips="$$(grep -E '^ *(ok [0-9]+ - .*# SKIP|﹣ )' "$$log" | grep -vE '$(PAGES_DB_DOCKER_TESTS)' || true)"; \
	[ -z "$$skips" ] || { printf 'These tests must run here, not skip:\n%s\n' "$$skips" >&2; exit 1; }; \
	[ "$$(total pass)" -gt 0 ] || { echo 'No test passed' >&2; exit 1; }; \
	expected="$(PAGES_DB_EXPECTED_SKIPS)"; skipped="$$(total skipped)"; \
	[ -z "$$expected" ] || [ "$$skipped" = "$$expected" ] || { echo "Expected exactly $$expected skipped tests, got $$skipped" >&2; exit 1; }; \
	echo "test-pages-db: $$(total pass) passed, $$skipped skipped"

test-pages-frame: ## Run the reader frame and comments browser tests
	@$(MAKE) -C "$(dir $(PAGES_ROOT_MAKEFILE))" test-pages SCOPE=tests/artifact-frame.test.ts ENV="$(ENV)"

# The full test of private files, run from the repository root, ENV last:
#   make -f packages/pages/Makefile test-pages-nginx ENV=test-...
# Real Pages behind its two sockets, the relay, nginx, MinIO and PostgreSQL.
.PHONY: test-pages-nginx
test-pages-nginx: check-pages-db-env ## Run Pages, the relay, nginx, MinIO and PostgreSQL together
	@PROJECT="$(PAGES_DB_PROJECT)-nginx" NODE_IMAGE="$(PAGES_NODE_IMAGE)" PG_IMAGE="$(PAGES_PG_IMAGE)" \
		bash "$(PAGES_PACKAGE_DIR)/tests/nginx/run.sh"
