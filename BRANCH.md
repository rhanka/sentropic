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
- Baseline `origin/main` `24a4c1ac2`, then main merged at `e6819a744`. No force-push, no attribution trailer. All new text in English.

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
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRMEM5-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- `BRMEM5-EX1` `acknowledge` (approved by the conductor on 21/12, version 0.47.0): `config.clusterMeshCandidate` in `packages/remote/package.json` must equal the version of `packages/cluster-mesh`, checked by `packages/remote/Makefile` and `packages/remote/scripts/verify-packed-consumer.mjs`. Impact: the Remote gates may run on this PR. Rollback: revert the line.
- `attention`: the version is shared with #1311, which claims 0.46.0. The branch merged second changes its number.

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
- [ ] **Lot 2 — Merge of the lanes** (heads assembled early to find misfits; a box is checked when the approved head is merged)
  - [ ] A6 `feat/memory-sqlite-rows`, assembled at `19b18828f`
  - [ ] S1 `feat/mesh-local-service`, assembled at `ec976de14`
  - [ ] A1 `feat/memory-host-core`, assembled at `579264450`
  - [ ] A2 `feat/memory-host-recall`, assembled at `625cca6fd`
  - [ ] A3 and A4 `feat/memory-host-hooks`, assembled at `430a836ec`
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
    - [ ] The packed package installed on Node 24.18.0, where `cluster-mesh doctor` answers: `make -f packages/cluster-mesh/packaging.mk test-lazy-package LLM_MESH_NODE_IMAGE=<node 24.18.0 image> ENV=test-memory-host`. No CI job installs the package on that version.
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
