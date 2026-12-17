# Feature: Run required CI checks on GitHub merge groups

## Objective
- [x] Qualify the queued merge commit against its base before enabling the queue on main.

## Scope / Guardrails
- [x] Use the isolated ci-mq clone and Make with ports 9311, 5511, 1311 and ENV=test-ci-mq last.
- [x] Preserve pull request and main push behavior. Leave branch protection and merging to the conductor.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `.github/workflows/ci.yml`
  - `scripts/ci/**`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`

## Feedback Loop
- [x] BRMQ-EX1 covers `.github/workflows/ci.yml` and `scripts/ci/**`. The owner chose the merge queue on December 17. This enables merge_group validation runs without publishing or deploying. Roll back by reverting the PR merge commit. Disable the queue first if already active.

## Orchestration Mode (AI-selected)
- [x] Mono-branch for one CI workflow and its fixtures.

## Plan / Todo (lot-based)
- [x] Lot 0 — Verify the branch, current protection, required contexts and workflow dependencies.
- [x] Lot 1 — Reproduce missing queue validation in scripts/ci/ci-expected-results.test.mjs and scripts/ci/publishable-classification.test.mjs.
- [x] Lot 2 — Resolve the queue range in ci.yml, accept the event in scripts/ci/publishable-manifests.mjs and verify the synthetic queue verdict and privilege exclusions.
- [x] Check the main push barriers in scripts/ci/ci-dag.test.mjs, scripts/ci/tested-tree.test.mjs and scripts/ci/publishable-ci-wiring.test.mjs.
- [x] Run the expected-results, manifest, consumer and workflow checks and compare simulated queue receipts with the expected jobs.
- [ ] Verify PR CI and resolve review findings.
