# Feature: Workstation memory in one local service (memory lane A5, integration and release)

## Objective
Assemble the five memory lanes of `@sentropic/cluster-mesh` into one working local service, `sentropic-mesh`: the CLIs of one workstation record the owner's words and receive a recall at session start. Prove it end to end and release it on npm from one PR.

## Scope / Guardrails
- Scope limited to `packages/cluster-mesh` and the root lockfile. No API, UI or E2E change, no migration under `api/drizzle/*.sql`.
- Files of another lane are taken by merge and never rewritten here.
- Synthetic data only: no real folder is enrolled, no real CLI configuration is changed, the service never starts on the owner's account.
- Make-only workflow, no direct Docker commands, no Python; one cold-workspace run at a time on the workstation, each with a time limit.
- `API_PORT=8774 UI_PORT=5174 MAILDEV_UI_PORT=1074`, reserved and unused: no compose service is started.
- `ENV=test-memory-host` is the last argument of every `make` command; never `ENV=dev`.
- Baseline `origin/main` `24a4c1ac2`, then main merged at `e6819a744` and `1abc568cd`. No force-push, no attribution trailer. All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `package-lock.json`
  - `packages/cluster-mesh/**`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `packages/cluster-mesh/src/workstation/local/h2a/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `packages/remote/package.json` (`BRMEM5-EX1`, one line)
  - `packages/remote/Makefile`, `packages/remote/equivalence.json`, `packages/remote/tests/pages-data-copy-*.test.ts`, `packages/remote/tests/fixtures/pages-copy.ts` (`BRMEM5-EX4`)
  - `apps/joint/tests/image/traffic.test.ts` (`BRMEM5-EX5`)
- **Exception process**:
  - Declare exception ID `BRMEM5-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- `BRMEM5-EX1` `acknowledge` (approved by the conductor on 21/12, version 0.47.0): `config.clusterMeshCandidate` in `packages/remote/package.json` must equal the version of `packages/cluster-mesh`, checked by `packages/remote/Makefile` and `packages/remote/scripts/verify-packed-consumer.mjs`. Impact: the Remote gates may run on this PR. Rollback: revert the line.
- `BRMEM5-EX2` `refuse` (by the conductor on 21/12): a second Node image for the packed test. The packed test on the frozen Node 24.21.0 image is dropped too. Node 24.18.0 is checked on the workstation instead, before the first enrolment (`packages/cluster-mesh/docs/memory-workstation.md`).
- `BRMEM5-EX3` `closed` (approved by the conductor on 21/12, withdrawn on 22/12): an `if` on the CI step `Qualify the isolated package lane`, so that a red Node step does not hide the memory suites. Withdrawn: `scripts/ci/publishable-ci-wiring.test.mjs` refuses it, this release does not need it, and two CI guards would have to change. `ci.yml` and `scripts/ci/` are those of main.
- `BRMEM5-EX4` `acknowledge` (ordered by the conductor on 22/12): cherry-pick of `e937162aa` from `fix/copy-suite-split`, which splits the Pages copy suite of `packages/remote` into three files. Reason: the file was cut at its 60 s limit in CI (`validate-remote` on `1f5b87a04`, 38 passed, 0 failed); the green run on main took 57.6 s. Impact: tests only; the same 41 passes are required, the limit per file stays 60 s, and the call runner of the suite polls every 0.02 s instead of 0.1 s. Rollback: revert the commit.
- `BRMEM5-EX5` `acknowledge` (ordered by the conductor on 22/12): cherry-pick of `127f0f6aa` from `fix/joint-traffic-leak-check`. Reason: `validate-joint` failed twice on `1f5b87a04`, because the test took one busier connection (9 instead of 8) for a leak; main has the same defect. Impact: test only; it now looks for connections that stay unused, with one left open on purpose as a control, and the limit of 17 stays. Rollback: revert the commit.
- `attention`: main carries 0.45.1; #1311 claims 0.46.0. The conductor confirms at merge time that 0.47.0 is still the next free version.

- `acknowledge`: the approved heads of A1 and A3+A4 did not compile together (`writePrivateFile`, CI on `ef88cc5ba`). On the decision of the conductor, this branch gives back the optional `replaceable` in `src/memory-host/paths.ts` (A1), for the session note only, with `tests/memory-host/paths-sync.spec.ts`.

## AI Flaky tests
- N-A: no test calls a model.

## Orchestration Mode (AI-selected)
- [ ] **Mono-branch + cherry-pick**
- [x] **Multi-branch**
- Rationale: five lanes were built in parallel, each with its own review; this branch merges them and carries the only PR.

## UAT Management (in orchestration context)
- No UAT on the lanes. The owner acceptance runs on the published package: two CLIs and one restart first, then the five CLIs.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the rules, the plan and the sources of the five lanes.
  - [x] Confirm the clone, the branch, the ENV, the free ports and the make targets.
- [ ] **Lot 1 — Memory process and end-to-end test**
  - [x] New `packages/cluster-mesh/src/memory-host/module-main.ts`: listen, open the journal, say ready; end when the store is lost.
  - [x] `packages/cluster-mesh/src/memory-host/cli.ts`: the `recall` command.
  - [x] `packages/cluster-mesh/src/workstation/local/cli.ts`: `runMemory` sends `hook` straight to its module and mounts every memory command.
  - [ ] New `packages/cluster-mesh/tests/memory-host/local-service.spec.ts` and `installed-service.ts`, eight cases with real processes (the eighth: a stop while the journal opens), plus the hook with the service stopped.
  - [ ] Lot gate:
    - [ ] `make typecheck-cluster-mesh ENV=test-memory-host`
    - [ ] `make lint-cluster-mesh ENV=test-memory-host`
    - [ ] `make test-cluster-mesh SCOPE=tests/memory-host/local-service.spec.ts ENV=test-memory-host`
    - [ ] API, UI and E2E tests: N-A.
- [x] **Lot 2 — Merge of the lanes**, at their approved heads
  - [x] A6 `feat/memory-sqlite-rows`, approved head `4f3e80627`
  - [x] S1 `feat/mesh-local-service`, approved head `7465ed09c`
  - [x] A1 `feat/memory-host-core`, approved head `915fc174f`
  - [x] A2 `feat/memory-host-recall`, approved head `108321ba3`
  - [x] A3 and A4 `feat/memory-host-hooks`, approved head `886a6c346`
- [ ] **Lot 3 — Release**
  - [x] `package.json`: command `cluster-mesh`, published files, version 0.47.0; root `package-lock.json`.
  - [x] `CHANGELOG.md`, `src/memory/host-entry.ts`, `src/modules/catalog.ts`.
  - [ ] Updated tests: `tests/workstation/package-surface.spec.ts`, `tests/modules/registry.spec.ts`, `tests/packaging/memory-service.spec.ts`, `tests/packaging/fixtures/selected/{package.json,package-lock.json}`.
  - [ ] Lot gate:
    - [ ] `make test-cluster-mesh SCOPE=tests/memory-host ENV=test-memory-host`
    - [ ] `make test-cluster-mesh ENV=test-memory-host`
    - [ ] `make -f packages/cluster-mesh/packaging.mk test-lazy-package ENV=test-memory-host`
    - [ ] `make pack-cluster-mesh ENV=test-memory-host`
    - [ ] `make check-no-python ENV=test-memory-host`
    - [ ] `make scope-check ENV=test-memory-host`
    - [ ] The packed package installed on Node 24.18.0, where `cluster-mesh doctor` answers: on the workstation, before the first enrolment. CI covers the packed package on Node 26 and the service tests on 22 and 24.15. Node 24.21.0, the version of the frozen image: not covered.
- [ ] **Lot 4 — Final validation**
  - [ ] Draft PR with this file as its text; every CI job green.
  - [ ] Favourable review of the PR by another model family.
  - [ ] `make down-volumes ENV=test-memory-host`
  - [ ] Once CI and the review are both `OK`, commit the removal of `BRANCH.md`; the conductor merges and CI publishes.
- [ ] **Lot 5 — Owner acceptance on the published package**
  - [ ] Enrol the workspace in a terminal, attach the CLIs, start the service: `doctor` and `memory doctor` are green.
  - [ ] Record a request in Claude Code, restart the service, read it in Muse with the same position.
  - [ ] Repeat with codex, Vibe and agy, then after `/compact`.
  - [ ] Refusals: a folder that is not enrolled, a revoked CLI, a fake token, a stopped service.
