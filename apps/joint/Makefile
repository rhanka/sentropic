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
# Pages may come from another checkout, to try a version that is not merged yet.
JOINT_PAGES_DIR ?= $(JOINT_REPO_DIR)/packages/pages
JOINT_HEADER_DIR = $(abspath $(JOINT_PAGES_DIR)/../site-header)
JOINT_HEADER_MOUNT_SPEC = type=bind,source=$(JOINT_HEADER_DIR),target=/site-header,readonly
JOINT_HEADER_MOUNT = $(if $(wildcard $(JOINT_HEADER_DIR)/package.json),--mount "$(JOINT_HEADER_MOUNT_SPEC)")
JOINT_TESTS = $(if $(SCOPE),$(patsubst apps/joint/%,%,$(SCOPE)),$(patsubst $(JOINT_DIR)/%,%,$(wildcard $(JOINT_DIR)/tests/*.test.ts $(JOINT_DIR)/tests/*.spec.ts)))
# Limits of the container, to run the suites on as little as a pod has: JOINT_LIMITS="--cpus=1.5 --memory=1g".
JOINT_LIMITS ?=
# How many times the memory suite fills each function; empty means the default of the suite.
JOINT_FILLS ?=
JOINT_CONTAINER = docker run --rm --init -i $(JOINT_LIMITS) -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e JOINT_FILLS=$(JOINT_FILLS) --tmpfs /tmp:mode=1777,exec \
	--mount "type=bind,source=$(JOINT_REPO_DIR),target=/repo,readonly" \
	--mount "type=bind,source=$(JOINT_PAGES_DIR),target=/repo/packages/pages,readonly" -w /repo/apps/joint
JOINT_RUN = $(JOINT_CONTAINER) $(JOINT_NODE_IMAGE) --disable-warning=ExperimentalWarning

.PHONY: check-joint-env
check-joint-env:
	@case "$(ENV)" in test-*|e2e-*) ;; *) echo 'A dedicated test ENV is required (ENV=test-joint-*)' >&2; exit 1;; esac

# Two suites run the real products. Each product is installed in a volume named after ENV,
# mounted read-only for the suite, and removed at the end, on failure too.
# Remote comes from its published image: the bytes the joint image starts from.
JOINT_REMOTE_IMAGE ?= ghcr.io/rhanka/sentropic-apps-remote@sha256:a9065829c7554f5c1599fcaf64663d12b6f2d09ae473ec1d54fcf57f39c2bf21
JOINT_PAGES_VOLUME = joint-pages-$(ENV)
JOINT_REMOTE_VOLUME = joint-remote-$(ENV)
JOINT_WITH_PAGES = $(filter %/pages-alone.test.ts %/remote-real.test.ts,$(JOINT_TESTS))
JOINT_WITH_REMOTE = $(filter %/remote-real.test.ts,$(JOINT_TESTS))
# This suite occupies every processor: it runs alone, after the others.
JOINT_MEMORY_TESTS = $(filter %/memory.test.ts,$(JOINT_TESTS))
JOINT_SPEC_TESTS = $(filter %.spec.ts,$(JOINT_TESTS))
JOINT_OTHER_TESTS = $(filter-out %/memory.test.ts $(JOINT_SPEC_TESTS),$(JOINT_TESTS))
JOINT_PRODUCT_MOUNTS = $(if $(JOINT_WITH_PAGES),-v "$(JOINT_PAGES_VOLUME):/srv/pages:ro") \
	$(if $(JOINT_WITH_REMOTE),-v "$(JOINT_REMOTE_VOLUME):/app:ro" --tmpfs /run/remote/credentials:mode=1777)

.PHONY: joint-pages-tree joint-remote-tree joint-clean
joint-pages-tree: check-joint-env
	@docker run --rm --init -i -u 0 -e HOME=/tmp -e npm_config_cache=/tmp/npm --entrypoint sh \
		--mount "type=bind,source=$(JOINT_PAGES_DIR),target=/pages,readonly" $(JOINT_HEADER_MOUNT) \
		-v "$(JOINT_PAGES_VOLUME):/srv/pages" $(JOINT_NODE_DEV_IMAGE) -ec '\
		mkdir -p /build/pages; cd /build/pages; tar -C /pages --exclude=./node_modules --exclude=./dist --exclude=./tests -cf - . | tar -xf -; \
		if [ -d /site-header ]; then cp -a /site-header /build/site-header; fi; \
		for tree in . server/comments; do if [ -f "$$tree/package-lock.json" ]; then echo "joint: installing Pages ($$tree)"; \
			(cd "$$tree" && npm ci --ignore-scripts --no-audit --no-fund --no-update-notifier --loglevel=error >/dev/null); fi; done; \
		echo "joint: building Pages"; npm run build >/tmp/build.log 2>&1 || { cat /tmp/build.log; exit 1; }; \
		echo "joint: copying Pages"; tar -cf - . | tar -C /srv/pages -xf -; echo "joint: Pages ready"'

# A new volume takes the files that the image holds at the same place.
joint-remote-tree: check-joint-env
	@docker run --rm -v "$(JOINT_REMOTE_VOLUME):/app" $(JOINT_REMOTE_IMAGE) --version >/dev/null

# A run that was cut can leave its container behind, holding the volume of this ENV.
joint-clean: check-joint-env
	@docker ps -aq --filter volume=$(JOINT_PAGES_VOLUME) --filter volume=$(JOINT_REMOTE_VOLUME) | xargs -r docker rm -f >/dev/null
	@docker volume rm -f $(JOINT_PAGES_VOLUME) $(JOINT_REMOTE_VOLUME) >/dev/null

.PHONY: test-joint
test-joint: $(if $(JOINT_SPEC_TESTS),test-joint-specs) $(if $(strip $(JOINT_OTHER_TESTS) $(JOINT_MEMORY_TESTS)),joint-clean)
ifneq ($(strip $(JOINT_OTHER_TESTS) $(JOINT_MEMORY_TESTS)),)
	@set -eu; joint() { $(MAKE) --no-print-directory -f "$(JOINT_DIR)/Makefile" "$$1" ENV=$(ENV); }; trap 'joint joint-clean' EXIT; \
		$(if $(JOINT_WITH_PAGES),joint joint-pages-tree;) $(if $(JOINT_WITH_REMOTE),joint joint-remote-tree;) \
		$(if $(JOINT_OTHER_TESTS),$(subst $(JOINT_NODE_IMAGE),$(JOINT_PRODUCT_MOUNTS) $(JOINT_NODE_IMAGE),$(JOINT_RUN)) --test --test-concurrency=2 $(JOINT_OTHER_TESTS);) \
		$(if $(JOINT_MEMORY_TESTS),$(JOINT_RUN) --test $(JOINT_MEMORY_TESTS); joint test-joint-sudden-fill)
endif

# In the pod the program is process 1, which ends in its own way when it aborts.
.PHONY: test-joint-sudden-fill
test-joint-sudden-fill: check-joint-env
	@code=0; $(subst --init,,$(JOINT_RUN)) tests/fixtures/sudden-fill.ts >/dev/null 2>&1 || code=$$?; \
		echo "joint: exit code after a sudden fill, as process 1: $$code"; case "$$code" in 134|139) ;; *) exit 1;; esac

# Games uses the Node dependencies in Pages' committed lock.
JOINT_TOOLS = $(JOINT_CONTAINER) --entrypoint sh $(JOINT_NODE_DEV_IMAGE) -ec 'mkdir -p /tmp/apps /tmp/tools; \
	cp /repo/packages/pages/package.json /repo/packages/pages/package-lock.json /tmp/tools; \
	(cd /tmp/tools && npm_config_cache=/tmp/npm npm ci --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null); \
	cp -R /repo/apps/joint /tmp/apps/joint; ln -s /tmp/tools/node_modules /tmp/node_modules; \
	mkdir -p /tmp/packages/auth-hono /tmp/packages/cluster-mesh; \
	cp -R /repo/packages/auth-hono/src /tmp/packages/auth-hono/; \
	mkdir -p /tmp/packages/auth-hono/tests/__fixtures__/site-login; \
	cp /repo/packages/auth-hono/tests/__fixtures__/site-login/fake-idp.ts /tmp/packages/auth-hono/tests/__fixtures__/site-login/; \
	cp -R /repo/packages/cluster-mesh/src /tmp/packages/cluster-mesh/; \
	cp /repo/packages/auth-hono/package.json /tmp/packages/auth-hono/; \
	cp /repo/packages/cluster-mesh/package.json /tmp/packages/cluster-mesh/; \
	cd /tmp/apps/joint; $(1)'
JOINT_TSC = $(call JOINT_TOOLS,node /tmp/tools/node_modules/typescript/bin/tsc -p tsconfig.json $(1))
JOINT_TEST_SPECS = $(call JOINT_TOOLS,/tmp/tools/node_modules/.bin/esbuild $(JOINT_SPEC_TESTS) --bundle --packages=external --platform=node --format=esm --out-extension:.js=.mjs --outdir=/tmp/specs; node --test --test-concurrency=1 /tmp/specs/*.spec.mjs)

.PHONY: test-joint-specs
test-joint-specs: check-joint-env
	@$(JOINT_TEST_SPECS)

.PHONY: typecheck-joint lint-joint
typecheck-joint: check-joint-env
	@$(call JOINT_TSC,)
lint-joint: check-joint-env
	@$(call JOINT_TSC,--noUnusedLocals --noUnusedParameters --noImplicitReturns --noFallthroughCasesInSwitch)

-include $(JOINT_DIR)/image.mk
