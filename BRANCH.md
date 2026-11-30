# Fix: renew lockfile-policy exceptions, remove BRLOCK-EX1

## Objective
- Turn sentropic main CI green after the 2026-11-30T00:00Z expiry of the 7 entries of .security/ci-lockfile-policy.json.
- Owner decision 30/11: REMOVE BRLOCK-EX1 (PR 846 merged 2026-10-30) and RENEW the six others with the directed review_by dates.

## Scope / Guardrails
- Scope limited to lockfile-policy renewal and BRLOCK-EX1 removal.
- Make-only workflow, no direct Docker commands.
- Branch development happens in isolated worktree tmp/ci-exceptions-renew.
- Automated tests run on dedicated environment (ENV=test-ci-exceptions), never on root dev.
- In every make command, ENV=test-ci-exceptions is passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `.security/ci-lockfile-policy.json`
  - `.security/ci-lockfile-installs.md`
  - `scripts/ci/ci-lockfile-installs.test.mjs`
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
  - No BRxx-EXn required: no forbidden or conditional path is touched.

## Feedback Loop
- [x] Owner decision 30/11 received: remove BRLOCK-EX1, renew six others (catalog-sca to 2026-12-14, rest to 2026-12-30)

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: single small atomic fix, one branch, one test cycle.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify worktree tmp/ci-exceptions-renew on branch fix/ci-exceptions-renew at origin/main.
  - [x] Reproduce RED: existing test fails on expiry.
  - [x] Confirm scope and guardrails.
- [x] **Lot 1 — Policy renewal + BRLOCK-EX1 removal**
  - [x] Remove BRLOCK-EX1 from .security/ci-lockfile-policy.json.
  - [x] Remove BRLOCK-EX1 from scripts/ci/ci-lockfile-installs.test.mjs and .security/ci-lockfile-installs.md (absent assertion, never a new hard-coded date).
  - [x] Set six review_by dates (catalog-sca 2026-12-14T00:00:00Z; others 2026-12-30T00:00:00Z); keep owners/scopes/removal_triggers unchanged.
  - [x] Lot gate: make test-ci-lockfile-installs ENV=test-ci-exceptions green (12/12); make scope-check green (PASS C2).
- [ ] **Lot N — Final validation**
  - [ ] Run validate-publishable-manifests / ci-gate equivalents locally (ENV=test-ci-exceptions).
  - [ ] Push and open ONE PR titled fix(ci): renew lockfile-policy exceptions, remove BRLOCK-EX1 (owner 30/11); do not merge.
  - [ ] Report in .tmp/rv/ci-exceptions-renew.md and write .done file.
