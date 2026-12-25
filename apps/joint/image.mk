# The joint image, included by apps/joint/Makefile: Remote's published image, Pages and
# the joint program.
# Run from the repository root, ENV last:
#   make -f apps/joint/Makefile build-joint-image ENV=test-joint-image
#   make -f apps/joint/Makefile test-joint-image [SCOPE="tests/image/x.test.ts"] ENV=test-joint-image
#   make -f apps/joint/Makefile heap-joint-image ENV=test-joint-image
#   make -f apps/joint/Makefile test-joint-image-remote ENV=test-joint-image
#   make -f apps/joint/Makefile browser-joint-image-remote interop-joint-image-remote ENV=test-joint-image
#   make -f apps/joint/Makefile traffic-joint-image [TRAFFIC_MINUTES=120] [JOINT_TRAFFIC_FUNCTIONS=pages,remote] ENV=test-joint-image
#   make -f apps/joint/Makefile peak-joint-image ENV=test-joint-image   (after browser-joint-image-remote)
#   make -f apps/joint/Makefile scan-joint-image ENV=test-joint-image
# The gates run JOINT_IMAGE as built or pulled, never a rebuild.
ENV ?= test
SCOPE ?=
JOINT_IMAGE ?= sentropic-joint:$(ENV)
TRAFFIC_MINUTES ?= 2
# What the traffic gate starts: `pages`, or `pages,remote` after test-joint-image-remote.
JOINT_TRAFFIC_FUNCTIONS ?= pages
JOINT_IMAGE_FUNCTIONS = pages
JOINT_IMAGE_REPO := $(abspath $(dir $(lastword $(MAKEFILE_LIST)))/../..)
JOINT_IMAGE_DOCKERFILE := $(JOINT_IMAGE_REPO)/apps/joint/Dockerfile
JOINT_IMAGE_PG := postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73
# The Dockerfile is the only pin of the published Remote image.
JOINT_IMAGE_REMOTE = $(shell sed -nE 's/^FROM (ghcr\.io\/rhanka\/sentropic-apps-remote@sha256:[0-9a-f]{64}).*/\1/p' "$(JOINT_IMAGE_DOCKERFILE)")
# Switch to strict with the next pin. This published server kills the workstation on a site stop.
REMOTE_INTEROP_STOP_CONTRACT := legacy-8562bd3f
# The host suites run the same Remote: one pin, not two.
JOINT_REMOTE_IMAGE = $(JOINT_IMAGE_REMOTE)
JOINT_IMAGE_GATE = JOINT_STACK="sentropic-joint-$(ENV)" JOINT_STACK_RUN_DIR="$(JOINT_IMAGE_REPO)/tmp/joint-image-$(ENV)" \
	JOINT_REPO="$(JOINT_IMAGE_REPO)" JOINT_IMAGE="$(JOINT_IMAGE)" JOINT_PG_IMAGE="$(JOINT_IMAGE_PG)" \
	REMOTE_PUBLISHED_IMAGE="$(JOINT_IMAGE_REMOTE)" TRAFFIC_MINUTES="$(TRAFFIC_MINUTES)" \
	JOINT_TERMINAL="$(JOINT_TERMINAL)" JOINT_FUNCTIONS="$(JOINT_IMAGE_FUNCTIONS)" REMOTE_PREPARED_DIR="$(JOINT_IMAGE_REPO)/tmp/remote-candidate-run-$(ENV)" \
	sh "$(JOINT_IMAGE_REPO)/apps/joint/tests/image/fixtures/gate.sh"

.PHONY: check-joint-image-env build-joint-image test-joint-image heap-joint-image traffic-joint-image test-joint-image-remote browser-joint-image-remote interop-joint-image-remote peak-joint-image scan-joint-image joint-image-id
check-joint-image-env:
	@case "$(ENV)" in test-*|e2e-*) ;; *) echo 'A dedicated test ENV is required (ENV=test-joint-*)' >&2; exit 1;; esac
	@test -n "$(JOINT_IMAGE_REMOTE)" || { echo 'The Dockerfile must pin the published Remote image by digest' >&2; exit 1; }
	@case "$(JOINT_IMAGE_REMOTE)" in \
		ghcr.io/rhanka/sentropic-apps-remote@sha256:8562bd3fdd141c430d45f9fee72aadedc1991baa4598b67650d908afdcb15c03) test "$(REMOTE_INTEROP_STOP_CONTRACT)" = legacy-8562bd3f ;; \
		*) test "$(REMOTE_INTEROP_STOP_CONTRACT)" = strict ;; \
	esac || { echo 'REMOTE_INTEROP_STOP_CONTRACT does not match the Remote digest in apps/joint/Dockerfile' >&2; exit 1; }

# One plain build from the repository root: k8s runs the same command.
build-joint-image: check-joint-image-env
	@docker buildx build --load --provenance=false -f "$(JOINT_IMAGE_DOCKERFILE)" -t "$(JOINT_IMAGE)" "$(JOINT_IMAGE_REPO)"
	@docker image inspect "$(JOINT_IMAGE)" --format '{{.Id}} {{.Size}} bytes, user {{.Config.User}}, {{json .Config.Cmd}}'

joint-image-id: check-joint-image-env
	@docker image inspect "$(JOINT_IMAGE)" --format '{{.Id}}'

test-joint-image: check-joint-image-env
	@set -e; for suite in $(or $(patsubst apps/joint/%,%,$(SCOPE)),tests/image/smoke.test.ts); do $(JOINT_IMAGE_GATE) "$$suite"; done

# One thread fills its memory: the other function must not notice.
heap-joint-image: JOINT_IMAGE_FUNCTIONS = pages,filling-remote
heap-joint-image: check-joint-image-env
	@$(JOINT_IMAGE_GATE) tests/image/heap.test.ts

traffic-joint-image: JOINT_IMAGE_FUNCTIONS = $(JOINT_TRAFFIC_FUNCTIONS)
traffic-joint-image: check-joint-image-env
	@$(JOINT_IMAGE_GATE) tests/image/traffic.test.ts

# Remote inside the joint program, through the whole candidate gate of Remote: its rendered
# pod, its migration Job, PostgreSQL, one restart, a refused audit writer. That gate starts
# an image without extra settings, so a local copy of the image carries JOINT_FUNCTIONS.
JOINT_IMAGE_COPY = sentropic-joint-remote:$(ENV)
# Then the two other gates of the candidate: a real browser, and the published h2a client. They
# replace the prepared files that traffic-joint-image reads for `pages,remote`: run them after it.
test-joint-image-remote: JOINT_REMOTE_GATE = test-remote-image
browser-joint-image-remote: JOINT_REMOTE_GATE = test-remote-browser
interop-joint-image-remote: JOINT_REMOTE_GATE = test-remote-interop INTEROP_STRICT=0 REMOTE_INTEROP_STOP_CONTRACT=$(REMOTE_INTEROP_STOP_CONTRACT)
# Startup probes and page behaviour belong to the Remote version in the joint image.
# validate-remote runs this checkout's smoke and browser suites against its own candidate.
JOINT_REMOTE_SOURCE = $(JOINT_IMAGE_REPO)
test-joint-image-remote browser-joint-image-remote: JOINT_REMOTE_SOURCE = $(JOINT_IMAGE_REPO)/tmp/joint-remote-source-$(ENV)
test-joint-image-remote browser-joint-image-remote: joint-remote-source
.PHONY: joint-remote-source
joint-remote-source: check-joint-image-env
	@sh "$(JOINT_IMAGE_REPO)/apps/joint/tests/image/fixtures/remote-source.sh" "$(JOINT_IMAGE_DOCKERFILE)" "$(JOINT_REMOTE_SOURCE)"
test-joint-image-remote browser-joint-image-remote interop-joint-image-remote: check-joint-image-env
	@docker create "$(JOINT_IMAGE)" | xargs -I{} sh -ec 'docker commit --change "ENV JOINT_FUNCTIONS=remote" {} $(JOINT_IMAGE_COPY) >/dev/null; docker container rm {} >/dev/null'
	@$(MAKE) --no-print-directory -C "$(JOINT_REMOTE_SOURCE)" -f packages/remote/Makefile $(JOINT_REMOTE_GATE) REMOTE_IMAGE="$(JOINT_IMAGE_COPY)" \
		REMOTE_STACK_RUN_DIR="$(JOINT_IMAGE_REPO)/tmp/remote-candidate-run" ENV="$(ENV)"

# Two uploads at the limit at once, while a page watches a terminal of Remote. It reads the
# files that browser-joint-image-remote prepares, and interop-joint-image-remote replaces.
peak-joint-image: JOINT_IMAGE_FUNCTIONS = pages,remote
peak-joint-image: JOINT_TERMINAL = 1
peak-joint-image: check-joint-image-env
	@$(JOINT_IMAGE_GATE) tests/image/peak.test.ts

# The container scan of the repository, with its register: it reads sentropic-joint:latest.
scan-joint-image: check-joint-image-env
	@docker tag "$(JOINT_IMAGE)" sentropic-joint:latest
	@$(MAKE) --no-print-directory -C "$(JOINT_IMAGE_REPO)" -f Makefile test-joint-security-container ENV="$(ENV)"
