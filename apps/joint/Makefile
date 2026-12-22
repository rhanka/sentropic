# Package-local gates of the joint host (Pages and Remote in one process).
# Run from the repository root, ENV last:
#   make -f apps/joint/Makefile test-joint [SCOPE="tests/x.test.ts"] ENV=test-joint-host
#   make -f apps/joint/Makefile typecheck-joint lint-joint ENV=test-joint-host
# The suites run on the runtime image of the product: Node only, no shell, no npm.
# The sources are mounted at /repo, and the installed products where the image puts
# them: Pages in /srv/pages, Remote in /app.
JOINT_NODE_IMAGE ?= ghcr.io/rhanka/base/node:26@sha256:5b1f222ce36091f57c82023e7c0b45ecdd24f28c72d40879e4f61c2f169ef5f5
JOINT_NODE_DEV_IMAGE ?= ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd
ENV ?= test
SCOPE ?=
JOINT_DIR := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
JOINT_REPO_DIR := $(abspath $(JOINT_DIR)/../..)
JOINT_TESTS = $(if $(SCOPE),$(patsubst apps/joint/%,%,$(SCOPE)),$(patsubst $(JOINT_DIR)/%,%,$(wildcard $(JOINT_DIR)/tests/*.test.ts)))
JOINT_CONTAINER = docker run --rm --init -i -u "$$(id -u):$$(id -g)" -e HOME=/tmp --tmpfs /tmp:mode=1777,exec \
	--mount "type=bind,source=$(JOINT_REPO_DIR),target=/repo,readonly" -w /repo/apps/joint
JOINT_RUN = $(JOINT_CONTAINER) $(JOINT_NODE_IMAGE) --disable-warning=ExperimentalWarning

.PHONY: check-joint-env
check-joint-env:
	@case "$(ENV)" in test-*|e2e-*) ;; *) echo 'A dedicated test ENV is required (ENV=test-joint-*)' >&2; exit 1;; esac

.PHONY: test-joint
test-joint: check-joint-env
	@$(JOINT_RUN) --test --test-concurrency=2 $(JOINT_TESTS)

# TypeScript and the Node types come from Remote's committed lock: the host has none.
JOINT_TSC = $(JOINT_CONTAINER) --entrypoint sh $(JOINT_NODE_DEV_IMAGE) -ec 'mkdir -p /tmp/apps /tmp/tools; \
	cp /repo/packages/remote/package.json /repo/packages/remote/package-lock.json /tmp/tools; \
	(cd /tmp/tools && npm_config_cache=/tmp/npm npm ci --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null); \
	cp -R /repo/apps/joint /tmp/apps/joint; ln -s /tmp/tools/node_modules /tmp/node_modules; \
	cd /tmp/apps/joint; node /tmp/tools/node_modules/typescript/bin/tsc -p tsconfig.json $(1)'

.PHONY: typecheck-joint lint-joint
typecheck-joint: check-joint-env
	@$(call JOINT_TSC,)
lint-joint: check-joint-env
	@$(call JOINT_TSC,--noUnusedLocals --noUnusedParameters --noImplicitReturns --noFallthroughCasesInSwitch)

-include $(JOINT_DIR)/image.mk
