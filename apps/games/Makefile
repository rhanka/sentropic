# SPDX-License-Identifier: Apache-2.0

ENV ?= test
GAMES_DIR := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
GAMES_REPO := $(abspath $(GAMES_DIR)/../..)
GAMES_IMAGE ?= sentropic-games:$(ENV)
GAMES_TEST_IMAGE := sentropic-games-tests:$(ENV)
GAMES_DOCKERFILE := $(GAMES_DIR)/Dockerfile
GAMES_RUNTIME := $(shell sed -n 's/^FROM \(ghcr.io\/rhanka\/base\/node:26@sha256:[0-9a-f]*\)$$/\1/p' "$(GAMES_DOCKERFILE)")
GAMES_BUILD = docker buildx build --load --provenance=false -f "$(GAMES_DOCKERFILE)"

.PHONY: check-games-env build-games-image test-games test-games-db test-isolation check-games-layers
check-games-env:
	@case "$(ENV)" in test-*|e2e-*) ;; *) echo 'A dedicated test ENV is required' >&2; exit 1;; esac

build-games-image: check-games-env
	@$(GAMES_BUILD) -t "$(GAMES_IMAGE)" "$(GAMES_REPO)"
	@docker image inspect "$(GAMES_IMAGE)" --format '{{.Id}} {{.Size}} bytes, user {{.Config.User}}, {{json .Config.Cmd}}'

test-games: check-games-env
	@$(GAMES_BUILD) --target test -t "$(GAMES_TEST_IMAGE)" "$(GAMES_REPO)"
	@docker run --rm --network none --read-only --tmpfs /tmp:rw,nosuid,nodev,noexec,size=16m,mode=1777 "$(GAMES_TEST_IMAGE)"

test-games-db: check-games-env
	@sh "$(GAMES_DIR)/tests/database.sh" "$(GAMES_REPO)" "sentropic-games-db-$(ENV)"

test-isolation: build-games-image check-games-layers
	@docker run --rm --init --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
		--mount "type=bind,source=$(GAMES_DIR)/tests/games-process.test.mjs,target=/games-process.test.mjs,readonly" \
		"$(GAMES_IMAGE)" --test /games-process.test.mjs

check-games-layers: build-games-image
	@docker image inspect "$(GAMES_RUNTIME)" >/dev/null 2>&1 || docker pull -q "$(GAMES_RUNTIME)" >/dev/null
	@node "$(GAMES_DIR)/tests/check-layers.mjs" "$(GAMES_RUNTIME)" "$(GAMES_IMAGE)"
