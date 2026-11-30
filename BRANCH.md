# Fix: make frozen-registry a permanent boundary (owner option C)

## Objective
- Apply owner option C of 30/11: reclassify scripts/ci/locked-consumer.mjs plus frozenRegistry as a permanent, test-enforced structural boundary (like the guard self-exclusion), migrate candidate-free llm0192.mk calls to npm ci, delete the 30-day candidate-archives entry.

## Scope / Guardrails
- Scope limited to the consumer boundary: llm0192.mk migration, install-bindings classification, policy deletion, docs, regression tests.
- Make-only workflow, no direct Docker commands.
- Branch development happens in isolated worktree tmp/ci-exc-archives-boundary.
- Automated tests run on dedicated environment (ENV=test-ci-exc-owner), never on root dev.
- In every make command, ENV=test-ci-exc-owner is passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/cluster-mesh/tests/packaging/llm0192.mk`
  - `scripts/ci/install-bindings.mjs`
  - `scripts/ci/ci-lockfile-installs.test.mjs`
  - `.security/ci-lockfile-policy.json`
  - `.security/ci-lockfile-installs.md`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRCA-EX1` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop` (or `## Questions / Notes` if not yet migrated).

## Feedback Loop
- [x] Owner decision 30/11 received: candidate-archives approves Option C (codify locked-consumer.mjs plus frozenRegistry as a permanent test-enforced structural boundary, migrate candidate-free calls to npm ci, drop the 30-day timer; D2 not required, real -g and ERESOLVE solver probes preserved).
- [x] No BRCA-EXn required: no forbidden or conditional path is touched. The llm0192.mk migration, install-bindings classification, policy deletion and docs need none.
- [ ] shared-node-tag and catalog-sca entries stay in `.security/ci-lockfile-policy.json`; only candidate-archives is deleted here.
- [x] Pre-existing finding (out of scope, not fixed here): `qualify-llm0192` installs cleanly via `npm ci` from the committed lock (mesh 0.19.2 version assertion passes), but `llm0192.mjs` fails on catalog drift — 9 `llm-mesh` descriptors (including `./speech`, absent from mesh 0.19.2 exports) versus the stale count of 5. Identical under the old installer by construction (probe reads only workspace dist plus the pinned mesh). Owner follow-up: bump the mesh pin or refresh the probe.

## AI Flaky tests
- No AI flaky tests in scope (CI-only change, no AI specs).

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: single self-contained boundary change, one branch, one test cycle.

## UAT Management (in orchestration context)
- **Mono-branch**: no user-facing surface changes; UAT not applicable. Validation is CI receipts plus local make gates.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and constraints**
  - [x] Verify worktree tmp/ci-exc-archives-boundary on branch fix/ci-exc-archives-boundary from origin/main.
  - [x] Enumerate every locked-consumer.mjs call site; only llm0192.mk:6 is a candidate-free plain-version call.
- [x] **Lot 1 — RED: consumer boundary classification tests**
  - [x] Export checkConsumerBoundary from scripts/ci/install-bindings.mjs (candidate/probe markers plus enumerated probe harnesses).
  - [x] Add unit tests plus the live-tree assertion and the llm0192 npm-ci regression test to scripts/ci/ci-lockfile-installs.test.mjs.
  - [x] Lot gate: new tests fail (llm0192.mk violates the boundary; probe sweep flags exactly llm0192.mk), existing tests stay green via make test-ci-lockfile-installs ENV=test-ci-exc-owner.
- [x] **Lot 2 — GREEN: migrate llm0192.mk to npm ci**
  - [x] Materialize the @sentropic/llm-mesh@0.19.2 manifest plus lock from scripts/ci/consumer-locks.json and run npm ci in qualify-llm0192.
  - [x] Lot gate: make test-ci-lockfile-installs ENV=test-ci-exc-owner green.
- [x] **Lot 3 — Delete the expiring entry**
  - [x] Remove candidate-archives from .security/ci-lockfile-policy.json; document the permanent boundary in .security/ci-lockfile-installs.md; update the exemptions test (assert absence).
  - [x] Lot gate: make test-ci-lockfile-installs ENV=test-ci-exc-owner green.
- [ ] **Lot N — Final validation**
  - [ ] Run make test-ci-lockfile-installs ENV=test-ci-exc-owner.
  - [ ] Run make test-security-sca-gate SCA_GATE_MODE=pr ENV=test-ci-exc-owner (runtime locks on this branch; catalog auditing ships on the catalog-sca lane).
  - [ ] Run make scope-check ENV=test-ci-exc-owner.
  - [ ] Push and open ONE PR titled fix(ci): make frozen-registry a permanent boundary (owner option C); do not merge.
