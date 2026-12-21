# Local shortcut after pack-cluster-mesh. CI runs this probe in packaging/remote-consumer.spec.ts.
.PHONY: test-sx-packed
test-sx-packed:
	@docker run --rm --init -u "$$(id -u):$$(id -g)" -e HOME=/tmp \
		$(LOCKED_INSTALL_MOUNTS) \
		-v "$(abspath $(or $(PACK_DESTINATION),tmp/rcc-pack)):/archives:ro" \
		-v "$(CURDIR)/packages/cluster-mesh/tests/remote/sx-packed.mjs:/test.mjs:ro" \
		$(LLM_MESH_NODE_IMAGE) sh -ec 'cd "$$(mktemp -d)"; cp /test.mjs .; \
			node /workspace/scripts/ci/locked-consumer.mjs --ignore-scripts /archives/sentropic-cluster-mesh-*.tgz; \
			nice -n 19 node test.mjs'
