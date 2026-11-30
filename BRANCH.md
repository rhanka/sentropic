# Fix: close catalog-sca gap (owner option A)

## Objective
- Apply owner option A of 30/11: targeted --profile lock refresh plus semver patch/minor bumps clearing all CRITICAL and ~26/33 catalog findings, register ~7 non-CRITICAL residuals, delete the catalog-sca exception.

## Scope / Guardrails
- Scope limited to catalog SCA remediation and catalog-sca policy removal.
- Make-only workflow, no direct Docker commands.
- Branch development happens in isolated worktree tmp/ci-exc-catalog-sca.
- Automated tests run on dedicated environment (ENV=test-ci-exc-owner), never on root dev.
- In every make command, ENV=test-ci-exc-owner is passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `scripts/security/sca-gate.mjs`
  - `scripts/security/sca-gate.test.mjs`
  - `scripts/ci/update-tool-locks.mjs`
  - `scripts/ci/update-tool-locks.test.mjs`
  - `scripts/ci/tool-locks.json`
  - `scripts/ci/ci-lockfile-installs.test.mjs`
  - `scripts/ci/publishable-ci-wiring.test.mjs`
  - `.security/ci-lockfile-policy.json`
  - `.security/ci-lockfile-installs.md`
  - `.security/ci-lockfile-installs.mk`
  - `.security/vulnerability-register.yaml`
  - `Makefile`
  - `api/Dockerfile`
  - `.github/workflows/ci.yml`
  - `deploy/ci/preprod-a4/targets.mk`
  - `packages/chat-core/scripts/test.sh`
  - `packages/llm-gateway/tests/auth-subpaths.test.ts`
  - `apps/sandbox-node/checks.mk`
  - `packages/live-speech/verify.sh`
  - `packages/cluster-mesh/tests/storage/cold-workspace.sh`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRCSA-EX1` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- [x] Owner decision 30/11 received: catalog-sca approves Option A (targeted semver bumps clearing both CRITICALs plus ~24 HIGHs, ci-catalog register sign-off on ~7 non-CRITICAL residuals, zero CRITICAL accepted).
- [x] Parallel PR fix/ci-exceptions-renew merged (origin/main a361eb2306); branch rebased on it.
- [x] BRCSA-EX1 declared: syncing bumped tool-profile call-site specs requires editing Makefile, api/Dockerfile, .github/workflows/ci.yml and .security/ci-lockfile-installs.mk alongside scripts/ci/tool-locks.json key renames. Reason: install-bindings checkBindings requires every locked-tools call to match a committed profile key. Impact: version tokens only (hono 4.10.7 to 4.13.17, vitest 4.0.18 to 4.1.12, sdk 1.31.0 to 1.32.1, npm 11.16.0 to 11.21.3, vite 7.3.6 to 7.3.7); no target logic, image pin, or L5 identity change. Rollback: revert the bump commits; locks re-solve from restored manifests.
- [ ] Removal unblocked: full gate plus register entries replace the 33-finding triage stop.

## AI Flaky tests
- No AI flaky tests in scope (CI-only change, no AI specs).

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: single self-contained remediation, one branch, one test cycle.

## UAT Management (in orchestration context)
- **Mono-branch**: no user-facing surface changes; UAT not applicable. Validation is CI receipts plus local make gates.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and constraints**
  - [x] Verify worktree tmp/ci-exc-catalog-sca on branch fix/ci-exc-remove-catalog-sca.
  - [x] Rebase on origin/main a361eb2306 (PR 1094 merged).
  - [x] Confirm scope and guardrails (BRCSA-EX1 for Makefile, Dockerfile, workflow, mk).
- [x] **Lot 1 — RED: failing catalog coverage tests**
  - [x] Add catalog enumeration and seeded vulnerable fixture tests to scripts/security/sca-gate.test.mjs.
  - [x] Lot gate: new tests fail (catalog API absent), existing tests stay green via make test-security-sca-gate-unit ENV=test-ci-exc-catalog-sca.
- [x] **Lot 2 — GREEN: catalog audit in the gate**
  - [x] Implement catalogProfiles, materializeCatalogProfile, auditCatalogDir, catalogAuditFindings, catalogAdvisoryInput in scripts/security/sca-gate.mjs.
  - [x] Wire catalog audit into main with per-profile findings under component ci-catalog.
  - [x] Lot gate: make test-security-sca-gate-unit ENV=test-ci-exc-catalog-sca green (17/17).
- [x] **Lot 3 — RED: targeted refresh selection tests**
  - [x] Add scripts/ci/update-tool-locks.test.mjs covering --profile selection (exact, substring, unknown fails, empty selects all).
  - [x] Wire the file into make test-ci-lockfile-installs.
  - [x] Lot gate: new tests fail (no selection API), existing tests stay green.
- [x] **Lot 4 — GREEN: --profile refresh plus semver bumps**
  - [x] Implement --profile filtering in scripts/ci/update-tool-locks.mjs plus LOCK_PROFILES forwarding in .security/ci-lockfile-installs.mk.
  - [x] Bump npm, hono, vitest, coverage-v8, sdk, vite-7 manifests plus key renames; sync every call-site spec.
  - [x] Targeted refresh of the 31 affected profiles via make lock-ci-tools LOCK_PROFILES (comments/harness keys merged, 66 tool profiles).
  - [x] Lot gate: make test-ci-lockfile-installs ENV=test-ci-exc-owner green; full gate shows 10 HIGH, 0 CRITICAL.
- [x] **Lot 5 — Register non-CRITICAL residuals**
  - [x] Record remaining HIGH rows under component ci-catalog in .security/vulnerability-register.yaml (owner, justification, review_due 2026-12-14T00:00:00Z).
  - [x] Lot gate: make test-security-sca-gate SCA_GATE_MODE=pr ENV=test-ci-exc-owner green.
- [x] **Lot 6 — Delete the exception**
  - [x] Remove catalog-sca from .security/ci-lockfile-policy.json; update .security/ci-lockfile-installs.md and scripts/ci/ci-lockfile-installs.test.mjs (assert absence).
  - [x] Lot gate: make test-ci-lockfile-installs ENV=test-ci-exc-owner green.
- [ ] **Lot N — Final validation**
  - [ ] Run make test-security-sca-gate SCA_GATE_MODE=pr ENV=test-ci-exc-owner.
  - [ ] Run make test-ci-lockfile-installs ENV=test-ci-exc-owner.
  - [ ] Run make scope-check ENV=test-ci-exc-owner.
  - [ ] Push and open ONE PR titled fix(ci): close catalog-sca gap (owner option A); do not merge.
  - [ ] Report in .tmp/rv/ci-exc-catalog-sca.md.
