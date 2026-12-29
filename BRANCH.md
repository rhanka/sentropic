# Feature: Private files through nginx (Pages server part C1 to C10)

## Objective
- [ ] nginx sends the private files of Pages; the application only checks the right.
- [ ] First server part only: C1 to C6b bench files, C7 CI lane, C8 signGet, C9 proxy-answer, C10 insertion-mark.
- [ ] C11 and later stay out: another agent completes their design and owns DESIGN.md.
- [ ] Nothing built here is called by the running server yet: new modules only.

## Scope / Guardrails
- [x] Worktree `tmp/phone-questions` on branch `feat/pages-private-files`, clean on top of the comment follow branch (`feat/pages-comment-follow`).
- [x] No new dependency and no lockfile change in this part; the artifacts version bump lands with C15 and its lockfile update.
- [x] The trial workflow `private-files-trial.yml` is not merged; C7 adds its lane to `ci.yml` instead.
- [x] Proven bench files are copied exactly in C1 to C6b; any change is listed in the build report with its reason.
- [x] Make-only workflow, no direct Docker commands. Root workspace left untouched; tests run in CI on dedicated environments, never `ENV=dev`.
- [x] All new text in English.
- [x] `tmp/mesh-levels`, `tmp/capture` and `tmp/conductor-perf` are never touched.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/artifacts/nginx/**`
  - [x] `packages/artifacts/package.json`
  - [x] `packages/artifacts/src/adapters/s3-downloads.ts`
  - [x] `packages/artifacts/src/content/proxy-answer.ts`
  - [x] `packages/artifacts/tests/s3-download-presign.test.ts`
  - [x] `packages/artifacts/tests/proxy-answer.test.ts`
  - [x] `packages/pages/server/insertion-mark.ts`
  - [x] `packages/pages/tests/insertion-mark.test.ts`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `.track/**`
  - [x] `tmp/mesh-levels/**`
  - [x] `tmp/capture/**`
  - [x] `tmp/conductor-perf/**`
  - [x] `packages/pages/server/router.ts`
  - [x] `packages/pages/server/app.ts`
  - [x] `.github/workflows/private-files-trial.yml`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `.github/workflows/**`
  - [x] `api/drizzle/*.sql` (max 1 file, not used here)
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before touching the path.

## Feedback Loop
- [x] `BRPF-EX1`: `.github/workflows/ci.yml`; reason: the `private-files` lane of `artifacts-qualification` must run the bench when artifacts files change; impact: one matrix lane and one gated step, no other job changes; rollback: remove the lane entry and its step.
- [x] `BRPF-EX2`: `packages/artifacts/package.json`; reason: the packed file list must contain `nginx/` so an installer receives the configuration; impact: one `files` entry, no dependency or version change in this part; rollback: remove the entry.

## AI Flaky tests
- [x] No model call in this branch.
- [x] Never stretch a wait to make a test pass.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [x] Rationale: one server change on top of the follow branch; the bench files of lot 0 are already green.

## UAT Management (in orchestration context)
- [x] **Mono-branch**: no new screen; the bench and the unit tests are the gates of this part.

## Plan / Todo (lot-based)
- [ ] **Lot 0 — Bench files (C1 to C6b)**
  - [ ] C1: `nginx.conf`, `private-files.conf`, `installation.example.conf` (T1)
  - [ ] C2: `contract-vectors.json`, `README.md` (T6)
  - [ ] C3: `bench.mk`, `bench/run.sh`, `bench/installation.conf` (T1, T5)
  - [ ] C4a to C4d: `bench/sigv4.mjs`, `certs.mjs`, `lib.mjs`, `logs.test.mjs`, `pages.mjs`, `load.test.mjs`, `app.mjs`, `expect.mjs` (T1, T9)
  - [ ] C5: `bench/store.mjs`, `files.test.mjs`, `contract.test.mjs` (T2, T3, T4, T6)
  - [ ] C6a, C6b: `store.test.mjs`, `pages.test.mjs`, `browser.test.mjs`, `limits.test.mjs`, `ceilings.test.mjs`, `stop.test.mjs` (T2, T4, T5, T7, T8, T10)
- [ ] **Lot 1 — CI lane (C7)**
  - [ ] `private-files` lane of `artifacts-qualification`, run by `bench.mk` when artifacts files change
  - [ ] Packed list contains `nginx/`
  - [ ] Weakening corrections: 499 store code asserts no leaked header line; kept public header asserted by value; memory peak above 200 MiB fails the bench
- [ ] **Lot 2 — Signed GET (C8)**
  - [ ] `signGet`: store host check, key alphabet, signed range, 60 seconds, path and query only
  - [ ] Tests: signed output matches the nginx contract pattern, range is signed, wrong host and bad keys refused
- [ ] **Lot 3 — Proxy answer (C9)**
  - [ ] `proxy-answer`: renames type, cache and disposition to private names, drops length and ranges, CSP as input, refuses the six copied names and any other rule break
  - [ ] Tests: every contract vector, cache whitelist, generated weakened forms all refused
- [ ] **Lot 4 — Insertion mark (C10)**
  - [ ] `insertion-mark`: longest usable text ending at the place, ASCII-only case folding, UTF-8 BOM skipped, UTF-16 refused by its first bytes
  - [ ] Tests: corpus places, repeated text, accents, leading space, empty page
- [ ] **Lot N — Final validation**
  - [ ] `make scope-check` green for this branch file
  - [ ] Typecheck and lint of artifacts and pages in CI
  - [ ] Bench lane green in CI (`test-private-files`), artifacts and pages suites green
