# Fix: kiri-pilot repo blockers (REPORT.md blocker 6, pilot run 03/12)

## Objective
Fix the four sentropic repo bugs that fail identically on Docker CE and Kiri (blocker 6 of `.tmp/kiri-pilot/REPORT.md`): `make build` pulling the production UI image, `make test-smoke` using the test overlay standalone, the rotted `ffmpeg` apk pin in `e2e/Dockerfile`, and the api image `ERR_PACKAGE_PATH_NOT_EXPORTED` identity-host failure (magic-link 503). Each bug is re-checked on current main first; already-fixed bugs are reported with evidence and skipped.

## Scope / Guardrails
- Scope limited to the four repo blockers above; no Kiri runtime work (default Docker engine, `DOCKER_CONTEXT` unset).
- Make-only workflow; `ENV=<env>` always last argument; never `ENV=dev`, never `make clean-all`, never a timeout increase, no Python, `TMPDIR` inside this worktree.
- Worktree `tmp/kiri-fix`, branch `fix/kiri-pilot-repo-blockers` from `origin/main`.
- Tests on `ENV=e2e-kiri-fix` / `ENV=kiri-fix` with ports API 8799 / UI 5199 / Maildev 1099 (verified free with `ss -ltn`).
- Commits atomic (<=150 lines), `git add <files>` then `make commit MSG=...` as separate calls, pushed non-force after each fix.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `api/**`
  - `packages/**`
  - `e2e/**`
  - `scripts/**`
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

## Feedback Loop
- `BR1151-EX1` — touch `Makefile` (forbidden by default). Reason: bug 1 (`build-ui`, Makefile:356) and bug 2 (`test-smoke`, Makefile:3290) are Makefile recipe bugs — the fixes are one-line recipe changes, no compose file needs editing. Impact: `build-ui` gains `--build --rm` so it builds the development image from source instead of pulling the canonical production (nginx, no npm) image; `test-smoke`'s Playwright `run` composes `-f docker-compose.yml -f docker-compose.test.yml` like `run-e2e`/`build-e2e`/`test-e2e` instead of the test overlay standalone (which fails with `service "api" has neither an image nor a build context specified`). Rollback: revert the two recipe lines; both targets behave exactly as on main.
- `BR1151-EX2` — reserved for `docker-compose*.yml` if a compose-level change turns out to be required; not used unless needed.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single branch, sequential fixes, one push per fix)
- Rationale: four small, independent repo fixes on one branch; no parallel sub-workstreams needed.

## Plan / Todo (lot-based)
- [ ] **Lot 0 — Baseline & constraints**
  - [x] Verify branch `fix/kiri-pilot-repo-blockers` at `origin/main` tip (`git branch --show-current`).
  - [x] Verify default Docker context (29.1.3), ports 8799/5199/1099 free, `TMPDIR` inside worktree.
  - [x] Re-check each bug on current main (repro log in `tmp/repro-build.log`; ffmpeg pin already fixed by `edb5818a98`).
  - [x] Declare `BR1151-EX1` scope exception for `Makefile` before editing it.
- [ ] **Lot 1 — Bug 1: `make build` runs the production UI image**
  - [ ] Fix `build-ui` (Makefile:356): build the development image from source (`run --build --rm`).
  - [ ] Prove with `make build ... ENV=kiri-fix` (was: `npm: not found`, Error 127).
  - [ ] Commit + push.
- [ ] **Lot 2 — Bug 2: `make test-smoke` uses the test overlay standalone**
  - [ ] Fix `test-smoke` (Makefile:3290): compose base + test overlay like the other test targets.
  - [ ] Prove with `make test-smoke API_PORT=8799 UI_PORT=5199 MAILDEV_UI_PORT=1099 ENV=e2e-kiri-fix`.
  - [ ] Commit + push.
- [ ] **Lot 3 — Bug 3: rotted `ffmpeg=8.1.3-r0` apk pin in `e2e/Dockerfile`**
  - [x] Already fixed on main: `edb5818a98` pins `ffmpeg=8.1.4-r0` (e2e/Dockerfile:57, CVE comment per `rules/security.md` pinning policy). Evidence: `git log 8d754eeb9d..HEAD -- e2e/Dockerfile`.
  - [ ] Prove the e2e image builds: `make build-e2e ... ENV=e2e-kiri-fix`.
- [ ] **Lot 4 — Bug 4: api image `ERR_PACKAGE_PATH_NOT_EXPORTED` (magic-link 503)**
  - [ ] Re-check on current main (static exports scan + live magic-link probe through `make test-smoke`).
  - [ ] If still broken: find the missing export / wrong import path, fix it, add a test.
  - [ ] Commit + push.
- [ ] **Lot 5 — Wrap-up**
  - [ ] Note blocker 3 (uid model) in `REPORT-fix.md` without changing it.
  - [ ] Open PR from this BRANCH.md (do not merge); remove `BRANCH.md` in the last commit.
  - [ ] Write `REPORT-fix.md` and `DONE-fix` in `.tmp/kiri-pilot/`.
