# Fix: close catalog-sca gap (owner option A) — fix3 review round

## Objective
Apply owner option A and fix all five Muse Wonder review blockers on PR #1097: rebase on current origin/main, restore esbuild in vite 8 profiles, date-only review_due rows, gateway train bump plus fixture refresh, keep --profile targeting in the renewal path.

## Scope / Guardrails
- Scope limited to catalog SCA remediation, catalog-sca policy removal, and the gateway train bump forced by the hono build-input change.
- Make-only workflow, no direct Docker commands.
- Branch development happens in isolated worktree tmp/ci-exc-catalog-sca.
- Automated tests run on dedicated environment (ENV=test-ci-exc-fix3), never on root dev.
- In every make command, ENV=test-ci-exc-fix3 is passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `scripts/security/sca-gate.mjs`
  - `scripts/security/sca-gate.test.mjs`
  - `scripts/ci/update-tool-locks.mjs`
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
  - `packages/llm-gateway/package.json`
  - `packages/llm-gateway/CHANGELOG.md`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - `packages/cluster-mesh/tests/packaging/prepare.sh`
  - `packages/cluster-mesh/tests/packaging/fixtures/separate-runtime/package.json.in`
  - `packages/cluster-mesh/tests/fixtures/train.ts`
  - `api/tests/unit/gateway-package-version.test.ts`
  - `package-lock.json`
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
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- [x] Owner decision 30/11 received: catalog-sca approves Option A (targeted semver bumps clearing both CRITICALs plus ~24 HIGHs, ci-catalog register sign-off on non-CRITICAL residuals, zero CRITICAL accepted).
- [x] PRs #1091, #1094, #1095 merged; branch rebased on current origin/main af98f94b.
- [x] BRCSA-EX1 declared: syncing bumped tool-profile call-site specs requires editing Makefile, api/Dockerfile, .github/workflows/ci.yml and .security/ci-lockfile-installs.mk alongside scripts/ci/tool-locks.json key renames. Reason: install-bindings checkBindings requires every locked-tools call to match a committed profile key. Impact: version tokens only; no target logic, image pin, or L5 identity change. Rollback: revert the bump commits; locks re-solve from restored manifests.
- [x] BRCSA-EX2 declared (review finding 4 scope extension): the hono 4.10.7 to 4.13.17 build-input change alters packed llm-gateway bytes at unchanged version, so the selected fixture integrity fails. Fix via the packaging.mk train mechanism: patch-bump @sentropic/llm-gateway 0.26.0 to 0.26.1, refresh the selected fixture lock from a locally packed receipt, sync the session-mode and separate-runtime hono pins to 4.13.17. Reason: byte-identical output is unrecoverable without reverting owner option A; the version bump carries the new bytes under their own version. Impact: one patch version plus fixture integrity; triggers the normal train publication of 0.26.1 on merge, no API change. Rollback: revert the bump commits and restore the 0.26.0 fixture entries.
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
  - [x] Rebase on current origin/main af98f94b (PRs #1091, #1094, #1095 merged).
  - [x] Confirm scope and guardrails (BRCSA-EX1 for Makefile, Dockerfile, workflow, mk).
- [x] **Lot 1 — RED: failing catalog coverage tests**
  - [x] Add catalog enumeration and seeded vulnerable fixture tests to scripts/security/sca-gate.test.mjs.
- [x] **Lot 2 — GREEN: catalog audit in the gate**
  - [x] Implement catalog audit in scripts/security/sca-gate.mjs and wire it into main.
- [x] **Lot 3 — RED: targeted refresh selection tests**
  - [x] Add --profile selection tests covering exact, substring, catalog:key, and unknown-pattern failure.
- [x] **Lot 4 — GREEN: --profile refresh plus semver bumps**
  - [x] Implement --profile filtering in the lock-authoring renewal path plus LOCK_PROFILES forwarding.
  - [x] Bump npm, hono, vitest, sdk, vite manifests plus key renames; sync every call-site spec.
- [x] **Lot 5 — Register non-CRITICAL residuals**
  - [x] Record remaining HIGH rows under component ci-catalog in .security/vulnerability-register.yaml.
- [x] **Lot 6 — Delete the exception**
  - [x] Remove catalog-sca from .security/ci-lockfile-policy.json and assert absence in tests.
- [ ] **Lot 7 — Fix Muse Wonder review blockers**
  - [x] Finding 3: date-only review_due 2026-12-14 in all 10 ci-catalog rows.
  - [x] Finding 8 nit: image-size parentage corrected to pinned pptxgenjs@4.0.1.
  - [x] Finding 2: RED esbuild-pin test, pin direct esbuild 0.28.2 in both vite 8 profiles, renew, sync Makefile DOM call site plus esbuild symlink.
  - [x] Finding 4: patch-bump llm-gateway 0.26.0 to 0.26.1 (BRCSA-EX2), refresh selected fixture via the train receipt mechanism, sync session-mode and separate-runtime hono pins to 4.13.17.
  - [ ] Finding 5: verify --profile targeting lives in the lock-authoring renewal path and the policy test keeps the authoring-trio deletions (done, pending final gate rerun).
- [ ] **Lot 8 — Final validation**
  - [ ] Run make test-ci-lockfile-installs ENV=test-ci-exc-fix3.
  - [ ] Run make test-security-sca-gate SCA_GATE_MODE=pr ENV=test-ci-exc-fix3.
  - [ ] Run make test-chat-ui-dom ENV=test-ci-exc-fix3 (finding 2 runtime proof).
  - [ ] Run lazy packaging lane with receipts (finding 4 runtime proof).
  - [ ] Run make scope-check ENV=test-ci-exc-fix3.
  - [ ] Push, update PR #1097 body (BRCSA-EX1 restatement, commit-size note, gateway bump disclosure); do not merge.
  - [ ] Delete BRANCH.md in the final merge-prep commit once CI is green.
  - [ ] Report in .tmp/rv/ci-exc-fix3.md.
