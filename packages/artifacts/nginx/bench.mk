# Private files bench. From the repository root, ENV last; PHASE is optional (load files store absent ceilings gzip_memory limits cpu stop):
#   make -f packages/artifacts/nginx/bench.mk test-private-files PHASE=files ENV=test-ci-private-files
BENCH := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))/bench
.PHONY: test-private-files
test-private-files:
	@bash "$(BENCH)/run.sh" "$(ENV)" $(PHASE)
