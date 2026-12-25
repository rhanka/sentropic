# Feature: Remote automatic return (`feat/workstation-auto-start-0530`)

## Objective
- [ ] When the owner turns it on, Remote comes back by itself after a restart or an outage with only the shares still granted; it is off by default, and a local stop, a revocation or the hard expiry cancels it.

## Scope / Guardrails
- Scope limited to the Remote agent and local service of `packages/cluster-mesh` and their tests.
- No database migration.
- Make-only workflow, no direct Docker commands.
- The root workspace is reserved for user dev/UAT (`ENV=dev`) and must remain stable.
- Branch development happens in the isolated worktree `tmp/cm-autostart-pr`.
- Automated test campaigns run on dedicated environments, never on root `dev`.
- UAT qualification must be commit-identical to the branch under qualification.
- In every `make` command, `ENV=<env>` is passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/README.md`
  - `packages/cluster-mesh/src/workstation/consent/stop-state.ts`
  - `packages/cluster-mesh/src/workstation/link/pairing-renewal.ts`
  - `packages/cluster-mesh/src/workstation/local/cli.ts`
  - `packages/cluster-mesh/src/workstation/local/control.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/auto-pairing.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/auto-start.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/cli-up-runner.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/conversation-consent.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/legacy-pairing.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/resume-shares.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/runner-detached.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/runner-worker.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/service.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/serving-state.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/share-allowlist.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/status.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/trunk-client.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/remote-agent/up-runner.ts`
  - `packages/cluster-mesh/src/workstation/local/module-process.ts`
  - `packages/cluster-mesh/src/workstation/local/remote-module.ts`
  - `packages/cluster-mesh/src/workstation/local/remote-setting.ts`
  - `packages/cluster-mesh/src/workstation/local/service.ts`
  - `packages/cluster-mesh/tests/workstation/auto-migration.spec.ts`
  - `packages/cluster-mesh/tests/workstation/auto-module.spec.ts`
  - `packages/cluster-mesh/tests/workstation/auto-move.spec.ts`
  - `packages/cluster-mesh/tests/workstation/auto-resume.spec.ts`
  - `packages/cluster-mesh/tests/workstation/auto-start.spec.ts`
  - `packages/cluster-mesh/tests/workstation/auto-termination.spec.ts`
  - `packages/cluster-mesh/tests/workstation/auto-worker.spec.ts`
  - `packages/cluster-mesh/tests/workstation/fixtures/auto-resume.ts`
  - `packages/cluster-mesh/tests/workstation/fixtures/auto-start.ts`
  - `packages/cluster-mesh/tests/workstation/fixtures/query-site.ts`
  - `packages/cluster-mesh/tests/workstation/link-holdoff.spec.ts`
  - `packages/cluster-mesh/tests/workstation/link.spec.ts`
  - `packages/cluster-mesh/tests/workstation/local-control.spec.ts`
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
- [ ] `attention`: the branch is stacked on `integ/cluster-mesh-0520`, which is not on `main`.
- [ ] `attention`: the h2a host still needs the two worker dispatches, and the user service needs the updated package.
- [ ] `attention`: older readers reject the new share list; upgrade the service and every reader together.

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
  - [x] Isolated worktree `tmp/cm-autostart-pr`, base `a9bfc02975`.
  - [x] Test environment `ENV=test-cm-autostart`.
  - [x] Scope boundaries declared; no `BRxx-EXn` exception needed.

- [x] **Lot 1 — Supervision, pairing and shares**
  - [x] A private switch, off by default, pinned to the chosen pairing; local activation needs a confirmation and a qualified clock.
  - [x] The user service supervises the worker, and `disable remote` stops it.
  - [x] A share moves to a new terminal only after its unique conversation owner is verified twice; withdrawals stay in force.
  - [x] Old grants migrate with one command only when their site is proven, and are refused otherwise.
  - [x] Worker entry points, README, specs and fixtures with fakes.
  - [x] Lot gate:
    - [x] On the original work over `0f7611dd32`: `auto-` specs 107/107 in container, neighbouring specs 349 passed.

- [ ] **Lot 2 — Review**
  - [x] Mistral review: `REQUEST CHANGES`.
  - [x] M4: the share list keeps its format while a withdrawal remains, and revoking every grant keeps the withdrawals.
  - [x] m4: the drain latches before cancellation.
  - [x] m5: activation keeps a second private copy of the stop paths.
  - [x] m6: the README warns that older readers may show `shares=0`.
  - [x] Second Mistral review: `REQUEST CHANGES` on M5 only (a failed latch write in the drain), corrected.
  - [x] Third Mistral review of M5 and of the stop on a slow disk: `APPROVE WITH CHANGES`, its Defect 1 (a stop during an interactive `up`) corrected.
  - [x] On the final tree, in container: `auto-` 112 passed, `local-h2a-remote` 37 passed and 1 skipped, `local-control` 12 passed, last write 3 runs of 4 passed.

- [ ] **Lot N-2 UAT**
  - [ ] Not applicable: no web app, Chrome plugin or VSCode plugin change.

- [ ] **Lot N-1 — Docs consolidation**
  - [x] README documents automatic return.
  - [ ] Release note for this change.

- [ ] **Lot N — Final validation**
  - [x] Typecheck & lint.
  - [ ] Version number.
  - [ ] Real trial in the lab.
  - [ ] Final gate step 1: create/update PR using this `BRANCH.md` text as PR body.
  - [ ] Final gate step 2: run/verify branch CI on that PR and resolve remaining blockers.
  - [ ] Final gate step 3: once CI is `OK` and publication is approved by the owner, commit removal of `BRANCH.md`, push, and merge.
