# Feature: Fix unreadable account readings

## Objective
agy, Claude Code and Codex readings that the tools do answer must parse; unreadable tools must say one short closed-list reason with the command run, in text, `--json` and MCP.

## Scope / Guardrails
- Scope limited to `packages/cluster-mesh/` seat-usage, its tests and README, plus this file.
- No version change, no changelog version, no new dependency, no Python.
- No docker, npx, install, build or test locally; GitHub CI runs them. `node --check --experimental-strip-types` on changed files only.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/README.md`
  - `packages/cluster-mesh/src/workstation/seat-usage/**`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/mcp/host-tools.ts`
  - `packages/cluster-mesh/tests/workstation/seat-*.spec.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `package.json`
  - `package-lock.json`

## Feedback Loop
- None required for this fix.

## AI Flaky tests
- Acceptance rule: template rule applies; CI failures on this branch are branch failures.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: one scoped fix, one draft PR.

## Plan / Todo (lot-based)
- [ ] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md`, the order file, seat-usage sources and tests.
  - [x] Confirm worktree `tmp/claude-questions` clean; branch `fix/accounts-readings` from `origin/main`.
  - [x] Create this `BRANCH.md` from `plan/BRANCH_TEMPLATE.md`.

- [x] **Lot 1 — Parser fixes for the three real outputs**
  - [x] agy: 100% remaining with empty reset reads as 0% used, reset unknown; any other missing reset refused; four cells or nothing.
  - [x] Claude Code: optional `day N of M` piece before `resets`; nothing wider.
  - [x] Codex: journal with no `token_count` skipped; last `token_count` not understood still unavailable when newest.
  - [x] One test per real output, failing without the change.
  - [x] Lot gate: `node --check --experimental-strip-types` on changed files; `make scope-check`.

- [x] **Lot 2 — Closed-list unreadable reason and MCP hint**
  - [x] Reason from closed list (not installed, timeout, failed, not understood) with the command run, in text, `--json` and MCP; never raw output, never an address.
  - [x] MCP closed-access answer names `cluster-mesh accounts mcp-access on`, no account name.
  - [x] Lot gate: `node --check --experimental-strip-types` on changed files; `make scope-check`.

- [x] **Lot 2b — Tool name**
  - [x] Document the exact `cluster_mesh_accounts` name for h2a hosts, with its test in `packages/cluster-mesh/tests/workstation/seat-mcp.spec.ts`.

- [x] **Lot 3 — README**
  - [x] Short `cluster-mesh accounts` part in `packages/cluster-mesh/README.md`, true to the code.
  - [x] Lot gate: `make scope-check`.

- [x] **Review — Codex journals and agy reset cells**
  - [x] Reject unproven journal tails and nonempty unrecognized agy resets with parser and collector regressions.

- [x] **Review — Account failure details**
  - [x] Scope failure details to their check and preserve pending confirmations and newer readings.
  - [x] Show reason-only Codex failures and distinguish missing programs from unusable ones.

- [x] **Review — Codex live journals**
  - [x] Preserve the last reading during a live turn and reject unresolved usage evidence with parser and collector coverage.

- [ ] **Lot N — Final validation**
  - [x] Keep the package version unchanged per the review order.
  - [x] Use draft PR #1482 for `fix/accounts-readings`.
  - [x] Cover 0.58.0 compatibility, pending confirmation, older owner records and yearless Claude resets through the store.
  - [ ] Verify branch CI on the PR; record red checks and why in the order report.
