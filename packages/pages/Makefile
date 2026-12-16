ifndef REPO_ROOT
include $(dir $(lastword $(MAKEFILE_LIST)))../../Makefile
.DEFAULT_GOAL := build-pages
else
PACKAGE_TARGETS += build-pages typecheck-pages lint-pages
TEST_TARGETS += test-pages test-pages-dossiers test-pages-frame test-pages-manifests
MANIFEST_TARGETS += render-pages-manifests

build-pages typecheck-pages lint-pages test-pages test-pages-dossiers test-pages-frame test-pages-manifests render-pages-manifests: APP := pages
test-pages: TEST_PATTERN := *
test-pages-dossiers: TEST_PATTERN := dossiers
test-pages-frame: TEST_PATTERN := artifact-frame
test-pages-frame: build-pages
test-pages-manifests: TEST_FILES := apps/pages/tests/manifests.test.ts apps/pages/tests/v1-manifests.test.ts
test-pages-manifests: TEST_ENV = --env PAGES_RENDERED_MANIFESTS="/repo/$$render_dir" --env PAGES_EGRESS_STRICT
test-pages-manifests: TEST_SETUP = set -e; cd "$(REPO_ROOT)"; mkdir -p .tmp; \
	render_dir=$$(mktemp -d .tmp/pages-manifests.XXXXXX); trap 'rm -rf -- "$$render_dir"' EXIT; \
	cp -R apps/pages/deploy/k8s "$$render_dir/runtime"; \
	for tier in preprod prod; do \
		$(RUN_KUSTOMIZE) "apps/pages/deploy/k8s/overlays/$$tier" > "$$render_dir/$$tier.yaml"; \
		$(RUN_KUSTOMIZE) "apps/pages/deploy/v1/k8s/overlays/$$tier" > "$$render_dir/v1-$$tier.yaml"; \
		overlay="$$render_dir/runtime/overlays/$$tier"; \
		for mode in legacy off readonly on; do \
			sed "s/PAGES_ARTIFACTS=.*/PAGES_ARTIFACTS=$$mode/" "apps/pages/deploy/k8s/overlays/$$tier/kustomization.yaml" \
				> "$$overlay/kustomization.yaml"; \
			$(RUN_KUSTOMIZE) "$$overlay" > "$$render_dir/$$tier-$$mode.yaml"; \
		done; \
	done;

.PHONY: install-pages-comments
build-pages typecheck-pages test-pages: install-pages-comments

.PHONY: smoke-pages-image
smoke-pages-image: check-env
	@cd "$(REPO_ROOT)" && docker build -f apps/pages/Dockerfile -t pages-ci .
	@cd "$(REPO_ROOT)" && bash apps/pages/tests/fixtures/v0/smoke-image.sh pages-ci
endif
