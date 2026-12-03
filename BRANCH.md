# Feature: Fix e2e container security gate ffmpeg 8.1.4-r0 pin

## Objective
Clear the 80 unaccepted ffmpeg 8.1.3-r0 container findings (10 CVEs, 1 CRITICAL, CI run 47008895170) by pinning `ffmpeg=8.1.4-r0` in `e2e/Dockerfile`, keeping the Playwright registry ffmpeg symlink, the video build probe and the 08 spec video recording intact.

## Scope / Guardrails
- Scope limited to the e2e test image ffmpeg pin and its spec version mention.
- Make-only workflow, no direct Docker commands.
- Branch development in isolated worktree `tmp/sec-e2e-ffmpeg-pin`.
- All security scans on dedicated environment (`ENV=test-sec-ffmpeg-pin`), scoped e2e run on `ENV=e2e-sec-ffmpeg-pin`, never on root `dev`.
- In every `make` command, `ENV=<env>` must be passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `e2e/Dockerfile`
  - `spec/SPEC_STUDY_CI_CD_TEN_MINUTES.md` (version mention only)
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.security/**`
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
- `attention`: `make test-e2e-security-container ENV=test-sec-ffmpeg-pin` exits 1 on CVE-2026-140230 / CVE-2026-140231 (tar 7.5.24, HIGH, FixedVersion 8.0.0) — two CVEs published in the Trivy DB after the 2026-12-03 CI baseline scan (job 143921921351); same installed tar 7.5.24 as main, zero ffmpeg finding remains (80 -> 0). Out of scope here (`.security/**` forbidden; tar findings stay as they are); tar bump tracked by the already-open dependabot PRs.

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
- Rationale: single-image repin plus one spec mention, one CI cycle.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- No UI change in this branch, no UAT required.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Confirm worktree `tmp/sec-e2e-ffmpeg-pin` on branch `fix/sec-e2e-ffmpeg-pin`.
  - [x] Verify Alpine v3.24 APKINDEX serves ffmpeg 8.1.4-r0 for ffmpeg and all seven libav* sub-packages.
- [x] **Lot 1 — ffmpeg repin**
  - [x] Change `ffmpeg=8.1.3-r0` to `ffmpeg=8.1.4-r0` in `e2e/Dockerfile` with the « Security: pin ffmpeg » comment; keep the registry symlink and the video build probe.
  - [x] Update the FFmpeg version mention in `spec/SPEC_STUDY_CI_CD_TEN_MINUTES.md`.
  - [x] Lot gate:
    - [x] `make scope-check ENV=test-sec-ffmpeg-pin`
    - [x] `make build-e2e ENV=test-sec-ffmpeg-pin`
    - [x] `make test-e2e-security-container ENV=test-sec-ffmpeg-pin` (0 unaccepted ffmpeg findings; tar 7.5.x findings stay accepted as-is)
    - [x] `make test-e2e E2E_SPEC=tests/08-document-summary-formats.spec.ts API_PORT=8798 UI_PORT=5188 MAILDEV_UI_PORT=1098 ENV=e2e-sec-ffmpeg-pin` (video spec green with the repinned image)
- [ ] **Lot N — Final validation**
  - [ ] Final gate step 1: create PR using `BRANCH.md` text as PR body.
  - [ ] Final gate step 2: verify branch CI green.
  - [ ] Final gate step 3: commit removal of `BRANCH.md` at merge-prep, push (no merge).
