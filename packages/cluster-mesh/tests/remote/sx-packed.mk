# Local shortcut after pack-cluster-mesh. CI runs this probe in packaging/remote-consumer.spec.ts.
# SX_FIXTURES_OUT=<file> exports the installed archive vectors as JSON.
.PHONY: test-sx-packed
test-sx-packed:
	$(if $(SX_FIXTURES_OUT),@mkdir -p "$(dir $(SX_FIXTURES_OUT))")
	@docker run --rm --init -u "$$(id -u):$$(id -g)" -e HOME=/tmp \
		$(LOCKED_INSTALL_MOUNTS) \
		-v "$(abspath $(or $(PACK_DESTINATION),tmp/rcc-pack)):/archives:ro" \
		-v "$(CURDIR)/packages/cluster-mesh/tests/remote/sx-packed.mjs:/test.mjs:ro" \
		$(if $(SX_FIXTURES_OUT),-v "$(abspath $(dir $(SX_FIXTURES_OUT))):/fixtures" -e SX_FIXTURES_OUT=/fixtures/$(notdir $(SX_FIXTURES_OUT))) \
		$(LLM_MESH_NODE_IMAGE) sh -ec 'cd "$$(mktemp -d)"; cp /test.mjs .; \
			node /workspace/scripts/ci/locked-consumer.mjs --ignore-scripts /archives/sentropic-cluster-mesh-*.tgz; \
			nice -n 19 node test.mjs'
