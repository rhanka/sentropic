# Feature: RM-C — cluster-mesh trunk protocol v1 wire, schemas and vectors

## Objective
Implement lot RM-C of the Remote plan: the `@sentropic/cluster-mesh/trunk` wire source (record schemas §7.2 field-for-field, JCS framing at TRUNK_RECORD_MAX_BYTES = 32768, catalogue projection, credit ledger, clause 17 handshake sign/verify, clause 24 fingerprints, clause 25 refresh PoP signing parity, §7.7 Suites 1–7 vectors), increment by increment, each RED first.

## Scope / Guardrails
- Scope limited to lot RM-C of the Remote plan (spec frozen at `spec/SPEC_EVOL_REMOTE_FASTLANE.md` on `origin/main`; conductor copy read at `.tmp/remote-fastlane-spec.md`, not edited).
- Make-only workflow, no direct Docker commands; tests run via `make test-cluster-mesh SCOPE=<test> ENV=test-remote` (never `ENV=dev`).
- No push from this branch; the conductor owns merge, publication sequencing and the package version bump (joint RM-C + RM-E release) — `packages/cluster-mesh/package.json` `version` must NOT be bumped here, only the `./trunk` export entry is added.
- Each increment lands as its own commit (~150 changed lines max), `git add <explicit files>` then `make commit MSG="feat(cluster-mesh): RM-C <increment>"`.
- All new text in English; no client or customer names (public repo).

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/src/trunk/**`
  - `packages/cluster-mesh/src/remote/**`
  - `packages/cluster-mesh/tests/remote/**`
  - `packages/cluster-mesh/package.json` (exports map `./trunk` entry only, no version bump)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
  - `spec/**` (frozen specification)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file) — not used
  - `.github/workflows/**` — not used
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop`.

## Feedback Loop
- `attention`: conductor launched RM-C without a worktree BRANCH.md; `make scope-check` requires one per the mandatory branch discipline, so this file was created from `plan/BRANCH_TEMPLATE.md` with the RM-C launch-packet scope. Impact: none on code; rollback: conductor may replace it with the conductor-owned plan file.

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Non-systematic means at least one success on the same commit and same command.
  - Never amend tests with additive timeouts.
  - If flaky, analyze impact vs `main`: if unrelated, accept and record command + failing test file + signature in `BRANCH.md`; if related, treat as blocking.
  - Capture explicit user sign-off before merge.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: single-owner lot (RM-C) inside the Remote plan; the conductor merges lot branches.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify branch with `harness check branch` (PASS C1).
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `rules/testing.md`.
  - [x] Read the frozen spec §5.5, §6 (WET-2.2 wire clauses), §7, §10.2 RM-0/RM-C rows and the realization-increments table.
  - [x] Baseline `make test-cluster-mesh SCOPE=tests/remote ENV=test-remote` green (123 tests).
- [ ] **Lot 1 — RM-C increments (each RED first: write the named test, run it, see it fail for the expected reason, implement, rerun green, commit separately)**
  - [x] Increment 1 — codec: `tests/remote/trunk-codec.spec.ts` (max-size, byte-escaped and truncated binary frames; deterministic 64-UTF-8-byte / 64-JCS-escaped-byte truncation of `name` and `workspaceLabel`)
    - [x] RED: missing trunk wire module refuses nothing (module not found).
    - [x] Green: `make test-cluster-mesh SCOPE=tests/remote/trunk-codec.spec.ts ENV=test-remote`.
  - [x] Increment 2 — record schemas §7.2 field-for-field (closed schemas, unknown fields refused) + `./trunk` subpath export with packaging test
    - [x] RED: `tests/remote/trunk-records.spec.ts` (module not found) and `tests/remote/trunk-export.spec.ts` (missing `./trunk` exports entry, missing `src/trunk/index.ts`).
    - [x] Green: `make test-cluster-mesh SCOPE=tests/remote/trunk ENV=test-remote` (22 tests, incl. codec) and `SCOPE=tests/packaging` (92 passed) after the package.json export landed.
  - [x] Increment 3 — catalogue: `tests/remote/catalogue.spec.ts` (§7.7 JCS corpus, 513-row frontier, cat.snapshot.part/end/delta with catSeq and nodeId)
    - [x] RED: `src/trunk/catalogue.js` module not found.
    - [x] Green: `make test-cluster-mesh SCOPE=tests/remote/catalogue.spec.ts ENV=test-remote` (15 tests).
  - [x] Increment 4 — credit: `tests/remote/credit.spec.ts` extension (two-node A→B zero-credit, next-ordinal, reconnect corpus)
    - [x] RED: `src/trunk/credit.js` module not found.
    - [x] Green: `make test-cluster-mesh SCOPE=tests/remote/credit.spec.ts ENV=test-remote` (10 tests).
  - [x] Increment 5 — handshake and ports: `tests/remote/state-sync.spec.ts` (clause 17 signed binding, bounded `ready`, partial and maximum state images)
    - [x] RED: `src/trunk/handshake.js` module not found (stash `rmc-inc5-20261209-024155`, scoped run exit 2).
    - [x] Green: `make test-cluster-mesh SCOPE=tests/remote/state-sync.spec.ts ENV=test-remote` (13 tests).
  - [x] Increment 6 — enrolment lifecycle wire: `tests/remote/enrolment-lifecycle-wire.spec.ts` (§7.7 Suite 7 vectors)
    - [x] RED: `src/trunk/lifecycle.js` module not found (scoped run exit 2, 0 tests).
    - [x] Green: `make test-cluster-mesh SCOPE=tests/remote/enrolment-lifecycle-wire.spec.ts ENV=test-remote` (11 tests).
  - [x] Increment 7 — terminal wire: `tests/remote/terminal-wire.spec.ts` (split UTF-8, sync replay, eviction, coalesced records)
    - [x] RED: `src/trunk/terminal.js` module not found (scoped run exit 2, 0 tests).
    - [x] Green: `make test-cluster-mesh SCOPE=tests/remote/terminal-wire.spec.ts ENV=test-remote` (15 tests).
- [ ] **Lot 2 — Final gates**
  - [ ] `make test-cluster-mesh ENV=test-remote`
  - [ ] `make typecheck-cluster-mesh ENV=test-remote`
  - [ ] `make pack-cluster-mesh ENV=test-remote`
  - [ ] `make check-no-python ENV=test-remote`
  - [ ] Final report at `.tmp/rv/remote-rm-c/REPORT.md`
