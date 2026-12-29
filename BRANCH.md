# Feature: A page comment reaches the session that works on the page

## Objective
- [x] Add `cluster-mesh pages follow` (W1-W4, cluster-mesh 0.55.12): signed questions to Pages, one notice in the session inbox when a comment of the page owner waits.
- [x] Keep the shared contract `pages-follow-v1` unchanged; it lives outside this branch.

## Scope / Guardrails
- [x] Scope limited to the Allowed Paths below, in worktree `tmp/conductor-perf` on branch `feat/cluster-mesh-pages-follow`, on main at 0.55.11.
- [x] No migration in `api/drizzle/*.sql`.
- [x] Make-only workflow, no direct Docker commands; lock files change only through their make recipes.
- [x] Root workspace `~/src/sentropic` reserved for user dev/UAT (`ENV=dev`) and left untouched except the report under `.tmp/comment-notify/build/workstation/`.
- [x] Branch development in isolated worktree `tmp/conductor-perf`; `tmp/mesh-levels` is never touched (another builder works there).
- [x] Automated test campaigns on `ENV=test-pages-follow`, never on `ENV=dev`.
- [x] In every `make` command, `ENV=test-pages-follow` passed as the last argument.
- [x] All new text in English; page notice texts in English as the existing message.
- [x] No commit, no push, no publication in this lot: cumulative patches replayed by the conductor.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/cluster-mesh/src/workstation/pages-follow/**`
  - [x] `packages/cluster-mesh/src/workstation/local/h2a/runtime/send.ts`
  - [x] `packages/cluster-mesh/src/workstation/local/cli.ts`
  - [x] `packages/cluster-mesh/README.md`
  - [x] `packages/cluster-mesh/package.json`
  - [x] `packages/cluster-mesh/CHANGELOG.md`
  - [x] `packages/cluster-mesh/src/memory/host-entry.ts`
  - [x] `packages/cluster-mesh/assets/remote-capture/gemini/gemini-extension.json`
  - [x] `packages/cluster-mesh/tests/workstation/**`
  - [x] `packages/cluster-mesh/tests/modules/registry.spec.ts`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `tmp/mesh-levels/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `api/drizzle/*.sql` (max 1 file)
  - [x] `.github/workflows/**`
  - [x] `packages/remote/package.json` (BR01-EX1)
  - [x] `package-lock.json`, `api/package-lock.json`, `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json` (BR01-EX2, make recipes only)
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before touching the path.

## Feedback Loop
- [x] BR01-EX1: `packages/remote/package.json` `clusterMeshCandidate` moves to 0.55.12; reason: the remote manifest pins the candidate version by construction; impact: remote packaging selects the 0.55.12 candidate; rollback: restore the 0.55.11 string.
- [x] BR01-EX2: the three lock files move only through `make lock-root` and `make lock-api` (selected fixture lock through the same lock authoring), run by the conductor; reason: locks are never edited by hand; impact: version lines only; rollback: restore the prior locks.

## AI Flaky tests
- [x] No model call in this branch.
- [x] Never amend tests with additive timeouts.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [x] Rationale: one command in one package; the Pages side is built in parallel and meets it only in the contract.

## UAT Management (in orchestration context)
- [x] **Mono-branch**: UAT is performed on the integrated branch only.
- [x] No UAT checkpoint in this lot: patches are replayed and tested by the conductor.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and constraints**
  - [x] Read `rules/MASTER.md`, the contract and design sections 1 to 8.
  - [x] Confirm worktree `tmp/conductor-perf` on `feat/cluster-mesh-pages-follow` at 0.55.11.
  - [x] Confirm scope, allowed paths and exceptions above.
- [x] **Lot 1 — W1 the message**
  - [x] `exact` input and exported preparation in `send.ts`; new `notice.ts`.
  - [x] `pages-follow-notice.spec.ts`: display name, alias and `~` refused; same notice twice one file; dry run writes nothing; text word for word.
- [x] **Lot 2 — W2 the question, the loop, the real ending**
  - [x] `question.ts`: signature, request, sorting of the answers (W2a).
  - [x] `follow.ts`: clock, wait, question and write from outside; `stored` rules and every ending (W2b).
  - [x] `pages-follow-ends.spec.ts` and child fixture: ends by itself after `--once`, after the limit, within 2 s of SIGTERM during a wait and during a question (W2c).
- [ ] **Lot 3 — W3 the start checks and the command**
  - [ ] `start.ts`: every start check refuses alone, prints no key, creates no file (W3a).
  - [ ] `command.ts`, `cli.ts` routing loaded only when asked, `README.md` (W3b).
- [ ] **Lot 4 — W4 version 0.55.12**
  - [ ] `package.json`, `CHANGELOG.md`, `host-entry.ts`, gemini extension, registry and package-surface specs, selected fixture manifest, remote candidate (BR01-EX1).
  - [ ] Lock files through `make lock-root` and `make lock-api` only (BR01-EX2), run by the conductor.
- [ ] **Lot 5 — Final validation (conductor, on GitHub)**
  - [ ] `make typecheck-cluster-mesh ENV=test-pages-follow`
  - [ ] `make lint-cluster-mesh ENV=test-pages-follow`
  - [ ] `make test-cluster-mesh ENV=test-pages-follow`
  - [ ] Bumped `packages/cluster-mesh/package.json` version (0.55.12) for the changed `src/**`.
