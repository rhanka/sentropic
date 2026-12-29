# Lot-0 bench for the nginx private-files pattern. Run from the repository
# root, ENV last:
#   make -f packages/artifacts/nginx/bench.mk test-private-files ENV=test-ci-private-files
ENV ?=
BENCH_DIR := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
.PHONY: test-private-files check-bench-env
check-bench-env:
	@case "$(ENV)" in test-*) ;; *) echo 'ENV=test-... required' >&2; exit 1 ;; esac
test-private-files: check-bench-env
	@bash "$(BENCH_DIR)/bench/run.sh" "$(ENV)"
