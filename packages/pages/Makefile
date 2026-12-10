# Package-local Makefile (M1 wiring).
# Canonical build/typecheck/test targets live in the repository root Makefile
# (build-pages, typecheck-pages, test-pages). In the source repo this file
# delegated to the repo-root generic targets and provided the
# install-pages-comments helper; the nested comments install now runs inside
# the root targets' container scratch copies. This stub keeps the
# install-pages-comments name available for package-local invocation.
PAGES_NODE_IMAGE ?= node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00

.PHONY: install-pages-comments
install-pages-comments: ## Install the nested server/comments lock (requires Docker)
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/npm-cache -v "$(CURDIR)/server/comments:/work" $(PAGES_NODE_IMAGE) sh -lc 'cd /work && npm ci --no-audit --no-fund'
