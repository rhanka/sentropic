# Use the repository's pinned Chromium, Playwright and esbuild together in disposable storage.
.PHONY: test-graph-opaque
test-graph-opaque:
	@$(CM_RUN) $(DOCKER_RUN_USER) -v "$(CURDIR):/source:ro" -w /tmp $(CI_DOSSIER_BROWSER_IMAGE) \
		sh -ec 'cd "$$(mktemp -d)"; cp /source/$(CI_DOSSIER)/package*.json .; \
		npm ci --ignore-scripts --no-audit --no-fund >/dev/null; \
		node /source/scripts/ci/locked-tools.mjs --prefix /tmp/sha --ignore-scripts @stablelib/sha256@2.0.1 >/dev/null; \
		cp /source/packages/cluster-mesh/tests/graph/opaque.mjs .; \
		cp /source/packages/cluster-mesh/tests/graph/vectors.ts vectors.mjs; \
		nice -n 19 node opaque.mjs'
