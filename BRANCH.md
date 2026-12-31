# Feature: Compressed private files in the Artifacts package

## Objective
- [ ] Let nginx compress eligible private text files when the application asks for it, and release Artifacts 0.2.39.

## Scope / Guardrails
- [x] Use only `tmp/remote-attach`; run services and browser checks on GitHub Actions.
- [x] Keep production resource limits, authorization, digest checks and reader-script placement.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/artifacts/**`
  - [x] `packages/pages/tests/nginx/run.sh`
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
- [x] **Exception process**:
  - [x] Record the reason, impact and rollback under Feedback Loop before using a conditional path.

## Feedback Loop
- [x] Bound gzip upstream buffering after the first slow-reader run reached the memory limit. Repeat the 500-reader test at 200m.
- [x] Lower the gzip ceiling and refuse binary content and ranges at the nginx contract boundary.
- [x] Re-pin the revised 0.2.39 archive from GitHub Actions.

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
- [x] Keep Pages on the published 0.2.38; pull request 1454 moves it to 0.2.39 after the release.
- [ ] Run the nginx contract, pages, files and load tests, including cut bodies, 500 slow readers and CPU at 200m.
- [x] Open the merge-train draft before remote qualification.
- [ ] Record CI evidence.
