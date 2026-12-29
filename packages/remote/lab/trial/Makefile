# The trial site of Remote, for the rehearsal with the sandbox of h2a. ENV last, from the root of this worktree:
#   make -f packages/remote/lab/trial/Makefile trial-runs ENV=test-remote-trial               the CI runs that still hold an image
#   make -f packages/remote/lab/trial/Makefile trial-check RUN=<run> ENV=test-remote-trial    starts nothing: room, tools, images, network
#   make -f packages/remote/lab/trial/Makefile trial-up RUN=<run> ENV=test-remote-trial       command 1: loads the image and starts the site
#   make -f packages/remote/lab/trial/Makefile trial-approve ENV=test-remote-trial            command 2: approves the sandbox, writes the four names
#   make -f packages/remote/lab/trial/Makefile trial-walk PART=tools ENV=test-remote-trial    one part of the walk of the phone (walk.mjs)
#   make -f packages/remote/lab/trial/Makefile trial-dry RUN=<run> ENV=test-remote-trial      all that needs no h2a, once, in 15 minutes at most, then removes everything (dry.sh)
#   make -f packages/remote/lab/trial/Makefile trial-down ENV=test-remote-trial               the end: leaves the measures and nothing else
# Nothing is built here, and the containers of the lab of December are never touched: every name below is its own.
TRIAL_LAB := $(patsubst %/,%,$(dir $(abspath $(lastword $(MAKEFILE_LIST)))))
TRIAL_REPO := $(abspath $(TRIAL_LAB)/../../../..)
TRIAL_DIR ?= $(abspath $(TRIAL_REPO)/../../.tmp/remote-fleet/trial)
# The number of the CI run whose artifact `api-image` is the site.
RUN ?=
PART ?=
# The rules of the production site. No other tier is played here.
LAB_TIER ?= prod
# The two images that the December lab already used (packages/remote/Makefile): never fetched here.
REMOTE_PG_IMAGE ?= postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73
REMOTE_BROWSER_IMAGE ?= mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe
# Where the workstation and the sandbox reach the site: a loopback address of its own, because kiri already holds port 443 of 127.0.0.1
# and the settings of the site accept no port in its address.
TRIAL_ADDRESS ?= 127.0.77.1
# For trial-dry alone: the h2a installed here, of which some files are copied.
TRIAL_H2A ?= $(HOME)/.npm-global/lib/node_modules/@sentropic/h2a

.PHONY: trial-runs trial-check trial-up trial-approve trial-walk trial-times trial-logs trial-dry trial-down
trial-runs trial-check trial-up trial-approve trial-walk trial-times trial-logs trial-dry trial-down:
	@TRIAL_LAB="$(TRIAL_LAB)" TRIAL_REPO="$(TRIAL_REPO)" TRIAL_DIR="$(TRIAL_DIR)" RUN="$(RUN)" PART="$(PART)" LAB_TIER="$(LAB_TIER)" TRIAL_ADDRESS="$(TRIAL_ADDRESS)" TRIAL_H2A="$(TRIAL_H2A)" \
		REMOTE_PG_IMAGE="$(REMOTE_PG_IMAGE)" REMOTE_BROWSER_IMAGE="$(REMOTE_BROWSER_IMAGE)" sh "$(TRIAL_LAB)/trial.sh" $(@:trial-%=%)
