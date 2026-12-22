# The joint image, included by apps/joint/Makefile: Remote's published image, Pages and
# the joint program.
# Run from the repository root, ENV last:
#   make -f apps/joint/Makefile build-joint-image ENV=test-joint-image
#   make -f apps/joint/Makefile test-joint-image [SCOPE="tests/image/x.test.ts"] ENV=test-joint-image
#   make -f apps/joint/Makefile traffic-joint-image [TRAFFIC_MINUTES=120] ENV=test-joint-image
#   make -f apps/joint/Makefile scan-joint-image ENV=test-joint-image
# The three gates run JOINT_IMAGE as built or pulled, never a rebuild.
ENV ?= test
SCOPE ?=
JOINT_IMAGE ?= sentropic-joint:$(ENV)
TRAFFIC_MINUTES ?= 2
JOINT_IMAGE_REPO := $(abspath $(dir $(lastword $(MAKEFILE_LIST)))/../..)
JOINT_IMAGE_DOCKERFILE := $(JOINT_IMAGE_REPO)/apps/joint/Dockerfile
JOINT_IMAGE_PG := postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73
# The Dockerfile is the only pin of the published Remote image.
JOINT_IMAGE_REMOTE = $(shell sed -nE 's/^FROM (ghcr\.io\/rhanka\/sentropic-apps-remote@sha256:[0-9a-f]{64}).*/\1/p' "$(JOINT_IMAGE_DOCKERFILE)")
# The host suites run the same Remote: one pin, not two.
JOINT_REMOTE_IMAGE = $(JOINT_IMAGE_REMOTE)
JOINT_IMAGE_GATE = JOINT_STACK="sentropic-joint-$(ENV)" JOINT_STACK_RUN_DIR="$(JOINT_IMAGE_REPO)/tmp/joint-image-$(ENV)" \
	JOINT_REPO="$(JOINT_IMAGE_REPO)" JOINT_IMAGE="$(JOINT_IMAGE)" JOINT_PG_IMAGE="$(JOINT_IMAGE_PG)" \
	REMOTE_PUBLISHED_IMAGE="$(JOINT_IMAGE_REMOTE)" TRAFFIC_MINUTES="$(TRAFFIC_MINUTES)" \
	sh "$(JOINT_IMAGE_REPO)/apps/joint/tests/image/fixtures/gate.sh"

.PHONY: check-joint-image-env build-joint-image test-joint-image traffic-joint-image scan-joint-image joint-image-id
check-joint-image-env:
	@case "$(ENV)" in test-*|e2e-*) ;; *) echo 'A dedicated test ENV is required (ENV=test-joint-*)' >&2; exit 1;; esac
	@test -n "$(JOINT_IMAGE_REMOTE)" || { echo 'The Dockerfile must pin the published Remote image by digest' >&2; exit 1; }

# One plain build from the repository root: k8s runs the same command.
build-joint-image: check-joint-image-env
	@docker buildx build --load --provenance=false -f "$(JOINT_IMAGE_DOCKERFILE)" -t "$(JOINT_IMAGE)" "$(JOINT_IMAGE_REPO)"
	@docker image inspect "$(JOINT_IMAGE)" --format '{{.Id}} {{.Size}} bytes, user {{.Config.User}}, {{json .Config.Cmd}}'

joint-image-id: check-joint-image-env
	@docker image inspect "$(JOINT_IMAGE)" --format '{{.Id}}'

test-joint-image: check-joint-image-env
	@set -e; for suite in $(or $(patsubst apps/joint/%,%,$(SCOPE)),tests/image/smoke.test.ts); do $(JOINT_IMAGE_GATE) "$$suite"; done

traffic-joint-image: check-joint-image-env
	@$(JOINT_IMAGE_GATE) tests/image/traffic.test.ts

# The container scan of the repository, with its register: it reads sentropic-joint:latest.
scan-joint-image: check-joint-image-env
	@docker tag "$(JOINT_IMAGE)" sentropic-joint:latest
	@$(MAKE) --no-print-directory -C "$(JOINT_IMAGE_REPO)" -f Makefile test-joint-security-container ENV="$(ENV)"
