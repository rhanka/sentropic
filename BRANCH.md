# Feature: L7b-C /code-git closed namespace contract

## Objective
Land the `/code-git` closed namespace contract (N/N-1 negotiation, R-C fixture manifest and digest) on `feat/live-l7b-c-code-git`, stacked on `feat/live-gl3-l3a-live-modules` (PR #1231), and close the round-1 and round-2 review findings without changing published exports.

## Scope / Guardrails
- Scope limited to the Allowed Paths below; `Makefile` only under BR25-EX1.
- Make-only workflow, no direct Docker/npm/Python commands.
- Automated tests run on dedicated `ENV=test-live-l7bc` with `API_PORT=9141 UI_PORT=5341 MAILDEV_UI_PORT=1141`; `ENV` is the last make argument.
- Never `ENV=dev`, never `make clean-all`.
- All new text in English; commits conventional, selective staging, under 150 lines, no attribution trailer.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `package-lock.json`
  - `packages/contracts/src/cluster-mesh-namespace.ts`
  - `packages/contracts/package.json`
  - `packages/contracts/scripts/verify-dist.mjs`
  - `packages/cluster-mesh/tests/namespace-module-contract.spec.ts`
  - `tmp/L7BC-FIX2-REPORT.md`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `packages/cluster-mesh/src/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `Makefile`
- Exception process:
  - Declare exception ID `BR25-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- `BR25-EX1` — `Makefile`, commit `be3241a5` (`build-contracts` calling `verify:dist`):
  - Reason: round-1 finding 4 needed the built contracts `dist` digest/version verified on the build path that `pack-contracts` depends on; the one-line change appends `npm run verify:dist` to the existing `build-contracts` recipe.
  - Impact: every `build-contracts` (hence `pack-contracts`) now fails on fixture-digest or manifest-version drift; no other target changes.
  - Rollback: remove the `&& npm run verify:dist` suffix (one line); this reopens round-1 finding 4, so rollback only with a replacement build-path verifier.
  - Recorded retroactively in this fix2 round: `be3241a5` predates this file, which the prior lane never committed.
- `acknowledge` — contributor commits `40600237` (`wip(contracts):`, 469 insertions) and `efe1a48f` (611 insertions) remain un-squashed: the conductor briefs forbid rewriting existing history, so a waiver for the un-squashed base commits is recorded here instead of a squash; all fix-round commits are conventional, under 150 lines, with no attribution trailer.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: single stacked branch on `feat/live-gl3-l3a-live-modules`, PR #1231.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verified `git branch --show-current` prints `feat/live-l7b-c-code-git`.
  - [x] Confirmed make-only style with all ports and `ENV=test-live-l7bc` last.
  - [x] Declared scope boundaries and `BR25-EX1` for the `Makefile` edit.
- [x] **Lot 1 — L7b-C `/code-git` contract**
  - [x] Closed namespace tuple, N/N-1 negotiation, R-C fixtures, manifest and pinned digest.
- [x] **Lot 2 — Round-1 review fixes**
  - [x] Empty advertised default, unknown advertised rejection, dist verification on build/pack.
- [x] **Lot 3 — Round-2 review fixes (fix2)**
  - [x] Reject invalid advertised `/code-git` tokens (`''`, `'__proto__'`, `'constructor'`, `'prototype'`, non-strings) with `unsupported_capability`; fixture and digest updated.
  - [x] `make scope-check` — `PASS C2 (sentropic)` for staged `BRANCH.md` and for staged `Makefile` under `BR25-EX1` (probe reverted, not committed); full output in `tmp/L7BC-FIX2-REPORT.md`.
  - [x] Bump affected `packages/contracts/package.json` version for `src/**` changes (already `0.3.1` for this branch, unpublished).
