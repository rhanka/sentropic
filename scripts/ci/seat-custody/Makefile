# This file is promoted as data; credential-bearing execution uses /opt/seat-control.
SEAT_NODE := ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd
.PHONY: test-ci-seat-contract
test-ci-seat-contract:
	@case "$(ENV)" in test-*|e2e-*) ;; *) echo 'ERROR: isolated test ENV required'; exit 1 ;; esac
	@docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
		-u "$$(id -u):$$(id -g)" --tmpfs /tmp:rw,nosuid,nodev \
		-v "$(CURDIR):/workspace:ro" -w /workspace/scripts/ci/seat-custody \
		$(SEAT_NODE) sh -ec 'if [ -n "$(SCOPE)" ]; then node --test $(SCOPE); else node --test tests/*.test.ts tests/e2e/*.test.ts; fi'
