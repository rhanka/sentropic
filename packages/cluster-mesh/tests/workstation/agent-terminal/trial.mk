# Private trial of stp: archives of this commit, installed apart, run by the Node of the local service.
# Run from the repository root, with every change committed:
#   make -f Makefile -f packages/cluster-mesh/tests/workstation/agent-terminal/trial.mk stp-trial ENV=<env>
# Writes only in STP_TRIAL and tmp/stp-trial. Each build has its own folder, named by its commit and its hour; the
# link `stp` moves to the new one once its program starts, and nothing is deleted.
# These archives are never published. The guard of publication (`make pack-cluster-mesh`) refuses this branch until the
# version number changes, which comes with the merge into main.
STP_TRIAL ?= $(HOME)/.local/share/sentropic/stp-trial
STP_TRIAL_NODE ?= $(HOME)/.local/share/sentropic/mesh/node
STP_TRIAL_BUILD ?= $(shell git rev-parse --short=10 HEAD)-$(shell date +%H%M%S)
STP_TRIAL_PACKAGES := contracts events chat-core llm-mesh mcp-platform cluster-mesh
STP_TRIAL_ARCHIVES = tmp/stp-trial/$(STP_TRIAL_BUILD)
STP_TRIAL_FOLDER = $(STP_TRIAL)/$(STP_TRIAL_BUILD)
STP_TRIAL_PROGRAM = $(STP_TRIAL_FOLDER)/node_modules/@sentropic/cluster-mesh/dist/workstation/agent-terminal/cli.js
STP_TRIAL_MAKE = $(MAKE) $(addprefix -f ,$(MAKEFILE_LIST)) STP_TRIAL_BUILD=$(STP_TRIAL_BUILD)

.PHONY: stp-trial stp-trial-archives stp-trial-install
stp-trial: STP_TRIAL_BUILD := $(STP_TRIAL_BUILD)
stp-trial: ## Build, pack and install stp in its private folder
	@$(STP_TRIAL_MAKE) stp-trial-archives ENV=$(ENV)
	@$(STP_TRIAL_MAKE) stp-trial-install ENV=$(ENV)

stp-trial-archives:
	@$(MAKE) build-chat-core build-llm-mesh build-mcp-platform ENV=$(ENV)
	@$(MAKE) build-cluster-mesh ENV=$(ENV)
	@mkdir -p "$(STP_TRIAL_ARCHIVES)"
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$(CURDIR):/workspace" -w /workspace $(LLM_MESH_NODE_IMAGE) \
		npm pack --silent --ignore-scripts --pack-destination "$(STP_TRIAL_ARCHIVES)" $(addprefix ./packages/,$(STP_TRIAL_PACKAGES))

stp-trial-install:
	@test -x "$(STP_TRIAL_NODE)" || { echo "ERROR: STP_TRIAL_NODE is not a program"; exit 1; }
	@mkdir -p "$(STP_TRIAL_FOLDER)/bin"
	@printf '{"private":true}\n' > "$(STP_TRIAL_FOLDER)/package.json"
	@docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp $(LOCKED_INSTALL_MOUNTS) \
		-v "$(CURDIR)/$(STP_TRIAL_ARCHIVES):/archives:ro" -v "$(STP_TRIAL_FOLDER):/trial" -w /trial $(LLM_MESH_NODE_IMAGE) \
		sh -ec 'node /workspace/scripts/ci/locked-consumer.mjs --ignore-scripts --no-audit --no-fund /archives/*.tgz'
	@printf '#!/bin/sh\nexec "%s" "%s" "$$@"\n' "$(STP_TRIAL_NODE)" "$(STP_TRIAL_PROGRAM)" > "$(STP_TRIAL_FOLDER)/bin/cluster-mesh-stp"
	@chmod 755 "$(STP_TRIAL_FOLDER)/bin/cluster-mesh-stp"
	@"$(STP_TRIAL_FOLDER)/bin/cluster-mesh-stp" --version
	@ln -sfn "$(STP_TRIAL_BUILD)/bin/cluster-mesh-stp" "$(STP_TRIAL)/stp"
	@echo "$(STP_TRIAL)/stp starts the build $(STP_TRIAL_BUILD)"
