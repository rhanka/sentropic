include Makefile

.PHONY: qualify-llm0192
qualify-llm0192: build-cluster-mesh
	@docker run --rm $(LOCKED_INSTALL_MOUNTS) -v "$(CURDIR):/source:ro" -w /fixture $(LLM_MESH_NODE_IMAGE) \
		sh -ec 'node -e "const fs=require(\"fs\");const c=require(\"/workspace/scripts/ci/consumer-locks.json\")[\"@sentropic/llm-mesh@0.19.2\"];fs.writeFileSync(\"package.json\",JSON.stringify(c.manifest));fs.writeFileSync(\"package-lock.json\",JSON.stringify(c.lock))"; npm ci --ignore-scripts --no-audit --no-fund >/dev/null; cp /source/packages/cluster-mesh/tests/packaging/llm0192.mjs /fixture/probe.mjs; node /fixture/probe.mjs'
