# Fix: remove locks lockfile-policy exception

## Objective
- Remove the `maintenance-targets`, `l5-snapshot` and `lock-authoring` exceptions from `.security/ci-lockfile-policy.json` by moving all dependency/lock authoring behind one dedicated guarded command (`scripts/ci/lock-authoring.mjs`).
- Owner decision 30/11: renew in a separate PR (`fix/ci-exceptions-renew`), remove each exception in parallel as soon as possible.

## Scope / Guardrails
- Scope limited to unifying lock authoring and deleting the three exceptions.
- Make-only workflow, no direct Docker commands.
- Branch development happens in isolated worktree tmp/ci-exc-locks.
- Automated tests run on dedicated environment (ENV=test-ci-exc-locks), never on root dev.
- In every make command, ENV=test-ci-exc-locks is passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `scripts/ci/lock-authoring.mjs`
  - `scripts/ci/ci-lockfile-installs.mjs`
  - `scripts/ci/ci-lockfile-installs.test.mjs`
  - `scripts/ci/update-tool-locks.mjs`
  - `tools/memory-mcp-l5/pack.mjs`
  - `.security/ci-lockfile-policy.json`
  - `.security/ci-lockfile-installs.md`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `Makefile` (only via BR1095-EX1 below)
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
- **Exception process**:
  - `BR1095-EX1`: `Makefile` maintenance recipes (install-ui/install-ui-dev/install-api/install-api-dev, lock-api/lock-root/lock-e2e/lock-idp-web, chat-migration-lockfiles, memory-l5-toolchain-snapshot) call the guarded command `scripts/ci/lock-authoring.mjs` (or `pack.mjs --snapshot-toolchain --write-locks`) instead of raw `npm install`. Rationale: route every authoring flow through one command that refuses CI, requires --write-locks and enforces lock-only/script-safe flags so the three policy exemptions can be deleted. Impact: no target renamed, no image changed, no workflow touched. Rollback: revert the recipe lines to raw `npm install`.

## Feedback Loop
- [x] Owner decision 30/11 received: renew dates in parallel PR, remove each exception ASAP (this lane owns the three authoring exceptions).
- [x] BR1095-EX1 mirrored (Makefile): maintenance recipes route through lock-authoring.mjs; rationale: single guarded command (refuses CI, requires --write-locks, enforces lock-only/script-safe flags); impact: no target renamed, no image changed, no workflow touched; rollback: revert recipe lines to raw npm install.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: single focused guard refactor, one branch, one test cycle.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify worktree tmp/ci-exc-locks on branch fix/ci-exc-remove-locks at origin/main.
  - [x] Reproduce RED: new test fails while the three exceptions exist.
  - [x] Confirm scope and guardrails.
- [x] **Lot 1 — Guarded command core**
  - [x] Add scripts/ci/lock-authoring.mjs (lock/add CLI, refuses CI, requires --write-locks).
  - [x] Lot gate: new unit tests for the command pass.
- [x] **Lot 2 — Unify authoring paths**
  - [x] Move L5 snapshot flow and catalog renewal into the guarded command; thin update-tool-locks.mjs wrapper; pack.mjs delegates.
  - [x] Route the 9 Makefile targets through the guarded command (BRCIL-EX1).
  - [x] Lot gate: guard keeps flagging raw authoring outside the command.
- [x] **Lot 3 — Delete the three exceptions**
  - [x] Single exemption for lock-authoring.mjs in ci-lockfile-installs.mjs; delete maintenanceTargets and snapshot skips.
  - [x] Delete maintenance-targets, l5-snapshot, lock-authoring from policy, doc and test ID list.
  - [x] Lot gate: make test-ci-lockfile-installs ENV=test-ci-exc-locks green (except renew-owned expiry dates until rebase).
- [x] **Lot 4 — Carbon review rework (Findings 1–7)**
  - [x] Rebase on origin/main (PR #1094 merged); keep only the three entries' removal.
  - [x] RED: failing tests for caller boundaries, CI guards, workspace adds, CLI parsing, snapshot/catalog guards.
  - [x] Fix Findings 1–5 exactly as written; fix non-blocking items.
  - [ ] Lot gate: make test-ci-lockfile-installs ENV=test-ci-exc-locks green; SCOPE_BASE=origin/main make scope-check passes C2.
- [ ] **Lot N — Final validation**
  - [ ] Push and update PR #1095; do not merge.
  - [ ] Report in .tmp/rv/ci-exc-locks.md and write .done file.
