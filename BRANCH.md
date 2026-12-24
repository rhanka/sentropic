# Feature: Inbox notification scan with damaged alias rows (`fix/inbox-scan-malformed-alias`)

## Objective
- [ ] A damaged row in the alias log of a workstation no longer stops inbox notifications, and scan, read and pop agree on the owner of a legacy inbox.

## Scope / Guardrails
- [x] Scope limited to the alias reading and the inbox scan of `packages/cluster-mesh`, their regression spec and the `0.48.5` release lines.
- [x] Base `9b5c28451d`; its package tree is the one published as `0.48.3`. `0.48.4` is taken by `24be2dcbfe`.
- [x] No migration, no route, no new runtime dependency.
- [x] No repair of alias rows and no access to a live store.
- [x] Make-only workflow; `ENV=test-cm-inbox-scan` as the last argument.
- [x] All new text in English; no attribution trailer; no force-push.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/**`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
  - `api/**`, `ui/**`, `apps/**` and `packages/remote/**`, except under an exception
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `package-lock.json`
  - `api/package-lock.json`
  - `packages/remote/package.json`
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRIS-EXn` in `## Feedback Loop` before touching any conditional or forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- [x] `BRIS-FL1` — `acknowledge`: `0.48.5` is mirrored in `src/memory/host-entry.ts`, `tests/workstation/package-surface.spec.ts`, `tests/packaging/fixtures/selected/`, `package-lock.json`, `api/package-lock.json` and `packages/remote/package.json`.
- [x] `BRIS-EX1` — `attention`: `package-lock.json`, `api/package-lock.json`, `packages/remote/package.json`. Reason: a version of cluster-mesh is written there; versions only. Impact: none on behaviour. Rollback: revert the commit.
- [ ] `BRIS-FL2` — `attention`: an alias index built by `0.48.3` is ignored until it is rebuilt; a running `0.48.3` process keeps its own reader.
- [ ] `BRIS-FL3` — `attention`: an unreadable first claim still lets the next valid claimant inherit the inbox, as in `0.48.3`.
- [x] `BRIS-FL4` — `acknowledge`: Mistral reviewed the last correction (old alias indexes) by reading; no correction requested.
- [ ] `BRIS-FL6` — `attention` (rule of installation): do not leave `0.48.3` and `0.48.5` programs on one store longer than needed; reopen the sessions after the install. With both on one store, one legacy inbox can in principle go to two sessions; the review found no such case in the real store as it was described.
- [ ] `BRIS-FL5` — `attention` (by reading): the three test commits and the decoder commit that follows them are red, as tests come before their code.

## AI Flaky tests
- [x] N-A: no AI provider in the tests of this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [x] Rationale: one correction, one test cycle.

## UAT Management (in orchestration context)
- [x] N-A: no UI change; synthetic notification poller and dispatcher only.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Isolated worktree `tmp/cm-inbox-scan` from `9b5c28451d`.
  - [x] Failures reproduced on the base with tests first (author run).
- [x] **Lot 1 — One reading of the alias log**
  - [x] Strip leading NUL bytes only; require `instance`, `legacyInstance` and `at`; the earliest claim wins.
  - [x] Scan one stable alias revision, count the skipped rows and refuse on an uncertain read.
- [x] **Lot 2 — Old alias indexes**
  - [x] An unmarked alias index falls back to the full log until it is rebuilt.
- [x] **Lot 3 — Release `0.48.5`**
  - [x] Package version and changelog.
  - [x] Other mirrors of the version (`BRIS-FL1`, `BRIS-EX1`).
- [x] **Lot N-2 — UAT**
  - [x] N-A.
- [x] **Lot N-1 — Docs consolidation**
  - [x] N-A: no `spec/BRANCH_SPEC_EVOL.md` in this branch.
- [ ] **Lot N — Final validation**
  - [x] Author run on the sources before the commits: `local-h2a-inbox-scan.spec.ts` 28/28, strict types and lint.
  - [x] Run after the version mirrors: `package-surface.spec.ts` 4/4, `local-h2a-inbox-scan.spec.ts` 28/28.
  - [x] Mistral's review of the last correction (`BRIS-FL4`).
  - [ ] CI: `memory-service.spec.ts`, which needs a packed package (3 tests skipped locally).
  - [ ] CI: `h2a-registry-entry.spec.ts`, which needs `@sentropic/mcp-platform` (not resolvable locally).
  - [ ] Typecheck and lint through `make`.
  - [ ] PR with this file as body.
  - [ ] Branch CI green.
  - [ ] Remove `BRANCH.md` before merge.
