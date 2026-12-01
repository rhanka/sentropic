# S00 pinned network-denied offline runner for NER fixtures (inventory only, no v1 impl).
# Run from the repository root:
#   make -f Makefile -f packages/llm-mesh/ner.mk test-ner-offline ENV=test-ner
# RED witness: NER_NODE_IMAGE must carry an @sha256 digest; a floating tag fails the gate.
NER_NODE_IMAGE ?= node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
NER_FIXTURES := $(CURDIR)/packages/llm-mesh/tests/ner/fixtures
NER_PROBE := $(CURDIR)/packages/llm-mesh/tests/ner/offline.probe.mjs

.PHONY: test-ner-offline
test-ner-offline: ## Run the NER offline fixture gate in a pinned network-denied container
	@case "$(ENV)" in test-*) ;; *) echo "ERROR: use ENV=test-*"; exit 1 ;; esac
	@case "$(NER_NODE_IMAGE)" in *@sha256:*) ;; *) echo "ERROR: NER_NODE_IMAGE is not pinned (missing @sha256 digest)"; exit 1 ;; esac
	@test -f "$(NER_FIXTURES)/offline.json" || { echo "ERROR: $(NER_FIXTURES)/offline.json is missing"; exit 1; }
	@test -f "$(NER_PROBE)" || { echo "ERROR: $(NER_PROBE) is missing"; exit 1; }
	@docker run --rm --network none --read-only --cap-drop=ALL --security-opt=no-new-privileges \
		--tmpfs /tmp:rw,exec -u "$$(id -u):$$(id -g)" -e HOME=/tmp \
		-v "$(NER_FIXTURES):/fixtures:ro" \
		-v "$(NER_PROBE):/probe/offline.probe.mjs:ro" \
		$(NER_NODE_IMAGE) node /probe/offline.probe.mjs
