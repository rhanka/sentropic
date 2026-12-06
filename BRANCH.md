# Feature: Register tooling-only tar CVE-2026-140229 container exceptions (e2e + api-tool)

## Objective
- [x] Collect the new tar advisories from PR #1140 run 47669057817 failing jobs (`security-container-api-tool`, `security-container-e2e`): only CVE-2026-140229 (tar 7.5.24 bundled in npm, HIGH, `usr/local/lib/node_modules/npm/node_modules/tar/package.json`) is unregistered; 140230-140252 are already accepted.
- [ ] Register CVE-2026-140229 for both container surfaces in `.security/vulnerability-register.yaml` like the other tar 7.x exceptions so the container gates pass.

## Scope / Guardrails
- [x] Work in the isolated worktree `tmp/sec-tar-1402` on branch `fix/security-tar-cve-2026-1402xx`; `ENV=test-sec-tar` as the last Make argument.
- [x] Make-only workflow; never `ENV=dev`; never `make clean-all`; no timeout increases.
- [x] No Dockerfile change: 7.5.24 is the last tar 7.x release and tar 8 removes the Node-stream API npm's bundled pacote/node-gyp need, so npm's bundled copy cannot be upgraded; the register exception pattern applies.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.security/vulnerability-register.yaml`
- **Exception process**: declare `BR1402-EX1` in `## Feedback Loop` before touching the register.

## Feedback Loop
- [x] BR1402-EX1 `.security/vulnerability-register.yaml`: add `CVE-2026-140229_e2e_tar_7.5.24` and `CVE-2026-140229_api-tool_tar_7.5.24` entries with `review_due: 2027-01-13`, same scope (npm toolchain inside the image, not runtime app code) and justification as the sibling tar entries. Impact: two tooling-only `accepted_temporary` entries; no code change. Rollback: remove the two entries.

## AI Flaky tests
- [x] Keep existing test timeouts.

## Orchestration Mode (AI-selected)
- [x] Mono-branch.

## Plan / Todo (lot-based)
- [x] Lot 0 — Baseline: branch verified (`fix/security-tar-cve-2026-1402xx` @ 164b2dfa63, `harness check branch` PASS C1); failing run collected via `gh run view 47669057817 --log-failed`.
- [x] Lot 1 — Register the two entries (`CVE-2026-140229_{e2e,api-tool}_tar_7.5.24`, review_due 2027-01-13); `make scope-check ENV=test-sec-tar` passes.
- [ ] Lot 2 — Prove locally: `make load-e2e test-e2e-security-container ENV=test-sec-tar` and `make load-api-tool test-api-tool-security-container ENV=test-sec-tar`.
- [ ] Lot 3 — Remove BRANCH.md from the final tree, push, open PR (do not merge).
