# Proof of the pane inside the Remote page (pane A0). Run from the repository root, ENV last:
#   make -f packages/chat-ui/pane-proof.mk <target> [SCOPE=...] ENV=test-pane-proof
PANE_REPO := $(abspath $(dir $(lastword $(MAKEFILE_LIST)))/../..)
PANE_TMP := $(PANE_REPO)/tmp/pane-proof
PANE_FREE_GIB ?= 48
# The gates of Remote, on the same images and the same locked closure, plus the archive of chat-ui.
include $(PANE_REPO)/packages/remote/Makefile
PANE_LIMITS = --label lane=pane-proof --cpus 1 --mount "type=bind,source=$(PANE_TMP)/page,target=/page,readonly"
REMOTE_CONTAINER += $(PANE_LIMITS) --mount "type=bind,source=$(PANE_TMP)/npm-cache,target=/tmp/npm-cache"
# What the image would do with the archive: the compiled pane needs no other package.
PANE_UNPACK = mkdir -p node_modules/@sentropic/chat-ui && tar -xzf /page/sentropic-chat-ui-*.tgz -C node_modules/@sentropic/chat-ui --strip-components=1
REMOTE_STANDALONE += ; $(PANE_UNPACK)

PANE_CONTAINER = docker run --rm --init -i $(PANE_LIMITS) --memory=3g --memory-swap=3g -u "$$(id -u):$$(id -g)" -e HOME=/tmp \
	-e npm_config_cache=/cache --tmpfs /work:mode=1777,exec -w /work \
	--mount "type=bind,source=$(PANE_REPO),target=/repo,readonly" \
	--mount "type=bind,source=$(PANE_TMP)/npm-cache,target=/cache" --mount "type=bind,source=$(PANE_TMP),target=/out"
PANE_BUILD_IMAGE = ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd
# The versions that the Remote page ships: its own committed lock, nothing else.
PANE_REMOTE_LOCK = cp /repo/packages/remote/package.json /repo/packages/remote/package-lock.json .; \
	npm ci --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null
PANE_DS = node_modules/@sentropic/design-system-elements/node_modules/@sentropic/design-system-svelte
PANE_CHAT_UI_TOOLS = "@sveltejs/package@2.3.9" "svelte-preprocess@6.0.3" svelte@5.55.7 typescript@5.4.5 @types/node "@sentropic/chat-core@0.3.0"
PANE_SIZES = for file in app.js pane.css chat-code.css; do if [ -f dist/ui/assets/$$file ]; then \
	echo "$$file $$(wc -c < dist/ui/assets/$$file) bytes, gzip $$(gzip -9c dist/ui/assets/$$file | wc -c)"; fi; done; \
	echo "page: $$(cat dist/ui/index.html dist/ui/assets/app.js dist/ui/assets/*.css | wc -c) bytes of html, js and css"

.PHONY: check-pane-proof build-pane-proof pack-pane-proof page-pane-proof test-pane-proof test-pane-proof-ds test-pane-proof-exports browser-pane-proof
check-pane-proof: check-remote-env
	@test -z "$$(docker ps -q --filter label=lane=pane-proof)" || { echo 'A container of this lane runs: one at a time' >&2; exit 1; }
	@free=$$(df --output=avail -BG /home | tail -1 | tr -dc 0-9); echo "/home: $$free GiB free"; test "$$free" -gt $(PANE_FREE_GIB)
	@mkdir -p "$(PANE_TMP)/npm-cache" "$(PANE_TMP)/page" "$(PANE_TMP)/shots"

build-pane-proof: check-pane-proof
	@$(PANE_CONTAINER) $(REMOTE_NODE_IMAGE) nice sh -euc '$(PANE_REMOTE_LOCK); \
		node /repo/packages/chat-ui/scripts/build-pane.mjs node_modules $(PANE_DS) /out/tree; \
		node /repo/packages/chat-ui/scripts/build-pane.mjs node_modules $(PANE_DS) /out/html html >/dev/null; \
		for kind in tree html; do for file in pane.js pane.min.js pane.css; do \
			echo "$$kind/$$file $$(wc -c < /out/$$kind/$$file) bytes, gzip $$(gzip -9c /out/$$kind/$$file | wc -c)"; done; done'

# The archive that the Remote page receives: the published form of chat-ui, with the compiled pane.
pack-pane-proof: check-pane-proof
	@$(PANE_CONTAINER) $(REMOTE_NODE_IMAGE) nice sh -euc 'mkdir ds pkg; cd ds; $(PANE_REMOTE_LOCK); cd ..; \
		tar -C /repo/packages/chat-ui --exclude=./node_modules --exclude=./dist -cf - . | tar -C pkg -xf -; cd pkg; \
		node /repo/scripts/ci/locked-tools.mjs --prefix /work/tools --no-save --no-audit --no-fund $(PANE_CHAT_UI_TOOLS) >/dev/null; \
		ln -s /work/tools/node_modules node_modules; node_modules/.bin/tsc --noEmit -p tsconfig.json; \
		printf "import p from \"svelte-preprocess\"; export default { preprocess: p({ typescript: true }) };" > svelte.config.js; \
		node_modules/.bin/svelte-package -i src -o dist; \
		find dist -name "*.svelte" -exec sed -i "s/<script lang=\"ts\">/<script>/g" {} +; \
		node scripts/build-pane.mjs /work/ds/node_modules /work/ds/$(PANE_DS) dist/pane; \
		find dist/pane "(" -name meta.json -o -name pane.min.js ")" -delete; \
		node scripts/make-publish-pkgjson.mjs --write; \
		npm pack --silent --pack-destination /out/page; ls -l /out/page; tar -tzf /out/page/*.tgz | grep pane'

# The build stage of the image, command for command, on its base and without a build. Before: the page of main.
page-pane-proof: check-pane-proof
	@git -C "$(PANE_REPO)" archive origin/main:packages/remote build.mjs package.json package-lock.json src | \
		$(PANE_CONTAINER) $(PANE_BUILD_IMAGE) nice sh -euc 'mkdir before after; tar -C before -xf -; cd before; \
		npm ci --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null; node build.mjs; echo "== before"; $(PANE_SIZES); cd ../after; \
		cp -R /repo/packages/remote/package.json /repo/packages/remote/package-lock.json /repo/packages/remote/build.mjs /repo/packages/remote/src .; \
		npm ci --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null && $(PANE_UNPACK) && node build.mjs; echo "== after"; $(PANE_SIZES); \
		cp dist/ui/assets/app.js /out/app.js'

# The tests of the pane on the design system that chat-ui declares, then on the one that Remote ships.
PANE_DOM_TOOLS = vitest@4.1.12 typescript@5.4.5 hono@4.13.17 @types/node esbuild@0.28.2 svelte@5.55.7 vite@8.4.4 @sveltejs/vite-plugin-svelte@7.1.2 \
	@testing-library/svelte@5.3.1 jsdom@29.1.1 "@lucide/svelte@0.562.0" "svelte-streamdown@3.0.1" "svelte-preprocess@6.0.3" \
	"@sentropic/design-system-svelte@0.56.0" "@sentropic/chat-core@0.3.0"
PANE_NODE_TOOLS = vitest@4.1.12 typescript@5.4.5 @types/node svelte@5.55.7 "@sentropic/chat-core@0.3.0"
PANE_DS_VERSION = node -p "require(\"./node_modules/@sentropic/design-system-svelte/package.json\").version"
test-pane-proof-ds: check-pane-proof
	@$(PANE_CONTAINER) -e NODE_OPTIONS=--no-experimental-webstorage $(REMOTE_NODE_IMAGE) nice sh -euc 'mkdir -p ds repo/packages/chat-ui; cp -R /repo/spec repo/spec; cd ds; $(PANE_REMOTE_LOCK); cd ..; \
		tar -C /repo/packages/chat-ui --exclude=./node_modules --exclude=./dist -cf - . | tar -C repo/packages/chat-ui -xf -; \
		node /repo/scripts/ci/locked-tools.mjs --prefix /work/tools --no-save --no-audit --no-fund $(PANE_DOM_TOOLS) >/dev/null; \
		mv tools/node_modules repo/packages/chat-ui/node_modules; cd repo/packages/chat-ui; failed=0; \
		echo "== design system $$($(PANE_DS_VERSION))"; \
		node_modules/.bin/vitest run tests/pane- --config vitest.dom.config.ts --maxWorkers=1 || failed=1; \
		mv node_modules/@sentropic/design-system-svelte /work/declared; cp -R /work/ds/$(PANE_DS) node_modules/@sentropic/design-system-svelte; \
		cp -Rn /work/ds/$(PANE_DS)/../diagram-core /work/ds/$(PANE_DS)/../design-system-tokens node_modules/@sentropic/design-system-svelte/node_modules/@sentropic/; \
		echo "== design system $$($(PANE_DS_VERSION))"; \
		node_modules/.bin/vitest run tests/pane- --config vitest.dom.config.ts --maxWorkers=1 || failed=1; \
		echo "== node tests"; node_modules/.bin/vitest run tests/pane- --environment node --exclude "tests/**/*.dom.spec.ts" --maxWorkers=1 || failed=1; \
		exit $$failed'

# The exports of chat-ui, with the applications that import them.
test-pane-proof-exports: check-pane-proof
	@$(PANE_CONTAINER) $(REMOTE_NODE_IMAGE) nice sh -euc 'mkdir repo; tar -C /repo --exclude=node_modules --exclude=dist --exclude=./packages/remote/tests -cf - ui/src api/src packages/chat-ui packages/remote/src | tar -C repo -xf -; \
		node /repo/scripts/ci/locked-tools.mjs --prefix /work/tools --no-save --no-audit --no-fund $(PANE_NODE_TOOLS) >/dev/null; \
		mv tools/node_modules repo/packages/chat-ui/node_modules; cd repo/packages/chat-ui; node_modules/.bin/vitest run tests/export-surface.spec.ts --environment node --maxWorkers=1'

# The suite of Remote, or SCOPE, with the archive in place.
test-pane-proof: check-pane-proof
	@$(REMOTE_RUN) nice sh -ec 'pkg=/pkg; $(REMOTE_STANDALONE); npm run typecheck; echo typecheck ok; \
		$(REMOTE_NODE_TEST) --test-concurrency=1 -- $$SCOPE'

browser-pane-proof: check-pane-proof
	@$(REMOTE_GATE_RUN) --mount "type=bind,source=$(PANE_TMP)/shots,target=/shots" $(REMOTE_BROWSER_IMAGE) \
		nice sh -ec 'cp -R /pkg/src /pkg/tests /pkg/build.mjs /pkg/package.json /pkg/package-lock.json .; \
		npm ci --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null; $(PANE_UNPACK); node build.mjs; \
		$(REMOTE_NODE_TEST) tests/browser-gate/pane.browser.ts'
