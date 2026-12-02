# Feature: Fix container security gates busybox + npm tar

## Objective
Clear the 19 container findings per image from main CI run 46838139209 (CVE-2026-140044 busybox, CVE-2026-140234-140252 npm tar 7.5.22) via Dockerfile apk pins where a fix exists and register exceptions otherwise.

## Scope / Guardrails
- Scope limited to container image Dockerfiles and the vulnerability register.
- Make-only workflow, no direct Docker commands.
- Branch development in isolated worktree `tmp/sec-busybox-tar`.
- All security scans on dedicated environment (`ENV=test-sec-busybox-tar`), never on root `dev`.
- In every `make` command, `ENV=<env>` must be passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `api/Dockerfile`
  - `ui/Dockerfile`
  - `e2e/Dockerfile`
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
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop` (or `## Questions / Notes` if not yet migrated).

## Feedback Loop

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
- Rationale: single-image rebuild plus register update, one CI cycle.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- No UI change in this branch, no UAT required.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read CI job logs (api, api-tool, ui, e2e container gates).
  - [x] Confirm worktree `tmp/sec-busybox-tar` on branch `fix/sec-busybox-npm-tar`.
  - [x] Check Alpine backports (busybox r31/r32) and npm tar releases (no 7.x fix, fixed in 8.0.5).
- [x] **Lot 1 — Dockerfile busybox pins**
  - [x] Pin busybox stack in `api/Dockerfile` production and ci-tools stages (3.23 r31).
  - [x] Pin busybox stack in `ui/Dockerfile` production stage (3.24 r32).
  - [x] Pin busybox stack in `e2e/Dockerfile` (3.24 r32) + openssl 3.5.10-r0.
  - [x] Lot gate:
    - [x] `make test-api-security-container ENV=test-sec-busybox-tar` PASSED
    - [x] `make test-api-tool-security-container ENV=test-sec-busybox-tar` PASSED
    - [x] `make test-ui-security-container ENV=test-sec-busybox-tar` PASSED (0 findings)
    - [x] `make test-e2e-security-container ENV=test-sec-busybox-tar` PASSED
- [x] **Lot 2 — Register tar exceptions**
  - [x] Add 16 api-tool tar entries (140234-140251 except existing 140252).
  - [x] Add 16 e2e tar entries (same set).
  - [x] Lot gate: same four container scans, 0 not accepted.
- [ ] **Lot N — Final validation**
  - [ ] Final gate step 1: create PR using `BRANCH.md` text as PR body.
  - [ ] Final gate step 2: verify branch CI green.
  - [ ] Final gate step 3: commit removal of `BRANCH.md`, push (no merge).
  - [x] Local verification: all four container gates PASSED (see lot gates).
