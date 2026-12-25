# Feature: One conductor seat per local clone (`fix/conductor-seat-per-clone`)

## Objective
- [ ] Two local clones of one repository each keep their own conductor seat: delegation and seat queries stay within the caller's clone.

## Scope / Guardrails
- Scope limited to the governance and MCP runtime of `packages/cluster-mesh` and its tests.
- No migration.
- Make-only workflow, no direct Docker commands.
- The root workspace is reserved for user dev/UAT (`ENV=dev`) and must remain stable.
- Branch development happens in the isolated worktree `tmp/cm-conductor-id`.
- Automated test campaigns run on dedicated environments, never on root `dev`.
- UAT qualification must be commit-identical to the branch under qualification.
- In every `make` command, `ENV=<env>` is passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/governance/conductor.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/governance/launch-check.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/governance/operator-seat-grant.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/governance/reconcile.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/governance/vibe-delegation.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/mcp/handlers.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/mcp/server.ts`
  - `packages/cluster-mesh/tests/workstation/fixtures/conductor-seat-store.ts`
  - `packages/cluster-mesh/tests/workstation/local-h2a-conductor-clones.spec.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- [x] BR05-EX1 allows `packages/cluster-mesh/src/workstation/local/h2a/runtime/onboarding-core.ts` to pass Git failure details to delegation. Existing callers retain the undefined return. Revert the optional callback and its use to roll back.
- [ ] `attention`: the branch is stacked on `integ/cluster-mesh-0520`, which is not on `main`.
- [x] Refuse delegation with a Git diagnostic when the target or its main worktree cannot be identified, including before the first commit.
- [ ] `attention`: the package version stays 0.52.0, carried by the base; decide the release number before publication.

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Non-systematic means at least one success on the same commit and same command.
  - Never amend tests with additive timeouts.
  - If flaky, analyze impact vs `main` and record command, failing test file and signature here.
  - Capture explicit user sign-off before merge.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: one package, one final test cycle.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only. No UI file changes in this branch.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Isolated worktree `tmp/cm-conductor-id`, base `fd4ed711ad`.
  - [x] Test environment `ENV=test-cm-conductor-id`.
  - [x] Scope boundaries declared; no `BRxx-EXn` exception needed.

- [x] **Lot 1 — Conductor seat per clone**
  - [x] Delegation ignores an ancestor with the same repository ID and another Git common directory.
  - [x] The target clone's main root determines its seat. Another repository's live seat or scope conflict blocks delegation even through a linked worktree.
  - [x] The conductor and CONTROL can target occupied subfolders and linked worktrees inside their clone. A stale terminal cannot authorize another clone.
  - [x] Seat reads and launch checks accept a verified subfolder of the main root; an ambiguous result launches nothing.
  - [x] A bare workspace ID resolves to the main root of the verified live caller over MCP.
  - [x] Revoke and reconcile refuse a subfolder or a linked worktree.
  - [x] 19 Linux cases in `local-h2a-conductor-clones.spec.ts`, on isolated stores and fixture Git histories.
  - [x] Lot gate:
    - [x] `make test-cluster-mesh SCOPE=tests/workstation/local-h2a-conductor-clones.spec.ts ENV=test-cm-conductor-id`: 19 passed.

- [ ] **Lot 2 — Remaining checks**
  - [x] Round 4 baseline on `2e0f46dd1c` with the expanded delegation tests in `local-h2a-conductor-clones.spec.ts` reproduced 11 failures and 29 passes.
  - [x] Round 4 passed 97 tests in `local-h2a-conductor-clones.spec.ts`, `local-h2a-vibe-launched.spec.ts`, `local-h2a-grant-reattach.spec.ts` and `local-h2a-provider-evidence.spec.ts` with isolated stores.
  - [ ] Other `cluster-mesh` specs, run by the CI.

- [ ] **Lot N-2 UAT**
  - [ ] Not applicable: no web app, Chrome plugin or VSCode plugin change.

- [ ] **Lot N-1 — Docs consolidation**
  - [ ] Release note: revoke and reconcile now refuse a subfolder or a linked worktree; give the main root, or no path.

- [ ] **Lot N — Final validation**
  - [ ] Typecheck & lint.
  - [ ] Package version and changelog for the release that carries this change.
  - [ ] Publication approved by the owner.
  - [ ] Final gate step 1: create/update PR using this `BRANCH.md` text as PR body.
  - [ ] Final gate step 2: run/verify branch CI on that PR and resolve remaining blockers.
  - [ ] Final gate step 3: once CI is `OK` and publication is approved by the owner, commit removal of `BRANCH.md`, push, and merge.
