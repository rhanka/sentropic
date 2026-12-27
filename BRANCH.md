# Feature: Joint Remote and Pages Deployments

## Objective

- [x] Run Remote and Pages from the same image in separate pods of one release.

## Scope / Guardrails

- [x] Use the existing isolated worktree on `feat/joint-two-containers`.
- [x] Use Make for gates with `ENV=test-remote-two` last.
- [x] Leave Git metadata untouched. Use no cluster access, database, browser or full suite.

## Branch Scope Boundaries (MANDATORY)

- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `.h2a/REPORT-JOINT-TWO-CONTAINERS.md`
  - `packages/remote/deploy/k8s/joint/**`
  - `packages/remote/deploy/k8s/overlays/joint-*/kustomization.yaml`
  - `packages/remote/deploy/README.md`
  - `packages/remote/deploy/ROLLBACK-r4.md`
  - `packages/remote/deploy/k8s/db/README.md`
  - `packages/remote/equivalence.json`
  - `packages/remote/scripts/preprod-release.ts`
  - `packages/remote/scripts/render-activation.sh`
  - `packages/remote/tests/joint-manifests.test.ts`
  - `packages/remote/tests/activation-render.test.ts`
  - `packages/remote/tests/overlay-contract.test.ts`
  - `packages/remote/tests/fixtures/manifests/overlay.ts`
  - `packages/remote/Makefile`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `plan/NN-BRANCH_*.md`
  - `apps/joint/**`, plain tier overlays, and the external sentropic-apps repository
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`, `.github/workflows/**`
- **Exception process**:
  - [x] Record the reason, impact and rollback in the feedback loop before expanding scope.

## Feedback Loop

- [x] `BR2712-EX1` — The package Makefile exposes the focused joint manifest gate. Revert its target and comments with the corresponding manifest changes.
- [x] `BR2712-EX2` — Update joint overlay and activation comments and make the test fixture select Remote by name now that the render includes Pages. Revert these changes with the two-Deployment render.
- [x] `BR2712-EX3` — CI also runs the Pages-only peak test, because Pages gets its own pod and limits. Revert the two steps with the two-Deployment render.
- [x] `BR2712-EX4` — Register the new joint deployment files so the relocation gate accounts for them. Revert the register entries with the files they track.

## AI Flaky tests

- [x] Keep any gate failure visible in the report.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick** — One integrated worktree and one gate sequence.
- [ ] **Multi-branch**

## UAT Management (in orchestration context)

- [ ] Run preprod UAT later on the integrated revision with the operations runbook.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline and constraints**
  - [x] Read startup, verify the branch with harness, and capture plain tier renders.
- [x] **Lot 1 — Manifests, release and operations**
  - [x] Split Deployments, policies, settings and probes while preserving the live Pages object identities.
  - [x] Verify closed lists and releases in `joint-manifests.test.ts`, `overlay-contract.test.ts` and `activation-render.test.ts`.
  - [x] Document rollout, diagnostics, rollback and sentropic-apps command gaps.
  - [ ] Preprod UAT: check both functions, stop Pages, check Remote's public address and restore Pages.
- [x] **Lot 2 — Gates**
  - [x] Run `test-remote-manifests`, `typecheck-remote` and `test-remote-joint-manifests` in order.
  - [x] Compare plain render bytes and record scope, gate results and intended commits.
