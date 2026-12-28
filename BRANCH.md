# Feature: Remove product images from CI on `ci/drop-product-images`

## Objective
- [x] Stop building and publishing Remote and Joint in CI while keeping code checks and the required `ci-gate` verdict.

## Scope / Guardrails
- [x] Work only in `tmp/mesh-levels`.
- [x] Preserve published images, local product targets, Dockerfiles, Kubernetes resources and historical release receipts.
- [x] Run only dependency-free scripts with `node --test` under the owner's instructions. No services, ports, Make, npm or containers.
- [x] Reserve `ENV=dev` for root UAT. Use dedicated `test-*` or `e2e-*` environments with `ENV` last for future Make runs.
- [x] Keep all new text in English.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `scripts/ci/**`
  - [x] `packages/remote/tests/repository/ci-workflow.repo-test.ts`
  - [x] `packages/remote/tests/workflow-contract.test.ts`
  - [x] `packages/remote/README.md`
  - [x] `packages/remote/deploy/README.md`
  - [x] `packages/remote/deploy/k8s/joint/README.md`
  - [x] `packages/pages/README.md`
  - [x] `apps/joint/README.md`
  - [x] `apps/joint/image.mk` (obsolete CI comment only)
  - [x] `apps/joint/tests/image/fixtures/remote-source.sh` (historical tag comment only)
  - [x] `spec/SPEC_EVOL_REMOTE_FASTLANE.md`
  - [x] `.h2a/REPORT-DROP-IMAGES.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
  - [x] `**/Dockerfile*`
  - [x] `**/k8s/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `api/drizzle/*.sql` (at most one migration, none planned)
  - [x] `.github/workflows/**`
- [x] **Exception process**:
  - [x] Record the reason, impact and rollback in the feedback loop before editing a conditional path.

## Feedback Loop
- [x] `acknowledge` BR83-EX6 — Owner's order of 2026-12-27 for `.github/workflows/**`.
  - [x] Reason — Stop spending CI time on product-specific images.
  - [x] Impact — Only `ci.yml` changes under `.github/workflows/**`. New Pages and Remote fixes cannot ship until the generic cluster-mesh image exists.
  - [x] Rollback — Restore the workflow, publishers, receipt wiring, contracts and documentation together from the parent revision.

## AI Flaky tests
- [x] No AI tests or flaky exceptions apply. Keep timeouts and acceptance rules unchanged.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** — One integrated workflow change in the assigned worktree.
- [ ] **Multi-branch**

## UAT Management (in orchestration context)
- [x] Check CI selection and failure handling on the integrated branch. No web, Chrome or VS Code behavior changes.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the rules, template, product targets and CI dependencies. Verify the branch with Harness.
  - [x] Identify the Remote image dependency in `apps/joint/tests/remote-real.test.ts`.
- [x] **Lot 1 — Workflow and code checks**
  - [x] Keep Pages, Joint and Remote code checks and remove product image jobs, artifacts and capacity entries.
  - [x] Update `ci-workflow.repo-test.ts`, `workflow-contract.test.ts`, `ci-dag.test.mjs`, `ci-expected-results.test.mjs`, `tested-tree.test.mjs`, `consumer-contracts.test.mjs` and `publishable-ci-wiring.test.mjs`.
  - [x] Lot gate — Check Pages, Remote, Joint and shared header selection, tested-tree skips and required failures.
- [x] **Lot 2 — Delivery and release evidence**
  - [x] Remove publisher scripts and Make wiring. Keep local pin checks and existing receipt validation.
  - [x] Update `check-base-images.test.mjs`, `ghcr-images.test.mjs`, `release-receipt.test.mjs` and the OCI CLI, shape and wiring tests.
  - [x] Lot gate — Check current receipt membership and historical digest validation.
- [x] **Lot 3 — UAT**
  - [x] No user interaction changed in the web app, Chrome or VS Code. No UAT applies.
- [x] **Lot 4 — Docs consolidation**
  - [x] Document the publication pause, local checks and deployment constraints.
  - [x] Inventory other CI images and their uses in the report.
- [x] **Lot 5 — Final validation**
  - [x] No package source changed, so no package version bump applies.
  - [x] Run permitted Node suites, inspect the workflow and run Harness scope validation.
  - [x] Record verification limits and outstanding CI runs in the report.
