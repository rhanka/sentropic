# Feature: Keep workspace identity stable after a history rewrite

## Objective
- [ ] Keep the durable `ws:` identity unchanged when a rewritten root (or shallow boundary) commit carries exactly one valid `Rewritten-From:` trailer.
- [ ] Keep the identity byte-identical to today when no such trailer applies.

## Scope / Guardrails
- [ ] Scope limited to `packages/cluster-mesh/src/workstation/enrolment-client/durable-workspace-id.ts`, `packages/cluster-mesh/src/workstation/enrolment-client/workspace-binding.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/identity/workspace-id.ts`, `packages/cluster-mesh/src/workstation/local/h2a/runtime/onboarding-core.ts` and the tests listed under Allowed Paths.
- [ ] No migration in `api/drizzle/*.sql`.
- [ ] Make-only workflow, no direct Docker commands.
- [ ] Root workspace `~/src/sentropic` reserved for user dev/UAT (`ENV=dev`) and left untouched except the report under `.tmp/root-identity/`.
- [ ] Branch development in isolated worktree `tmp/pages-mcp` on branch `fix/rewritten-root-identity`.
- [ ] Automated test campaigns on `ENV=test-fix-rewritten-root-identity`, never on `ENV=dev`.
- [ ] In every `make` command, `ENV=test-fix-rewritten-root-identity` passed as the last argument.
- [ ] All new text in English.
- [ ] No package version change in this branch (another branch carries it).

## Branch Scope Boundaries (MANDATORY)
- [ ] **Allowed Paths (implementation scope)**:
  - [ ] `BRANCH.md`
  - [ ] `packages/cluster-mesh/src/workstation/enrolment-client/durable-workspace-id.ts`
  - [ ] `packages/cluster-mesh/src/workstation/enrolment-client/workspace-binding.ts`
  - [ ] `packages/cluster-mesh/src/workstation/local/h2a/runtime/identity/workspace-id.ts`
  - [ ] `packages/cluster-mesh/src/workstation/local/h2a/runtime/onboarding-core.ts`
  - [ ] `packages/cluster-mesh/tests/workstation/auth/workspace-binding.test.ts`
  - [ ] `packages/cluster-mesh/tests/workstation/conductor-view.spec.ts`
  - [ ] `packages/cluster-mesh/tests/workstation/rewritten-root-identity.test.ts`
  - [ ] `packages/cluster-mesh/tests/workstation/fixtures/rewritten-root-identity.json`
- [ ] **Forbidden Paths (must not change in this branch)**:
  - [ ] `Makefile`
  - [ ] `docker-compose*.yml`
  - [ ] `.cursor/rules/**`
  - [ ] `.track/**`
  - [ ] `packages/*/package.json`
  - [ ] `api/src/**`
- [ ] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [ ] `.github/workflows/**`
  - [ ] `api/drizzle/*.sql` (max 1 file)
- [ ] **Exception process**:
  - [ ] Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - [ ] Include reason, impact, and rollback strategy.

## Feedback Loop
- [ ] No exception requested.

## Orchestration Mode (AI-selected)
- [ ] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] Rationale: one identity rule shared by three computations in one package, single final test cycle.

## UAT Management (in orchestration context)
- [ ] **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- [ ] No UI surface changes; no UAT checkpoint.

## Plan / Todo (lot-based)
- [ ] **Lot 0 — Baseline and constraints**
  - [x] Read `rules/MASTER.md` and the owner order.
  - [x] Confirm worktree `tmp/pages-mcp` on branch `fix/rewritten-root-identity` at `6dd4c266ba`, clean.
  - [x] Verify the `git log` rule output on real repositories with a plain node probe under `.tmp/root-identity/`.
  - [ ] Confirm scope and guardrails, and declare `BRxx-EXn` exceptions if needed.
- [ ] **Lot 1 — Rewritten-root identity rule**
  - [ ] Add the fixture `packages/cluster-mesh/tests/workstation/fixtures/rewritten-root-identity.json` (expected ids and raw outputs).
  - [ ] Add `packages/cluster-mesh/tests/workstation/rewritten-root-identity.test.ts` (real git repositories in a temporary folder inside the test directory).
  - [ ] Add one pure parser of the rule output in `packages/cluster-mesh/src/workstation/enrolment-client/durable-workspace-id.ts`.
  - [ ] Apply the rule in `packages/cluster-mesh/src/workstation/enrolment-client/workspace-binding.ts`.
  - [ ] Apply the rule in `packages/cluster-mesh/src/workstation/local/h2a/runtime/identity/workspace-id.ts` (sync and async, header comment).
  - [ ] Apply the same rule in `packages/cluster-mesh/src/workstation/local/h2a/runtime/onboarding-core.ts` (local repo binding identities).
  - [ ] Update the fake git runner in `packages/cluster-mesh/tests/workstation/auth/workspace-binding.test.ts`.
  - [ ] Update the expected git call sequence in `packages/cluster-mesh/tests/workstation/conductor-view.spec.ts`.
  - [ ] Lot gate:
    - [ ] `make typecheck-cluster-mesh ENV=test-fix-rewritten-root-identity`
    - [ ] `make lint-cluster-mesh ENV=test-fix-rewritten-root-identity`
    - [ ] `make test-cluster-mesh ENV=test-fix-rewritten-root-identity`
- [ ] **Lot N — Final validation**
  - [ ] Typecheck and lint for `packages/cluster-mesh`.
  - [ ] Scoped tests for the touched workstation suites.
  - [ ] No package version bump in this branch (carried by another branch).
  - [ ] Final gate: create/update PR from `BRANCH.md`, verify branch CI, then (UAT + CI `OK`) commit removal of `BRANCH.md`, push, and merge.
