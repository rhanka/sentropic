# Feature: RM-E — cluster-mesh node enrolment (WET-2.2 clauses 1–27)

## Objective
Implement lot RM-E of the Remote plan: the `@sentropic/cluster-mesh/node-enrolment` enrolment authority — store (node record + instance sub-identities + consumed step-up `jti` and refresh-nonce tables + per-node habit profile + revoked public-key blacklist + clause 19 propagation rules/grants), ceremony router with library-wide `jti`-keyed request-bound per-workstation 2FA, single HTTPS PoP refresh engine, configurable `maxEnrolmentAge` hard expiry, anomaly detection with anti-poisoning habit memory (clause 27 evidence classes), CIDR-only `resolveTrustedClientIp`, audit, first-login bootstrap and the one `/apps` HTTP module factory — increment by increment, each RED first (§7.7 Suites 8–9).

## Scope / Guardrails
- Scope limited to lot RM-E of the Remote plan (spec frozen on `origin/main`; conductor copy read at `.tmp/remote-fastlane-spec.md`, not edited).
- Make-only workflow, no direct Docker commands; tests run via `make test-cluster-mesh SCOPE=<test> ENV=test-remote-e` (never `ENV=dev`). PostgreSQL qualification uses `make -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-test SCOPE=<test> ENV=test-remote-e`.
- No push from this branch; the conductor owns merge, publication sequencing and the package version bump (joint RM-C + RM-E release) — `packages/cluster-mesh/package.json` `version` must NOT be bumped here, only the `./node-enrolment` export entry is added.
- The parallel RM-C lane owns `packages/cluster-mesh/src/trunk/**` — this branch never touches it; trunk handshake/schema types this lot needs are re-declared as a minimal local interface and noted in the report for the later join.
- Each increment lands as its own commit (~150 changed lines), `git add <explicit files>` then `make commit MSG="feat(cluster-mesh): RM-E <increment>"`.
- All new text in English; no client or customer names (public repo).

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/src/node-enrolment/**`
  - `packages/cluster-mesh/src/remote/**`
  - `packages/cluster-mesh/tests/remote/**`
  - `packages/cluster-mesh/package.json` (exports map `./node-enrolment` entry only, no version bump)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
  - `spec/**` (frozen specification)
  - `packages/cluster-mesh/src/trunk/**` (RM-C lane)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file) — not used
  - `.github/workflows/**` — used by `BR3-EX2` (post-publication cluster-mesh PEERS tuple)
  - `scripts/ci/**` — used by `BR3-EX1` (recorded install universe and its fixtures)
  - `package.json`, `package-lock.json`, `api/package-lock.json` — used by `BR3-EX3` (dependency overrides and recorded locks)
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop`.

## Feedback Loop
- `attention`: conductor launched RM-E without a worktree BRANCH.md; `make scope-check` requires one per the mandatory branch discipline, so this file was created from `plan/BRANCH_TEMPLATE.md` with the RM-E launch-packet scope. Impact: none on code; rollback: conductor may replace it with the conductor-owned plan file.
- `BR3-EX1 — scripts/ci recorded install universe follows the 3-S1a peer floor`: reason, the frozen spec requires `@sentropic/engram@0.29.2`, and the recorded universe (`scripts/ci/optional-peer-pins.json`) plus its fixtures still recorded the 0.29.1-era exact peer `@sentropic/mcp-platform@0.4.3` while the published 0.29.2 pins 0.4.4 exactly (registry integrity, never hand-written); impact, CI recorded universe and fixture assertions only, no runtime or published code; rollback, revert the commit that carries this exception.
- `BR3-EX2 — .github/workflows/ci.yml post-publication PEERS tuple`: reason, the two post-publication cluster-mesh qualification steps still requested `@sentropic/engram@0.29.1`, which the 0.30.10 peer floor (`>=0.29.2 <0.30.0`) rejects; impact, release-train qualification tuple only, mirrored in `scripts/ci/publishable-ci-wiring.test.mjs`; rollback, revert the commit that carries this exception.
- `BR3-EX3 — root and api dependency locks restore main's unzipper fix`: reason, the 0.30.8 merge resolution reverted `unzipper` from main's 0.12.5 back to 0.12.4 (GHSA-2756-j7rr-9464, high, published 2026-12-07) and left the engram 0.29.2 lock record with 0.29.1 peer metadata; impact, `package.json` overrides plus the recorded `unzipper` and engram peer records in `package-lock.json`/`api/package-lock.json`, restored to the integrity values main and the registry already record; rollback, revert the commit that carries this exception.

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Non-systematic means at least one success on the same commit and same command.
  - Never amend tests with additive timeouts.
  - If flaky, analyze impact vs `main`: if unrelated, accept and record command + failing test file + signature in `BRANCH.md`; if related, treat as blocking.
  - Capture explicit user sign-off before merge.
  - Recorded 2026-12-09: `make test-cluster-mesh ENV=test-remote-e` (full) finished 2195 passed / 34 failed / 299 skipped. Signatures: 32x `Test timed out in 5000ms` plus hook timeouts (`tests/identity/a20b-helpers.ts` afterAll). Failing files: `tests/identity/{custody-*,replica-sync,service-tenancy,atomic-person-deletion}`, `tests/storage/sqlite-{admission,capabilities,corpus,identity,transaction-port}`, `tests/workspace-store*`, `tests/engram-memory/l5-v2-binding-and-qualification`, `tests/packaging/prepare-artifacts`. No `tests/remote/**` failure. Scoped rerun of `tests/identity/service-tenancy.spec.ts` on the same commit: 3 failed / 16 passed, all timeouts, a different subset than the full run. Direct probe on this host measured 15-20 s sync latency per fresh file-backed SQLite/WAL creation. Base-commit comparison at `88eb8e6d67` (temporary worktree, same scope/command): 3 failed / 16 passed, all timeouts — same failure class without RM-E code. RM-E diff touches none of these paths.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: single-owner lot (RM-E) inside the Remote plan; the conductor merges lot branches.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify branch with `harness check branch` (PASS C1).
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `rules/testing.md`.
  - [x] Read the frozen spec §5.5, §6 (WET-2.2 in full), §7.7 Suites 8–9, §10.2 RM-E row and the realization-increments rows RM-E.
  - [x] Baseline `make test-cluster-mesh SCOPE=tests/remote ENV=test-remote-e` green.
- [ ] **Lot 1 — RM-E increments (each RED first: write the named test, run it, see it fail for the expected reason, implement, rerun green, commit separately)**
  - [x] Increment 1 — persistence: `tests/remote/enrolment-store.spec.ts` (empty PostgreSQL and SQLite, node record + instance sub-identities, consumed step-up `jti` / refresh-nonce / habit profile / key-blacklist tables, clause 19 allow-rules and grants, concurrent first approval, restart and old compatible schema) + `./node-enrolment` export with packaging test
  - [x] Increment 2 — ceremony: `tests/remote/ceremony.spec.ts` (Suite 8 ceremony cases: valid, stale, wrong-key, blacklisted-key, initial-login reuse, cross-target `jti` across all usages, `5 s` inter-pod `auth_time` leeway, capped pending queue)
  - [x] Increment 3 — refresh and hard expiry: `tests/remote/enrolment-refresh-expiry.spec.ts` (Suite 8: stateless `/refresh/challenge`, signed `/refresh`, dropped-`200` retry, `±1 h` `clientTime` skew, concurrent revocation race, clause 17 reconnect exemption, out-of-bounds `maxEnrolmentAge` and removed scoring keys, lowered-config effective-expiry vector, injected-clock warnings and `0 s`-grace hard expiry)
  - [x] Increment 4 — anomaly and habit memory: `tests/remote/enrolment-anomaly.spec.ts` (Suite 9: unauthenticated safety invariant, pong-only probe vectors, clause 27 evidence classes, `unavailable` vs `trusted-proxy` fixtures, anti-poisoning, idempotent step-up, privacy/reader rules)
  - [x] Increment 5 — policy and revocation: `tests/remote/authority.spec.ts` (capacity, last revocation, cross-tenant and stale-image fixtures)
  - [x] Increment 6 — public mount, bootstrap and audit: `tests/remote/enrolment-http.spec.ts` (one `/apps` module including `/refresh/*`, `/step-up/confirm`, `/habit/reset`; empty store; failing audit writer)
- [ ] **Lot 2 — Final gates**
  - [ ] `make test-cluster-mesh ENV=test-remote-e` (full) — 2195 passed, 34 failed (all 5 s timeouts in unrelated identity/storage/workspace files under host contention; every RM-E suite green), see flaky record below
  - [x] `cluster-mesh-pg-test` lane for the PostgreSQL specs (`SCOPE=tests/remote/enrolment-store.spec.ts`, 29/29 passed)
  - [x] `make typecheck-cluster-mesh ENV=test-remote-e`
  - [x] `make pack-cluster-mesh ENV=test-remote-e` (PASS `@sentropic/cluster-mesh@0.30.1`)
  - [x] `make check-no-python ENV=test-remote-e` (ZERO PYTHON OK)
  - [x] Final report at `.tmp/rv/remote-rm-e/REPORT.md`
