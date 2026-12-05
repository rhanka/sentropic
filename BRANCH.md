# Feature: K5 kernel generation and leased-pin protocol with the shared corpus

## Objective
- [ ] Deliver git-live plan row 14 (K5, graphify `plan/09-BRANCH_LIVE_GIT_INDEXING.md`, section L3b-S): the kernel generation protocol, the G0/G1 stale-base race, leased pins and the shared generation corpus that S2g, P2g and later rows reuse, proven against the test-only reference.

## Scope / Guardrails
- [x] Worktree `tmp/live-k5`, branch `feat/live-k5-kernel-generation`, base origin/main `6dcd3d9515`.
- [x] Make-only workflow: `make test-cluster-mesh SCOPE=<file> ENV=test-live-k5` and `make typecheck-cluster-mesh ENV=test-live-k5`, `ENV` last, never `ENV=dev`.
- [x] Ports reserved for this lane: `API_PORT=9091 UI_PORT=5291 MAILDEV_UI_PORT=1191` (no service is started).
- [x] Disk class C (20 GiB floor), checked at lot start and before each gate run; the conductor reclaim record for row 14 is `.tmp/live-k5/DISK-RECLAIM.md` (51 GB before, 63 GB after, 2026-12-04).
- [x] Prerequisites met: K3 merged; row 0b (S0-g, graphify #460) merged; reclaim recorded.
- [x] No profile is advertised on SQLite or Postgres by this lot: generations-v1 and leased-snapshots-v1 are advertised only over a generation store that declares them (here the test-only reference).

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)** — the exact 10-file list of plan line 367, confirmed against origin/main `6dcd3d9515`:
  - `BRANCH.md`
  - `packages/cluster-mesh/package.json`
  - `package-lock.json`
  - `packages/cluster-mesh/src/storage/generations.ts` (new)
  - `packages/cluster-mesh/src/storage/scope-runtime.ts`
  - `packages/cluster-mesh/src/storage/backend.ts`
  - `packages/cluster-mesh/src/storage/index.ts`
  - `packages/cluster-mesh/tests/storage/generation-corpus.ts` (new)
  - `packages/cluster-mesh/tests/storage/reference-store.ts` (K2 test-only reference, path confirmed at branch start)
  - `packages/cluster-mesh/tests/storage/kernel.spec.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `.github/**`
  - `packages/cluster-mesh/src/storage/sqlite/**`
  - `packages/cluster-mesh/src/storage/postgres/**`
  - `packages/cluster-mesh/src/storage/kernel.ts`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `packages/cluster-mesh/CHANGELOG.md` (not used: outside the plan's 10-file list)
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json` (BR-K5-EX1)
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json` (BR-K5-EX1)
- **Exception process**:
  - [x] BR-K5-EX1 — The 0.28.5 bump must keep the selected packaging fixture aligned with the candidate tuple (`tests/packaging/prepare-artifacts.spec.ts`, `tests/packaging/artifacts-tuple.spec.ts` failed in CI run 47495101762). Edit only the cluster-mesh version and `file:` archive strings, exactly as the 0.28.4 alignment `e54c20bc9c` did; the cluster-mesh dependency set is unchanged. Impact: 12 files, the plan limit. Rollback: revert the two fixture lines with the version bump.

## Feedback Loop
- [x] `clarification`: the conductor recorded the Disk-rule reclaim before row 14 (`.tmp/live-k5/DISK-RECLAIM.md`).
- [x] `attention`: GUARD discriminating mutation — `generationClaims` advertising whenever a store exists (ignoring its declared qualification) fails the GUARD (`a store that declares nothing qualifies nothing`); the real code passes it.
- [ ] `attention`: local storage gate — every non-SQLite storage suite passes; the SQLite and instance-ownership suites time out locally (5 s and 60 s test timeouts, host load average about 30 on 32 cores) and origin/main `6dcd3d9515` times out the same way on the same scope (18 failed of 44); hosted CI is the arbiter.
- [ ] `attention`: version bump `0.28.4` -> `0.28.5` follows the patch precedent of the additive storage bumps `0.28.2` and `0.28.3`; the conductor may prefer `0.29.0` under the minor-for-feature rule.

## AI Flaky tests
- [x] No AI tests in scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch**: one storage-kernel lot, serial RED then GREEN increments.
- Rationale: a single owner of the shared Allowed files; S2g and P2g rebase on it.

## UAT Management (in orchestration context)
- [x] No UI surface: no UAT. Acceptance is the named-case gate.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify the branch, the base and the prerequisites (K3, row 0b, reclaim record).
  - [x] Confirm the K2 reference store path `packages/cluster-mesh/tests/storage/reference-store.ts`.
  - [x] Baseline run: `make test-cluster-mesh SCOPE=packages/cluster-mesh/tests/storage/kernel.spec.ts ENV=test-live-k5`.
- [x] **Lot 1 — Generation base and stale-base race**
  - [x] RED `kernel.spec.ts > begin captures generation and pointer version and the caller cannot refresh the base`.
  - [x] RED `kernel.spec.ts > hot work published as G1 makes a historical publication against G0 fail and a rebase keeps the newer observations`.
  - [x] GREEN: `generations.ts` protocol states and kernel-issued identities, the generation store port on `backend.ts`, the runtime entry in `scope-runtime.ts`, the reference generation store in `reference-store.ts`.
- [x] **Lot 2 — Sealing and atomic publication**
  - [x] RED `kernel.spec.ts > sealing freezes input and publication changes pointer metadata projections receipt and journal visibility atomically`.
  - [x] GREEN: bounded seal steps, frozen input, one atomic publication of pointer, metadata, projections, receipt and journal.
- [x] **Lot 3 — Leased pins**
  - [x] RED `kernel.spec.ts > a leased pin keeps a retained generation readable until release or expiry and never extends a superseded writer`.
  - [x] GREEN: pin contract over generation vectors, release, clock expiry, disposal of unpinned superseded generations.
- [x] **Lot 4 — Refusal guard and exports**
  - [x] GUARD `kernel.spec.ts > a backend that has not qualified generations-v1 or leased-snapshots-v1 still refuses them explicitly`, with a discriminating mutation recorded.
  - [x] Export the protocol surface from `index.ts`; bump `packages/cluster-mesh/package.json` and `package-lock.json`.
- [ ] **Lot 5 — Final validation**
  - [x] Disk preflight before the gate (class C, 20 GiB): 59.4 GB free at lot start, 56.2 GB before the first gate run.
  - [x] `make typecheck-cluster-mesh ENV=test-live-k5` (exit 0).
  - [x] `make test-cluster-mesh SCOPE=packages/cluster-mesh/tests/storage/kernel.spec.ts ENV=test-live-k5` with zero skip: 61 passed (56 baseline + 4 RED + 1 GUARD).
  - [ ] Existing storage suites unchanged: `make test-cluster-mesh SCOPE=packages/cluster-mesh/tests/storage ENV=test-live-k5`.
  - [x] Push and open the PR with `BRANCH.md` as body; no merge, no publish.
