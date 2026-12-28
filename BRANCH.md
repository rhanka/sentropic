# Feature: Refuse share changes an older Remote agent cannot read (S1)

## Objective
- [x] Build row S1 of `.tmp/share-all/SPEC.md` section 7 only (SPEC section 2): `on` and `autostart` refuse before any write while an older agent runs; `off <session>` stops every shared session instead (next line).
- [x] Owner decision of 28/12 (S1B): `off <session>` under an older agent stops every shared session instead of refusing; `on` and `autostart` stay refused.
- [x] Repository identity hardened (S1B Part C): pinned trailer separator and `--encoding=UTF-8`, SHA-256 root ids kept whole, and a root commit whose message ends with exactly one `Rewritten-From: <old commit id>` line counts as the old id after a rewrite.
- [x] Bump `@sentropic/cluster-mesh` from 0.55.9 to 0.55.10 with its changelog entry.

## Scope / Guardrails
- [x] Scope limited to the Allowed Paths below, in worktree `tmp/mesh-levels` on branch `fix/remote-outdated-agent`.
- [x] No migration in `api/drizzle/*.sql`.
- [x] Make-only workflow, no direct Docker commands.
- [x] Root workspace `~/src/sentropic` reserved for user dev/UAT (`ENV=dev`) and left untouched.
- [x] Branch development in isolated worktree `tmp/mesh-levels`.
- [x] Automated test campaigns on `ENV=test-remote-outdated-agent`, never on `ENV=dev`.
- [x] In every `make` command, `ENV=test-remote-outdated-agent` passed as the last argument.
- [x] All new text in English.
- [x] No S2 to S7 content (no `on --all`, no `off --all` verb) in this branch.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `api/package-lock.json`
  - [x] `package-lock.json`
  - [x] `packages/cluster-mesh/**`
  - [x] `packages/llm-mesh/CHANGELOG.md`
  - [x] `packages/remote/package.json`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `.track/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `.github/workflows/**`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop.

## Feedback Loop
- [x] `share-revocation.ts` joins the SPEC S1 file list for one reason only: the `agent-outdated` reason must propagate through `ShareRevocationResult`; impact: one union member; rollback: drop the reason and the service race branch. (S1B: the race branch now stops every share instead of refusing.)
- [x] `BR1410-EX1`: `.github/workflows/ci.yml` (one page size, 100 to 30) and its guard in `scripts/ci/ci-expected-results.test.mjs`; reason: GitHub answers 502 on the larger page of a re-run and blocked the server image on 28/12; impact: more, smaller reads; rollback: revert the commit.
- [x] `BR1410-EX2`: `.github/workflows/no-coauthor-trailer.yml` (commit id of the shared check); reason: the h2a history was rewritten, the old id no longer starts the check; the file is byte-identical at both ids; rollback: revert the commit.
- [x] `BR1410-EX3`: `packages/pages/package.json`, its lock and `tests/comments-dependencies.test.ts`; reason: comment lists answered 503 on preproduction, and cluster-mesh 0.55.9 reads them with a fixed number of statements; impact: no comments migration differs from 0.45.0; rollback: revert the commit.

## AI Flaky tests
- [x] No model call in this branch.
- [x] Never amend tests with additive timeouts.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [x] Rationale: one small safety commit (S1) ships alone before S2 to S7.

## UAT Management (in orchestration context)
- [x] **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- [x] No UI surface; the workstation switch itself (SPEC section 6) stays a manual owner step after release.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and constraints**
  - [x] Read `rules/MASTER.md` and SPEC section 2 plus row S1.
  - [x] Confirm worktree `tmp/mesh-levels` on branch `fix/remote-outdated-agent` at `6dd4c266ba`, clean.
  - [x] Confirm scope and guardrails.
- [x] **Lot 1 — Tests first**
  - [x] New `packages/cluster-mesh/tests/workstation/agent-reads.spec.ts`: older-agent recognition, store guards, `bindResumedShares`, service `on`/`off`, `autostart`, `down`.
  - [x] Run the Lot 1 tests: `agent-reads` 21/21 passed (`.tmp/remote-off/t-agent-reads.spec.ts.log`).
- [x] **Lot 2 — S1 implementation**
  - [x] `runner-lock.ts`: `SHARE_FILE_VERSION = 5`, `reads` on the published record, `outdatedAgent`, refusal texts.
  - [x] `share-allowlist.ts`: second check under the write lock in `setShareOptIn`, `clearShareOptIn`, `bindResumedShares`; `revokeAllShareOptIns` unguarded.
  - [x] `service.ts`: first check in `remoteOn` and in `remoteOff` (single off-decision place).
  - [x] `auto-start.ts`: refusal before the switch is saved.
  - [x] Fixtures: lock-owner keys in `local-h2a-remote-runner-lock-reclaim.spec.ts`, hand locks in `auto-module.spec.ts` gain `reads: 5`.
- [x] **Lot 3 — Release 0.55.10**
  - [x] Bump every tracked 0.55.9 place (manifests, locks, gemini extension, host entry, packaging fixture, version tests, `packages/remote` candidate).
  - [x] Add the `## 0.55.10` changelog entry.
- [ ] **Lot 5 — Privacy corrections (remote-off causes C1–C4)**
  - [x] C1 tests: coalesced timer (`catalogue-list.spec.ts`), credit-held list and paused snapshot (`link.spec.ts`).
  - [x] C2 test: key withdrawn during its log flush refuses instead of typing (`catalogue-list.spec.ts`).
  - [x] C3 test: withdrawal notice with zero fsyncs (`terminal-authority.spec.ts`).
  - [x] C4 tests: bridge recheck notice and trunk recheck before the disabled cut (`terminal-authority.spec.ts`).
  - [x] C1 implementation: catalogue recheck at publish and flush; pump recheck before each send; contract finishes a started list without the withdrawn row.
  - [x] C2 implementation: key log reserved before the last share and authority checks; a refused key settles as `refused`.
  - [x] C3 implementation: unlocked withdrawal read in the share gate; an allowed effect still takes the lock. `locks.ts` unchanged.
  - [x] C4 implementation: bridge `closeWithdrawnChannels`, called before both disabled cuts.
  - [x] One changelog line per correction under `## 0.55.10`.
  - [x] Run the Lot 5 tests and gates: `catalogue-list` 133/133 and `trunk-contract` 5/5 passed (logs in `.tmp/remote-off/`), `link` 7/7 and `terminal-authority` 18/18 passed after the FIX3 corrections (`.tmp/remote-off/FIX3-REPORT.md`); lint 0 errors / 7 warnings (logs).
- [ ] **Lot 6 — S1B: owner decision, review gaps, repository identity**
  - [x] Part A tests first, then code: `off` under an older agent writes a literal `{version: 1, entries: []}`, signals all, waits for the exact-seq ack; `stoppedAll`/`stoppedCount` and a plain message on the result; latch closed without an ack, open with one; MCP handler returns the flag without reaching the runner.
  - [x] `autostart` refusal thrown as a plain `Error` with its own first line.
  - [x] Part B verified in code and gaps fixed: `agent-outdated` typed in every result type, `bindResumedShares` returns `UNCHECKED_SHARES` before any write, `reads` accepted only as a safe integer ≥ 1, existence/death/`reads` judged from one lock read (only `ENOENT` means no agent).
  - [x] Part C: `-c trailer.separators=:` before `log` at both root-commit read sites; 64-hex own ids kept whole and accepted as `Rewritten-From:` values; fixture SHA-256 cases and a real hostile-config repository test.
  - [x] Changelog `## 0.55.10` updated.
  - [x] Run the Lot 6 tests: `agent-reads` 21/21 and `rewritten-root-identity` 21/21 passed (logs in `.tmp/remote-off/`).
- [ ] **Lot 4 — Final validation (not run in the authoring session)**
  - [x] `make test-cluster-mesh SCOPE=tests/workstation/agent-reads.spec.ts ENV=test-remote-outdated-agent` — 21/21 passed (`.tmp/remote-off/t-agent-reads.spec.ts.log`).
  - [ ] `make test-cluster-mesh SCOPE=tests/workstation ENV=test-remote-outdated-agent`
  - [ ] `make test-cluster-mesh SCOPE=tests/modules/registry.spec.ts ENV=test-remote-outdated-agent`
  - [ ] `make typecheck-cluster-mesh ENV=test-remote-outdated-agent` — run again after the last corrections.
  - [x] `make lint-cluster-mesh ENV=test-remote-outdated-agent` — 0 errors, 7 warnings (`.tmp/remote-off/t-lint-cluster-mesh.log`).
  - [ ] `make test-cluster-mesh ENV=test-remote-outdated-agent`
  - [ ] `make scope-check ENV=test-remote-outdated-agent`
