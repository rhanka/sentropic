# Fix: Patch Vite and unblock container checks

## Objective
- [x] Resolve GHSA-p4f5-76q4-ffq7 across service, kit and tool locks on #1237.
- [ ] Qualify the API, UI, toolbox and E2E images without new exceptions.

## Scope / Guardrails
- [x] Use the ci-vite-sca clone with API 9231, UI 5431, Maildev 1231 and ENV=test-vite-sca.
- [x] Preserve history and leave integration to the conductor.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `api/Dockerfile`
  - `e2e/Dockerfile`
  - `ui/Dockerfile`
  - `api/package-lock.json`
  - `ui/package-lock.json`
  - `package-lock.json`
  - `docs/governance/kit/package*.json`
  - `docs/governance/kit/artifact-weight.mk`
  - `spec/ci-cd-ten-minutes/dossier/package*.json`
  - `scripts/ci/tool-locks.json`
  - `scripts/ci/ci-lockfile-installs.test.mjs`
  - `scripts/ci/qualify-chat-pair.mjs`
  - `scripts/security/sca-gate.test.mjs`
  - `.security/vulnerability-register.yaml`
  - `Makefile`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `.security/audit-allowlist.json`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`

## Feedback Loop
- [x] BR1237-EX1 — Update the Makefile Vite tool specifications and their comments to match the catalog. Roll back with the catalog pins together.
- [x] Reproduced the CI image blockers on main run 49948052690. Alpine removed the BusyBox pins and SQLite needs 3.54.1-r1 for CVE-2026-119586.
- [x] Reproduced the governance lock mismatch in job 154010808930. Compare the immutable renderer with the exact patched Vite pin and preserve the rest of the graph check.

## Orchestration Mode
- [x] Multi-branch with independent CI for the security and Pages branches.

## Plan / Todo
- [x] Lot 0 — Review the three follow-up commits and check all 12 package locks and 35 Vite catalog resolutions.
- [x] Lot 1 — Align Alpine 3.23 and 3.24 image pins with the stable indexes.
- [x] Lot 2 — Verify all Vite resolutions including nested development packages.
  - [x] Run scripts/ci/ci-lockfile-installs.test.mjs (31 passed) and scripts/security/sca-gate.test.mjs (18 passed) through Make.
- [ ] Lot 3 — Check the PR build and security jobs.
  - [x] Qualify the kit against the reference renderer with `make check-artifact-budget` (14 tests, 2,496 matching figures and routes, four browser configurations). A wrong Vite integrity value still fails the lock check.
  - [ ] Confirm API and UI SCA, SAST/SCA join, SCA gate and container scans on the pushed head.
  - [x] No interactive UI change or manual UAT.
