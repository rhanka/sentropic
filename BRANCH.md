# Feature: Fold product checks into API qualification

## Objective
- [x] Target 15–20 minutes while requiring every selected member.

## Scope / Guardrails
- [x] Work only in `tmp/mesh-levels`.
- [x] Preserve published images, local product targets, Dockerfiles, Kubernetes resources and historical release receipts.
- [x] Use local Node checks only. No Make, npm, containers or commits.
- [x] Reserve `ENV=dev` for root UAT. Use dedicated `test-*` or `e2e-*` environments with `ENV` last for future Make runs.
- [x] Keep all new text in English.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `scripts/ci/**`
  - [x] `packages/remote/Makefile`
  - [x] `packages/remote/tests/repository/**`
  - [x] `.h2a/REPORT-SPLIT-2.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
  - [x] `**/Dockerfile*`
  - [x] `**/k8s/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `api/drizzle/*.sql` (at most one migration, none planned)
  - [x] `.github/workflows/**`
  - [x] `Makefile`
- [x] **Exception process**:
  - [x] Record the reason, impact and rollback in the feedback loop before editing a conditional path.

## Feedback Loop
- [x] BR83-EX7 — Fold product matrices and split cluster checks in `.github/workflows/ci.yml`.
- [x] BR83-EX8 — The root `Makefile` owns the 11.1-minute source dispatch and prepared workspace. Expose Vitest shards there.
- [x] Impact — More simultaneous jobs. Roll back workflow, dispatch and contracts together.

## AI Flaky tests
- [x] No AI tests or flaky exceptions apply. Keep timeouts and acceptance rules unchanged.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** — One integrated workflow change in the assigned worktree.
- [ ] **Multi-branch**

## UAT Management (in orchestration context)
- [x] Check CI selection and failure handling on the integrated branch. No web, Chrome or VS Code behavior changes.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline** — Check branch with Harness and inspect the timed steps.
- [x] **Lot 1 — Remote** — Partition PostgreSQL files and pin pass totals.
- [x] **Lot 2 — Workflow** — Select module legs in changes and require them before API publication.
- [x] **Lot 3 — UAT** — No application behavior changes.
- [x] **Lot 4 — Documentation** — Record costs and verification limits in the split report.
- [ ] **Lot 5 — Final validation**
  - [ ] Confirm candidate and product checks on hosted runners and measure account contention.
  - [ ] Compare capacity receipts and wall time on two green PR runs.
