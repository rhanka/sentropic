# Feature: Public Pages visitor policy

## Objective
- [x] Bound anonymous reads on the separate Pages content host and configure both release tiers.

## Scope / Guardrails
- [x] Worktree `tmp/visitor-policy`, branch `feat/public-visitor-policy`, local changes only.
- [x] Keep the existing image, storage and publication paths. Integrate the read log and lookup settings with the companion branch.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/cluster-mesh/src/security/public-reads.ts`
  - [x] `packages/cluster-mesh/src/security/read-policy.ts`
  - [x] `packages/cluster-mesh/tests/security-public-reads.spec.ts`
  - [x] `apps/instance/host.ts`
  - [x] `apps/instance/read-log.ts`
  - [x] `apps/instance/read-log.test.ts`
  - [x] `apps/instance/relay.ts`
  - [x] `apps/instance/relay.test.ts`
  - [x] `packages/pages/server/app.ts`
  - [x] `packages/pages/server/router.ts`
  - [x] `packages/pages/server/v1/public-pages.ts`
  - [x] `packages/pages/tests/pages-domain-router.test.ts`
  - [x] `packages/pages/tests/public-pages.test.ts`
  - [x] `apps/instance/public-reads.ts`
  - [x] `apps/instance/public-reads.test.ts`
  - [x] `apps/instance/uses/pages.ts`
  - [x] `apps/instance/deploy/render.mjs`
  - [x] `apps/instance/deploy/render.test.mjs`
  - [x] `apps/instance/deploy/public-reads/pages-public-content.v1.json`
  - [x] `apps/instance/deploy/public-reads/pages-public-content.preprod.yaml`
  - [x] `apps/instance/deploy/public-reads/pages-public-content.prod.yaml`
  - [x] `apps/instance/deploy/files/preprod/installation.conf`
  - [x] `apps/instance/deploy/files/prod/installation.conf`
  - [x] `apps/instance/deploy/OPERATOR.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths**:
  - [x] None.

## Feedback Loop
- [x] BR-SEC-EX2 covers the listed paths for the public content gate, two-tier policy and private-file log format. Roll back the image, policy and route together.

## Orchestration Mode (AI-selected)
- [x] Two worktrees with one integrated qualification.

## Plan / Todo (lot-based)
- [x] Verify the worktree and record scope.
- [x] Implement local token and concurrency limits.
- [x] Exercise pause and map reclamation in `security-public-reads.spec.ts`.
- [x] Validate policy, pin both tiers and provide the operator routes.
- [x] Verify policy requirements for both tiers in `render.test.mjs`.
- [x] Gate the public wildcard before relay.
- [x] Cover provenance, refusals and cleanup in `public-reads.test.ts`.
- [x] Add an instance test for a paused wildcard that never reaches the worker.
- [x] Render private download logs in both tiers and document release and rollback.
- [ ] Qualify the integrated image, nginx and preproduction route.
