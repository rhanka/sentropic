# Feature: Security — unzipper Zip Slip (GHSA-2756-j7rr-9464)

## Objective
Make every lockfile that resolves `unzipper` require 0.12.5 instead of the vulnerable 0.12.4, so the api image audit gate (`.security/audit-gate.mjs`) stops failing on GHSA-2756-j7rr-9464 (arbitrary file write via Zip Slip, high; vulnerable `<= 0.12.4`, fixed in 0.12.5), reached transitively through `exceljs`.

## Scope / Guardrails
- Scope limited to the `unzipper` resolution in the root and `api` dependency graphs plus the branch scope file.
- No vulnerability-register or `audit-allowlist.json` exception: a published fix exists, so the advisory is fixed, not accepted.
- Make-only workflow: dependency and lock changes go through the repository's `make install-*` / `make lock-*` authoring targets, never a raw package-manager command.
- Branch development happens in isolated worktree `tmp/sec-unzipper` (even for one active branch).
- In every `make` command, `ENV=<env>` must be passed as the last argument.
- Tests and gates run on dedicated environments (`ENV=test-*`), never on `ENV=dev`; no compose stack is started for this dependency-only change.
- No push from this branch; the conductor owns merge and publication.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `package.json`
  - `package-lock.json`
  - `api/package.json`
  - `api/package-lock.json`
  - any other lock that pins `unzipper`
  - `.security/**`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
  - `spec/**` (frozen specification)
  - `api/src/**`, `api/tests/**`, `ui/**` (dependency-only change)
  - `packages/**/src/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file) — not used
  - `.github/workflows/**` — not used
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop`.

## Feedback Loop
- `attention`: main ships a committed `BRANCH.md` from another lane (RM-E cluster-mesh). It was replaced by this branch's scope file as the brief requires, so `make scope-check` can verify this lane mechanically. Impact: none on code; rollback: restore `be5b7fc400:BRANCH.md`.

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Non-systematic means at least one success on the same commit and same command.
  - Never amend tests with additive timeouts.
  - If flaky, analyze impact vs `main`: if unrelated, accept and record command + failing test file + signature in `BRANCH.md`; if related, treat as blocking.
  - Capture explicit user sign-off before merge.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: one advisory, one dependency override, two lockfiles — a single lot with one verification cycle.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- No UI change in this branch, so no UAT checkpoint is required; the api audit gate is the acceptance signal.

## Plan / Todo (lot-based)
- [ ] **Lot 0 — Baseline & constraints**
  - [ ] Read `rules/MASTER.md`, `rules/security.md`, `rules/workflow.md`.
  - [ ] Confirm isolated worktree `tmp/sec-unzipper` and branch `fix/security-unzipper-zip-slip`.
  - [ ] Capture Makefile targets needed for lock authoring and verification.
  - [ ] Define environment mapping and ports for this branch.
  - [ ] Confirm command style: `make ... <vars> ENV=<env>` with `ENV` last.
  - [ ] Validate scope boundaries (`Allowed/Forbidden/Conditional`).

- [ ] **Lot 1 — unzipper 0.12.5**
  - [ ] Inventory every lock resolving `unzipper <= 0.12.4`.
  - [ ] Check whether an `exceljs` release already depends on `unzipper` 0.12.5.
  - [ ] Raise the scoped `overrides` entries to `unzipper` 0.12.5 in the owning `package.json` files.
  - [ ] Regenerate `api/package-lock.json` through `make lock-api`.
  - [ ] Regenerate `package-lock.json` through `make lock-root`.
  - [ ] Confirm no lock still resolves `unzipper` 0.12.4.
  - [ ] Lot gate:
    - [ ] api audit gate (the way CI runs it): `make build-api-image ENV=test-sec-unzipper`
    - [ ] `make typecheck-api API_PORT=9131 UI_PORT=5331 MAILDEV_UI_PORT=1131 ENV=test-sec-unzipper`

- [ ] **Lot 2 — Final validation**
  - [ ] `make scope-check ENV=test-sec-unzipper`
  - [ ] Commits stay atomic and under 150 changed lines.
  - [ ] Record locks changed, resolved versions and gate output in `tmp/report.md`.
