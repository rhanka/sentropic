# Feature: Lighter Pages responses and specific upload refusals

## Objective
- [ ] Compress eligible published files and explain invalid uploads in French and English.

## Scope / Guardrails
- [x] Use only `tmp/remote-attach`; run services and browser checks on GitHub Actions.
- [x] Keep production resource limits, authorization, digest checks and reader-script placement.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/artifacts/**`
  - [x] `packages/pages/**`
  - [x] `packages/remote/tests/repository/ci-workflow.repo-test.ts`
  - [x] `apps/instance/deploy/files.mjs`
  - [x] `apps/instance/deploy/render.test.mjs`
  - [x] `packages/cluster-mesh/tests/packaging/**`
  - [x] `api/package-lock.json`
  - [x] `api/src/services/mcp/cluster-registry.ts`
  - [x] `api/tests/api/app-mcp-*.test.ts`
  - [x] `api/tests/api/mcp-workspaces-list-dispatch.test.ts`
  - [x] `package-lock.json`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths**:
  - [x] `api/drizzle/*.sql`
  - [x] `.github/workflows/**`
  - [x] `apps/joint/Makefile`
- [x] **Exception process**:
  - [x] Record the reason, impact and rollback under Feedback Loop before using a conditional path.

## Feedback Loop
- [x] BR1454-EX1 for `.github/workflows/ci.yml`. Pages qualification installs the candidate before registry publication and runs the real nginx test. Roll back by reverting the Pages workflow steps.
- [x] BR1454-EX2 for `apps/joint/Makefile`. Joint copies the Pages lock into its tools directory. Copy the candidate with it when present. Roll back by removing the conditional copy.
- [x] Bound gzip upstream buffering after the first slow-reader run reached the memory limit. Repeat the 500-reader test at 200m.

## AI Flaky tests
- [x] Require evidence and operator approval before accepting AI flakes.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (one worktree, sequential lots).

## UAT Management (in orchestration context)
- [ ] Review the draft and the CI evidence without a deployment.

## Plan / Todo (lot-based)
- [x] Verify the branch and review the registry versions and repository pins.
- [x] Share the nginx settings across both locations without changing hidden headers.
- [x] Select gzip for eligible private files and align Artifacts pins.
- [x] Pin the Artifacts archive produced by the guarded GitHub pack in both registry locks.
- [ ] Run the nginx contract, pages, files and load tests, including cut bodies, 500 slow readers and CPU at 200m.
- [x] Stream gzip after the Pages rights check and insertion, within byte and concurrency limits.
- [ ] Check raw-stream, raw-stream-http and public-serve.
- [x] Return structured invalid-bundle errors and localize them on the three screens.
- [x] Keep the legacy staging copy and the ZIP adapter's diagnostic wording for existing consumers.
- [x] Merge the Artifacts gzip changes into the Pages branch.
- [x] Align the Pages consumer lock with the revised Artifacts archive built by GitHub Actions.
- [x] Preserve the door's Vary values and apply one gzip admission check to HEAD and GET.
- [x] Add a compressed private page and the size boundary to the real file-door tests in CI.
- [x] Fix the real file-door fixture to revoke by grant ID and supply the local public-check result.
- [x] Verify the nginx qualification step in the Remote workflow contract.
- [ ] Check v0-ports, v0-server, page-list, static-page and plain-screens.
- [x] Open the merge-train draft before remote qualification.
- [ ] Record CI evidence.
