# Fix: drop IdP digest concatenation (node-tag step 1)

## Objective
- Apply owner option B STEP 1 of 30/11: replace the 4 `$(LLM_MESH_NODE_IMAGE)@sha256:...` concatenations with dedicated digest-pinned Make variables, without touching Makefile:115 or any L5 qualification identity. Keep the shared-node-tag exception.

## Scope / Guardrails
- Scope limited to the 4 concatenation sites plus their dedicated variables and one regression test.
- Make-only workflow, no direct Docker commands.
- Branch development happens in isolated worktree tmp/ci-exc-node-tag-step1.
- Automated tests run on dedicated environment (ENV=test-ci-exc-owner), never on root dev.
- In every make command, ENV=test-ci-exc-owner is passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `Makefile`
  - `deploy/ci/artifact-content/tests.mk`
  - `deploy/ci/artifact-data-guard/targets.mk`
  - `scripts/ci/ci-lockfile-installs.test.mjs`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRNT-EX1` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- [x] Owner decision 30/11 received: shared-node-tag approves Option B step 1 now (dedicated pinned vars, Makefile:115 and lockFingerprint untouched); step 2 (pin Makefile:115 plus single L5 P1 rotation) at the Engram SJ/P3 checkpoint, hard backstop 2026-12-20.
- [x] BRNT-EX1 declared: replacing concatenation call-sites requires editing Makefile recipe lines plus the two included deploy mk files. Reason: the 4 `$(LLM_MESH_NODE_IMAGE)@sha256:...` recipe image refs must become dedicated digest-pinned variables. Impact: same digest bytes (`0e0ff40c...`), no Makefile:115 change, no L5 identity change; P1-producing targets untouched so lockFingerprint stays valid. Rollback: revert the 4 substitutions.
- [x] Digest bytes stay `node:24-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6`; the shared `LLM_MESH_NODE_IMAGE ?= node:24-bookworm-slim` default and `MEMORY_L5_NODE_IMAGE` pin are unchanged.
- [ ] shared-node-tag exception stays in `.security/ci-lockfile-policy.json` until step 2.

## AI Flaky tests
- No AI flaky tests in scope (CI-only change, no AI specs).

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: single small Makefile-scope change, one branch, one test cycle.

## UAT Management (in orchestration context)
- **Mono-branch**: no user-facing surface changes; UAT not applicable. Validation is CI receipts plus local make gates.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and constraints**
  - [x] Verify worktree tmp/ci-exc-node-tag-step1 on branch fix/ci-exc-node-tag-step1 from origin/main.
  - [x] Confirm the 4 concatenation sites and the L5 fingerprint boundary (P1 targets only; new vars avoid the LLM_MESH_NODE_IMAGE substring).
- [x] **Lot 1 — RED: no-concatenation regression test**
  - [x] Add `should not concatenate digests onto the shared node tag` to scripts/ci/ci-lockfile-installs.test.mjs.
  - [x] Lot gate: new test fails (4 concatenations), existing tests stay green via make test-ci-lockfile-installs ENV=test-ci-exc-owner.
- [x] **Lot 2 — GREEN: dedicated pinned variables**
  - [x] Define IDP_SYNC_NODE_IMAGE, ARTIFACT_CONTENT_NODE_IMAGE, ARTIFACT_DATA_GUARD_NODE_IMAGE and substitute the 4 sites.
  - [x] Lot gate: make test-ci-lockfile-installs ENV=test-ci-exc-owner green; memory-l5-tooling 104/104 (lock-fingerprint 38 included).
- [ ] **Lot N — Final validation**
  - [ ] Run make test-ci-lockfile-installs ENV=test-ci-exc-owner.
  - [ ] Run L5 fingerprint evidence (lock-fingerprint unit plus precandidate where available).
  - [ ] Run make scope-check ENV=test-ci-exc-owner.
  - [ ] Push and open ONE PR titled fix(ci): drop IdP digest concatenation (node-tag step 1); do not merge.
