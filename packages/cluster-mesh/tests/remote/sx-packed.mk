# Include with the root Makefile after pack-cluster-mesh PACK_DESTINATION=tmp/rcc-pack.
.PHONY: test-sx-packed
test-sx-packed:
	@docker run --rm $(LOCKED_INSTALL_MOUNTS) -u "$$(id -u):$$(id -g)" -e HOME=/tmp \
		-v "$(abspath $(or $(PACK_DESTINATION),tmp/rcc-pack)):/archives:ro" \
		-v "$(CURDIR)/packages/cluster-mesh/tests/remote/sx-packed.mjs:/test.mjs:ro" \
		$(LLM_MESH_NODE_IMAGE) sh -ec 'cd "$$(mktemp -d)"; cp /test.mjs .; \
			node /workspace/scripts/ci/locked-consumer.mjs --ignore-scripts --no-audit --no-fund /archives/sentropic-cluster-mesh-*.tgz; \
			nice -n 19 node test.mjs'
