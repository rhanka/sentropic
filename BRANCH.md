# Feature: Production release rendering for Remote and Pages

## Objective
- [x] Provide the migration and rollout bundles consumed by the sentropic-apps pipeline from a fixed main commit.

## Scope / Guardrails
- [x] Work in `tmp/phone-questions` on `feat/remote-prod-render`.
- [x] Limit changes to release rendering, its existing tests, the release guides and the requested branch report.
- [x] Reserve production releases for the sentropic-apps pipeline with the owner's approval.
- [x] Keep this handoff local and uncommitted. The task excludes Make, containers, npm, test execution and cluster access.
- [x] Use a dedicated test environment with `ENV` last for subsequent Make validation.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**
  - [x] `BRANCH.md`
  - [x] `.h2a/REPORT-PROD-RENDER.md`
  - [x] `packages/remote/Makefile`
  - [x] `packages/remote/scripts/preprod-release.ts`
  - [x] `packages/remote/scripts/release.ts`
  - [x] `packages/remote/tests/activation-render.test.ts`
  - [x] `packages/remote/deploy/README.md`
  - [x] `packages/remote/deploy/k8s/joint/README.md`
- [x] **Forbidden Paths (must not change in this branch)**
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
  - [x] `packages/remote/src/**`
  - [x] `packages/remote/deploy/**/*.yaml`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**
  - [x] `api/drizzle/*.sql`
  - [x] `.github/workflows/**`
- [x] **Exception process**
  - [x] Record any exception ID, reason, impact and rollback in the feedback loop before touching a conditional or forbidden path.

## Feedback Loop
- [x] `deferred` — Reserve runtime validation for an environment authorized to run the Remote manifest gate.

## AI Flaky tests
- [x] Limit changes to deterministic manifest cases.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** — Keep the renderer, tests and guides together in one worktree.

## UAT Management (in orchestration context)
- [ ] Qualify the bundle contract in the sentropic-apps pipeline against the fixed main commit, with owner approval for production.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify the expected branch with harness and inspect the tier overlays and startup validators.
  - [x] Record the permitted paths and the task's execution limits.
- [x] **Lot 1 — Release rendering**
  - [x] Add all four tiers and keep the preprod target compatible through a shared recipe.
  - [x] Extend `packages/remote/tests/activation-render.test.ts` for tier, namespace, Pages, clock bound and expiry validation.
  - [x] Update both release guides.
- [x] **Lot 2 — Final validation**
  - [x] Verify local scope with harness and write the handoff report.
  - [x] Run `make -f packages/remote/Makefile test-remote-manifests ENV=test-remote-prod-render` in an authorized environment.
