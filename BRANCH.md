# Fix: ws 8.23.0 and tar advisories (GHSA-37g9-w4hg-h9qr, GHSA-25mm-r35j-6hgm)

## Objective
Bump ws to >=8.23.0 everywhere and qualify tar 8 or time-box exception, unblocking security gates.

## Scope / Guardrails
- Scope limited to ws/tar SCA fixes and register exception.
- Make-only workflow, Docker-first, no host npm.
- Work in tmp/sec-ws-tar, ENV=test-sec-ws-tar last.
- Selective git add, atomic commits, no AI trailers.
- English text.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `package.json`
  - `package-lock.json`
  - `api/package.json`
  - `api/package-lock.json`
  - `ui/package.json`
  - `ui/package-lock.json`
  - `e2e/npm-toolchain/package.json`
  - `e2e/npm-toolchain/package-lock.json`
  - `scripts/ci/tool-locks.json`
  - `scripts/ci/consumer-locks.json`
  - `.security/vulnerability-register.yaml`
  - `.security/audit-allowlist.json`
  - `e2e/Dockerfile`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`

## Feedback Loop
- No exceptions declared.

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Non-systematic means at least one success on the same commit and same command.
  - Never amend tests with additive timeouts.
  - If flaky, analyze impact vs `main`: if unrelated, accept and record command + failing test file + signature in `BRANCH.md`; if related, treat as blocking.
  - Capture explicit user sign-off before merge.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single dependency fix, one test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: single ws/tar security fix, no behavior change.

## UAT Management (in orchestration context)
- No UI changes: no UAT required. Verification is gate-based.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and constraints**
  - [x] Verify worktree tmp/sec-ws-tar on fix/sec-ws-tar-advisories.
  - [x] Reproduce cross-spawn PR #1107 pattern (lockfiles, catalog, verification).
  - [x] Confirm scope boundaries, no exceptions needed.
- [x] **Lot 1 — ws >=8.23.0 everywhere**
  - [x] Bump root overrides ws to ^8.23.0 and ui/api overrides if needed.
  - [x] Ran make lock-root ENV=test-sec-ws-tar (up to date for ws, npm ignores override changes per proxy-addr note; reverted unrelated chat-ui churn).
  - [x] Verified api lock has no ws installed (peerOptional only, no regen needed).
  - [x] Surgical ws 8.21.3 to 8.23.0 in root and ui locks per cross-spawn surgical pattern (npm refuses hoisted moves, integrity from registry).
  - [x] Lot gate:
    - [x] `make test-security-sca-gate SCA_GATE_MODE=pr ENV=test-sec-ws-tar` (44 findings, 0 unregistered)
    - [x] `make test-api-security-sca ENV=test-sec-ws-tar` (no findings)
    - [x] `make test-ui-security-sca ENV=test-sec-ws-tar` (1 pre-existing accepted)
- [x] **Lot 2 — tar 8 qualification or time-boxed exception**
  - [x] Tried tar ^8.0.0: registry has 8.0.0 (Node >=22, major rewrite), npm 11.21.3 requires tar ^7.5.22, e2e Dockerfile pins tar@7.5.22; major bump incompatible, cannot safely qualify in this task.
  - [x] Added TIME-BOXED register exceptions expiring 2026-12-08 for tar 8 toolchain qualification (ci-catalog and e2e/npm-toolchain, all tar 7.5.22 HIGH advisories).
  - [x] Registered the canonical e2e image container-scan findings (CVE-2026-140252 tar 7.5.22 plus four Alpine openssl 3.5.9-r1 QUIC DoS CVEs), expiring 2026-12-08.
  - [x] Registered api, api-tool and ui container-scan findings (tar and Alpine openssl QUIC families); api/ui scans still report pre-existing out-of-scope debt (expired Go stdlib entries, never-registered ui-image findings), documented in the report.
  - [x] Lot gate:
    - [x] `make test-security-sca-gate SCA_GATE_MODE=pr ENV=test-sec-ws-tar` (44 findings, 0 unregistered)
    - [x] `make test-e2e-security-container ENV=test-sec-ws-tar` (5 findings accepted)
- [ ] **Lot N — Final validation**
  - [x] `make typecheck ENV=test-sec-ws-tar` (typecheck-ui and typecheck-api PASS)
  - [x] `make scope-check ENV=test-sec-ws-tar` (PASS C2 before every commit)
  - [x] Write .tmp/sec-ws-tar/REPORT.md and .tmp/sec-ws-tar/DONE.
  - [x] Write lane report .tmp/rv/sec-ws-tar.md and .done. (written by the lane actor)
  - [ ] Final gate step 1: create PR with BRANCH.md body.
  - [ ] Final gate step 2: wait for fully green CI in foreground.
  - [ ] Final gate step 3: commit removal of BRANCH.md, push, report. Do not merge.
