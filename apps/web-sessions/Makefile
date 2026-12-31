APP := $(dir $(abspath $(lastword $(MAKEFILE_LIST))))
NODE ?= node --max-old-space-size=1500
TSC ?= node_modules/typescript/bin/tsc
UNIT_TESTS ?= tests/*.unit.test.mjs

.PHONY: typecheck-web-sessions lint-web-sessions test-web-sessions test-web-sessions-unit build-web-sessions build-web-sessions-p1 package-web-sessions
typecheck-web-sessions:
	cd $(APP) && $(NODE) $(TSC) --project tsconfig.json
lint-web-sessions:
	cd $(APP) && for script in build.mjs tests/*.mjs tests/pages/*.mjs; do $(NODE) --check "$$script" || exit; done
build-web-sessions:
	cd $(APP) && WEB_SESSIONS_PHASE=candidate $(NODE) build.mjs
build-web-sessions-p1:
	cd $(APP) && WEB_SESSIONS_PHASE=p1 $(NODE) build.mjs
test-web-sessions-unit: build-web-sessions
	cd $(APP) && $(NODE) --test --test-concurrency=1 $(UNIT_TESTS)
test-web-sessions: test-web-sessions-unit
	cd $(APP) && CHROMIUM_PATH=/usr/bin/chromium $(NODE) --test --test-concurrency=1 \
		tests/candidate-browser.test.mjs tests/candidate-flow.test.mjs
package-web-sessions: build-web-sessions
	cd $(APP)/artifacts-candidate && version=$$(sed -n 's/.*"version": "\([^"]*\)".*/\1/p' sessions-ia/manifest.json) && \
	archive="sessions-ia-$$version.zip" && rm -f "$$archive" && zip -qr "$$archive" sessions-ia && \
	test "$$(du -sk . | cut -f1)" -lt 53710 && sha256sum "$$archive" PERMISSIONS.txt INSTALL.fr.md sessions-ia/* > SHA256SUMS && \
	$(NODE) --test ../tests/parcel.test.mjs
