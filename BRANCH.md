# Fix: remove catalog-sca lockfile-policy exception

## Objective
- Extend the CI SCA gate to audit every profile in scripts/ci/tool-locks.json and scripts/ci/consumer-locks.json, remediate or record findings, and delete the catalog-sca exception.

## Scope / Guardrails
- Scope limited to catalog SCA coverage and catalog-sca policy removal.
- Make-only workflow, no direct Docker commands.
- Branch development happens in isolated worktree tmp/ci-exc-catalog-sca.
- Automated tests run on dedicated environment (ENV=test-ci-exc-catalog-sca), never on root dev.
- In every make command, ENV=test-ci-exc-catalog-sca is passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `scripts/security/sca-gate.mjs`
  - `scripts/security/sca-gate.test.mjs`
  - `scripts/ci/ci-lockfile-installs.test.mjs`
  - `.security/ci-lockfile-policy.json`
  - `.security/ci-lockfile-installs.md`
  - `.security/vulnerability-register.yaml`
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
  - No BRxx-EXn required: no forbidden or conditional path is touched. The existing security-sca-gate job and daily schedule already invoke the extended gate.

## Feedback Loop
- [x] Owner decision 30/11 received: renew catalog-sca to 2026-12-14 in the parallel PR, remove each exception in parallel as soon as possible.
- [x] Parallel PR fix/ci-exceptions-renew renews review_by dates and removes BRLOCK-EX1; rebase on origin/main once merged and resolve only the catalog-sca entry.
- [ ] Removal blocked: full gate finds 33 unregistered HIGH/CRITICAL catalog findings needing Security-owner triage (see .tmp/rv/ci-exc-catalog-sca.md); no push and no removal PR until triage lands.

## AI Flaky tests
- No AI flaky tests in scope (CI-only change, no AI specs).

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: single self-contained gate extension, one branch, one test cycle.

## UAT Management (in orchestration context)
- **Mono-branch**: no user-facing surface changes; UAT not applicable. Validation is CI receipts plus local make gates.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and constraints**
  - [x] Verify worktree tmp/ci-exc-catalog-sca on branch fix/ci-exc-remove-catalog-sca.
  - [x] Read policy, sca-gate.mjs, catalogs, register, and renewal branch state.
  - [x] Confirm scope and guardrails (no Makefile or workflow change needed).
- [x] **Lot 1 — RED: failing catalog coverage tests**
  - [x] Add catalog enumeration and seeded vulnerable fixture tests to scripts/security/sca-gate.test.mjs.
  - [x] Lot gate: new tests fail (catalog API absent), existing tests stay green via make test-security-sca-gate-unit ENV=test-ci-exc-catalog-sca.
- [x] **Lot 2 — GREEN: catalog audit in the gate**
  - [x] Implement catalogProfiles, materializeCatalogProfile, auditCatalogDir, catalogAuditFindings, catalogAdvisoryInput in scripts/security/sca-gate.mjs.
  - [x] Wire catalog audit into main with per-profile findings under component ci-catalog.
  - [x] Lot gate: make test-security-sca-gate-unit ENV=test-ci-exc-catalog-sca green (17/17).
- [x] **Lot 3 — Findings triage (STOP: owner decision required)**
  - [x] Run the full gate: 10 lockfiles + 76 catalog profiles audited, 33 unregistered HIGH/CRITICAL catalog findings, 0 errors, runtime lockfiles clean.
  - [ ] Remediate flagged profiles or record findings in .security/vulnerability-register.yaml (blocked: needs Security-owner disposition of 33 findings, including 2 critical).
  - [ ] Delete catalog-sca from .security/ci-lockfile-policy.json, update .security/ci-lockfile-installs.md and scripts/ci/ci-lockfile-installs.test.mjs (blocked: deleting now turns security-sca-gate red).
  - [ ] Lot gate: make test-ci-lockfile-installs ENV=test-ci-exc-catalog-sca green after rebase on renewed policy (currently 10/11, only the renew-owned expiry test fails).
- [ ] **Lot N — Final validation (deferred until triage lands)**
  - [ ] Run make test-security-sca-gate SCA_GATE_MODE=pr ENV=test-ci-exc-catalog-sca.
  - [ ] Run make scope-check ENV=test-ci-exc-catalog-sca.
  - [ ] Push and open ONE PR titled fix(ci): remove catalog-sca lockfile-policy exception; do not merge.
  - [ ] Report in .tmp/rv/ci-exc-catalog-sca.md and write .done file.
