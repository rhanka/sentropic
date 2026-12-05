# Feature: Patch cross-spawn GHSA-w3gc-668g-rf8f and register tar GHSA-9239-v992-p74f

## Objective
- [ ] Resolve every active cross-spawn 7.x entry to 7.1.2 or later so `security-sca-gate` no longer reports GHSA-w3gc-668g-rf8f.
- [ ] Register the tooling-only tar 7.5.22 GHSA-9239-v992-p74f findings like the other tar 7.x exceptions so the gate has zero unregistered findings.

## Scope / Guardrails
- [x] Use the isolated worktree `tmp/sec-cross-spawn` and `ENV=test-sec-cross-spawn` as the last Make argument.
- [x] Regenerate lockfiles only through Make targets that run the repository lock-authoring module in a Node container.
- [x] Change no dependency other than cross-spawn.
- [x] Register tar GHSA-9239-v992-p74f only through `.security/vulnerability-register.yaml` (BRCS-EX1).

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `package.json`
  - `package-lock.json`
  - `api/package.json`
  - `api/package-lock.json`
  - `ui/package.json`
  - `ui/package-lock.json`
  - `scripts/ci/tool-locks.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`
  - `.security/vulnerability-register.yaml`

## Feedback Loop
- [x] `attention`: the gate still reports `tar@7.5.22` GHSA-9239-v992-p74f in `e2e/npm-toolchain` and `ci-catalog`; out of the initial cross-spawn scope.
  - [x] `clarification`: the conductor adds it to this PR, following merged PR #1123.
- [x] BRCS-EX1 `.security/vulnerability-register.yaml`: the advisory covers tar < 8.0.0, fixed only in 8.0.0; tar 7.5.22 is bundled inside npm (`node_modules/npm/node_modules/tar`), so no lock override can bump it. Impact: two tooling-only `accepted_temporary` entries with `review_due: 2027-01-13`, like the other tar 7.x exceptions. Rollback: remove the two `GHSA-9239-v992-p74f_sca_gate_tar_*` entries.

## AI Flaky tests
- [x] Keep existing test timeouts.

## Orchestration Mode (AI-selected)
- [x] Mono-branch.

## UAT Management (in orchestration context)
- [x] Qualify the dependency update through automated checks.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline**
  - [x] Create the worktree from `origin/main` and verify its branch.
  - [x] Capture the cross-spawn findings with `make test-security-sca-gate ENV=test-sec-cross-spawn`.
- [x] **Lot 1 — Patch and verify**
  - [x] Add `cross-spawn@>=7 <7.1.2` overrides to 7.1.2 in the root, API and UI manifests.
  - [x] Regenerate the API and UI locks through `make lock-api` and `make chat-migration-lockfiles`.
  - [x] Apply the npm-authored API cross-spawn 7.1.2 entry to the root lock and confirm `make lock-root` and `make chat-migration-lockfiles` leave it unchanged.
  - [x] Verify `make test-security-sca-gate ENV=test-sec-cross-spawn` reports no cross-spawn finding.
  - [x] Register GHSA-9239-v992-p74f for `ci-catalog` and `e2e/npm-toolchain` in `.security/vulnerability-register.yaml`.
  - [x] Verify `make test-security-sca-gate ENV=test-sec-cross-spawn` reports zero unregistered findings.
- [ ] **Lot 2 — CI**
  - [ ] Open the pull request and verify CI.
