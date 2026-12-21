# feat(comments): decision-dossier return flow — response-line grammar and decision-answer envelope (lots S1 + S2)

## Objective
- [ ] S1: move the response-line grammar (`responseLine()` formatter + `parseResponseLine()` parser, optional single leading `Réponse :` label) into `@sentropic/comments` as a browser-safe `./decision-answer` subpath, with the property tests from rhanka/h2a #1195/#1206 and the four F-4 cases from SUPPORT-PASS.
- [ ] S2: move the closed C7 validator, C5 binding (question map keeps `trackDecisionId`), C6.1 reducer and the deterministic `dra:` envelope-id logic from rhanka/h2a #1199/#1204 into the same subpath, with the failing-first tests, the recorded fixtures 1–2 and test 17 of #1206. `depositRelayEnvelope` stays in h2a.
- [ ] One wide coherent PR (owner: « Mutualiser les pr pour qu elles soient plus larges »); commits stay atomic, under 150 lines each.

## Scope / Guardrails
- [ ] Scope limited to `packages/comments/**`, the BRRF-EX1 cluster-mesh paths and `BRANCH.md`. No `packages/pages`, no file of sentropic PR #1222, no cluster-mesh tables (S3+S6 PR), no h2a runtime files.
- [ ] `./decision-answer` imports nothing outside its own pure modules: no `node:`, no hono, no zod (F13) — `responseLine()` runs in the Focus browser renderer.
- [ ] Make-only workflow, no direct Docker commands; `DOCKER_CONTEXT=kiri`; test containers with `--init`; tests under `nice -n 19`, at most 2 workers.
- [ ] `ENV=test-rf-s12`, ports API_PORT=9651 UI_PORT=5951 MAILDEV_UI_PORT=1651, `ENV` last in every make command.
- [ ] Never `ENV=dev`, never `make clean-all`, never force-push, never rewrite history, no attribution trailer.
- [ ] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/comments/src/decision-answer/**`
  - `packages/comments/src/index.ts`
  - `packages/comments/tests/decision-answer*.spec.ts`
  - `packages/comments/tests/fixtures/return-flow/**`
  - `packages/comments/package.json`
  - `packages/comments/CHANGELOG.md`
  - `packages/comments/README.md`
  - `packages/cluster-mesh/package.json` (BRRF-EX1)
  - `packages/cluster-mesh/CHANGELOG.md` (BRRF-EX1)
  - `packages/cluster-mesh/src/modules/catalog.ts` (BRRF-EX1)
  - `packages/cluster-mesh/src/memory/host-entry.ts` (BRRF-EX1, publisher packageVersion follows the 0.33.1 bump)
  - `packages/cluster-mesh/tests/comments-contract-boundaries.spec.ts` (BRRF-EX1)
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json` (BRRF-EX1, tgz filename follows the 0.33.1 bump)
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json` (BRRF-EX1, peer-range metadata + version/tgz lines)
  - `packages/cluster-mesh/tests/workstation/package-surface.spec.ts` (BRRF-EX3, version assertion follows the 0.33.1 bump)
  - `package-lock.json` (BRRF-EX1, lockfile churn excepted from the 150-line ceiling)
  - `api/package-lock.json` (BRRF-EX1, lockfile churn excepted)
  - `ui/package-lock.json` (BRRF-EX1, lockfile churn excepted)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `packages/pages/**` (PR #1222 files)
  - `packages/cluster-mesh/**` except the BRRF-EX1 paths listed in Allowed Paths (S3+S6 PR)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `package-lock.json` (lockfile churn excepted from the 150-line commit ceiling)
- **Exception process**:
  - [x] **BRRF-EX1** (conductor decision 19/12 21:1x, option (a) authorized) — the comments 0.5.0 bump requires the cluster-mesh peer/COMMENTS_RANGE widening, the C0 live-corpus pin refresh and the lock refresh; without them CI fails on `build-api-image` (npm ERESOLVE: cluster-mesh peer `^0.3.0 || ^0.4.0` vs workspace comments 0.5.0), on the four `validate-cluster-mesh` lanes (C0 frozen-M1 corpus pins in `comments-contract-boundaries.spec.ts`) and on `consumer-contracts`. Precedents: 074cfa474 (peer range widening + lock) and 0fcfe220d (COMMENTS_RANGE + live-corpus pins). Impact: `packages/cluster-mesh/package.json` (peer range + version — originally 0.31.5 → 0.31.6, rebased to 0.33.0 → 0.33.1 after PR #1296 merged on main; required by the `enforce-package-bump` CI gate because `src/modules/catalog.ts` and `src/memory/host-entry.ts` changed — the conductor's « do not bump unless a gate requires it » clause; PR #1293/rf-s36 carries its own 0.34.0 minor and rebases on main if it merges second), `packages/cluster-mesh/CHANGELOG.md` (0.33.1 entry), `packages/cluster-mesh/src/modules/catalog.ts` (COMMENTS_RANGE), `packages/cluster-mesh/src/memory/host-entry.ts` (publisher packageVersion), `packages/cluster-mesh/tests/comments-contract-boundaries.spec.ts` (live pins + migration-test reverse edits), `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json` + `package-lock.json` (tgz filename + version + peer-range metadata), root/api lockfiles. Rollback: revert the BRRF-EX1 commits, which restores the previous range, pins, version and locks.
  - [x] **BRRF-EX2** (Helium review 20/12 10:3x, REWORK item 3; conductor rework binding) — two commits exceed the 150-line ceiling and cannot be split without rewriting history (forbidden): `0eb09d9f1` (203 lines, S1 property tests — the enumerated 8,424-case property run is a single indivisible test table) and `a74280d57` (247 lines, recorded fixture 2 — a single recorded JSON payload copied verbatim from `sentropic-apps/fixtures/return-flow/`). Rollback: none needed; the commits are already pushed and history rewrite is forbidden. All other commits are ≤149 lines.
  - [x] **BRRF-EX3** (CI fix after the #1296 merge, 20/12 ~17:30) — PR #1296 added `packages/cluster-mesh/tests/workstation/package-surface.spec.ts` which hardcodes `expect(manifest.version).toBe('0.33.0')`. Our rebase bump to 0.33.1 (required by `enforce-package-bump`) breaks this assertion. Impact: `packages/cluster-mesh/tests/workstation/package-surface.spec.ts` (version assertion 0.33.0 → 0.33.1, 2 lines). Rollback: revert the commit, which restores the 0.33.0 assertion (but then `enforce-package-bump` fails on the version bump).

## Feedback Loop
- [ ] attention: F2 (SUPPORT-PASS) changes the `dra:` id to `sha256(artifactId|commentId|editedAt|live-or-archived)[0:24]`; S2 implements the corrected triple so an archive notice never overwrites the original in the inbox. The h2a-side consumer (H4) must adopt the same formula.
- [ ] attention: REVIEW-1195c m2/m3 are recorded choices, not defects: prose starting `D1 A —` binds (label carries the dash text), and `D1 — (commentaire : x)` is accepted (note on an unanswered decision). The H-6 receiver rule is "show, do not auto-record".
- [ ] attention: REVIEW-1204 residuals carried by name: two live answers after edit + newer answer (S2 reducer keeps the same-comment priority; the receiver rule lives in H-6), re-archive notice (S2 reducer: `archived` wins over `edited`), NaN guard on the prune floor (S8, poller side — out of this PR).
- [ ] acknowledge: F-4 case 3 (backtick-wrapped line) — pinned behaviour: strip one enclosing backtick pair before parsing (recommendation of SUPPORT-PASS).
- [ ] acknowledge: F-4 case 4 (multi-line prose followed by the line) — fail-closed: yields `[]`; the H-6 rule shows the raw body.

## Helium Review Fix Round (20/12 10:3x, REWORK)
- [x] **B1 (version/range)**: PR #1296 (cluster-mesh 0.33.0) MERGED on main (20/12 ~16:45). This branch merged origin/main and took the next free version above main: **0.33.1** (never backwards). `COMMENTS_RANGE = '^0.3.0 || ^0.4.0 || ^0.5.0'` is kept, and the catalog `range: '>=0.21.0 <0.34.0'` follows #1296. PR #1293 (0.34.0) is still OPEN and will rebase on main if it merges second.
- [x] **B2 (type-closed validator)**: `validateDecisionAnswerBody` now validates field TYPES and ranges, not only keys — non-string `federation`/`workspaceRef`/`artifactId`/`ledgerReleaseId`/`dedupeKey`/`requester.*`/`comment.commentId`/`comment.body`/`decisions[i].code`; non-boolean `isOwner`/`archived`/`bodyTruncated`; non-nullable-string `threadReleaseId`/`editedAt`/`optionCode`/`questionId`/`optionId`/`trackDecisionId`/`note`/`supersedes.editedAt`; non-integer/negative `otherCommentsSinceLast`; `comment.body` over the 8 KiB `BODY_CAP_BYTES`. Tests for each wrong-type case added in `decision-answer-envelope.spec.ts`.
- [x] **M3 (out-of-order supersede)**: `reduceDecisionAnswer` same-comment branch now checks `activity(delivered) < activity(incoming)` — a late replay of an unedited comment no longer supersedes a newer deposited edit. `localeCompare` replaced by plain code-unit comparison (UTC ISO strings). Regression test added in `decision-answer-reducer.spec.ts`.
- [x] **m4 (editedAt mapping)**: `decisionAnswerEnvelopeId` now maps `editedAt: null` to `'orig'` (consistent with `decisionAnswerDedupeKey`), not `''`.
- [x] **m6 (browser-safe guard)**: the F13 import-graph test now also catches side-effect imports (`import 'node:fs'`), dynamic imports (`import('node:fs')`) and `import 'hono'`/`import 'zod'`, not only `from '...'` forms.
- [ ] **m7 (lock snapshots)**: `package-lock.json:20484`, `ui/package-lock.json:155`, `packages/remote/package-lock.json:969` list `^0.3.0 || ^0.4.0` for `@sentropic/comments` — these are snapshots of PUBLISHED npm packages (the registry cluster-mesh that `packages/remote` and `ui` depend on), not workspace references. They reflect the actual published state and cannot be changed unilaterally; they will update naturally when the widened cluster-mesh is published and the dependents re-lock. No action taken.
- [ ] **m5 (isOwner enforcement in bindDecisions)**: recorded as a known boundary — `bindDecisions` does not filter non-owners; callers must filter before binding (the H-6 receiver rule). The fixture 2 test asserts `isOwner === false` for the guest comment. Out of scope for this PR (the receiver rule lives in H-6).
- [x] **CI fix (validate-cluster-mesh lazy lane)**: the source changes to `envelope.ts`/`binding.ts` changed the deterministic pack sha512 of `@sentropic/comments@0.5.0`. The `selected` fixture lock integrity was updated from `sha512-yH8I4h8…` to `sha512-C18T3heZ…`, then to `sha512-B36geIel…` after the Helium round-2 fix changed the pack bytes again — cross-checked against the CI `package-candidates` artifact (downloaded and verified with `openssl dgst -sha512`). The root/api lockfiles use workspace links and are unaffected.

## Helium Review Fix Round 2 (20/12 16:4x, CHANGES REQUESTED)
- [x] **Rebase on origin/main (20/12 ~23:00)**: PR #1282 (feat/gitlive-sloc, cluster-mesh 0.35.0) merged on main, making the PR CONFLICTING. Merged origin/main (merge commit), resolved conflicts, and took the next free version above main: **0.35.1** (was 0.33.1; progression: 0.31.6 → 0.33.1 after #1296 → 0.35.1 after #1282). `COMMENTS_RANGE = '^0.3.0 || ^0.4.0 || ^0.5.0'` preserved; catalog `range: '>=0.21.0 <0.36.0'` follows main. The `package-surface.spec.ts` version assertion was relaxed by main to `>= 0.33.0` (range check), so BRRF-EX3 is no longer needed. Ripple: `src/memory/host-entry.ts` publisher packageVersion 0.35.1, `tests/packaging/fixtures/selected/package.json` + `package-lock.json` tgz filename 0.35.1, root/api lockfiles.
- [x] **Blocking — same-timestamp archive supersede** (`binding.ts`): the strict `<` at the same-comment rule rejected archiving when `editedAt` does not advance (`null → null` or `T1 → T1`, `archived: false → true`), though F2 puts `live`/`archived` in the dedupe key for exactly that case and real Pages archives without bumping `editedAt` (recorded fixture 2). Fixed with a deterministic tie-break: a forward archive transition at EQUAL activity (`!delivered.archived && incoming.archived`) still supersedes with notice `archived`; a late replay that is strictly older, or equal-activity without the live→archived transition, supersedes nothing (M3 out-of-order protection kept). Tests added in `decision-answer-reducer.spec.ts`: same-timestamp archive with `editedAt: null`, same-timestamp archive with `editedAt` set (T1 → T1).
- [x] **Minor 2 — stale replay cross-comment fall-through** (`binding.ts`): a stale replay of a comment whose newer revision is already delivered now returns early (no cross-comment supersede), so an unedited replay of `c-1` can no longer supersede an older `c-0` on the same code. Test added in `decision-answer-reducer.spec.ts`.
- [x] **Minor 3 — F13 regex regression** (`decision-answer-response-line.spec.ts`): the static-import pattern again catches `export ... from 'node:...'` (`(?:import|export)\s+[^;]*?from\s+['"]node:`), and dynamic `import('hono'|'zod')` is now caught alongside `import('node:...')`.
- [x] **Minor 4 — `envelope.ts` requester array guard**: added `!Array.isArray(b.requester)` to the requester type-check block, consistent with the `comment`/`supersedes`/`decisions[i]` guards. Test added in `decision-answer-envelope.spec.ts` (`requester` as an array is rejected).
- [x] **Minor 5 — stale doc refs**: `packages/cluster-mesh/CHANGELOG.md` and `BRANCH.md` now state PR #1293 (rf-s36) carries **0.34.0** (verified on its head `28401c0c6`), not 0.32.0.
- [x] cluster-mesh version: rebased from 0.33.1 to **0.35.1** (next free above main's 0.35.0 after PR #1282 merged; required by the rebase, not by a src/ change this round).
- [x] **CI fix (validate-cluster-mesh lazy lane, round 2)**: the `binding.ts`/`envelope.ts` source changes altered the deterministic pack bytes of `@sentropic/comments@0.5.0`. The `selected` fixture lock integrity was updated from `sha512-C18T3heZ…` to `sha512-B36geIel…`, cross-checked by downloading the CI `package-candidates` artifact (run 50683677431) and running `openssl dgst -sha512` on `comments/sentropic-comments-0.5.0.tgz` — matches the CI-computed sibling sha512 exactly. The C0 source pins (`package.json`, `src/index.ts`) are unchanged (those files were not touched this round).

## AI Flaky tests
- [x] None expected. No AI path is touched; all tests are deterministic (enumerated fixtures, no runtime randomness).

## Orchestration Mode (AI-selected)
- [x] Mono-branch. One builder, one PR, one test cycle.

## UAT Management (in orchestration context)
- [x] No UI surface changes; UAT is the package test suite plus CI. Cross-review by Gemini Helium on the PR.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, the design set (REVIEW-opus, SUPPORT-PASS, carbon-output, C0–C12 contract, h4c-report) and the fixtures README.
  - [x] Read the source PRs #1195, #1206, #1199, #1204 in rhanka/h2a (`gh pr diff`, `git show` on the head refs).
  - [x] Confirm branch `feat/return-flow-grammar-envelope` at `9c7a5c869` (origin/main); worktree is the lane clone `tmp/clones/rf-s12`.
  - [x] Baseline green: `make build-comments` + `make test-comments` (16 files, 113 tests) with `DOCKER_CONTEXT=kiri ENV=test-rf-s12`.
  - [x] Environment mapping: `ENV=test-rf-s12`, API_PORT=9651, UI_PORT=5951, MAILDEV_UI_PORT=1651; `ENV` last; `DOCKER_CONTEXT=kiri`.
  - [x] Scope boundaries validated above; no exception needed.

- [x] **Lot 1 (S1) — response-line grammar in `@sentropic/comments`** (commits 2e78fc7ef, c96fbf648, 0eb09d9f1)
  - [x] `packages/comments/src/decision-answer/response-line.ts`: `optionCode`, `decisionCodes`, `formatOptionLabel`, `formatAnswerComment`, `responseLine`, `parseResponseLine` (with the optional single leading `Réponse :` label, NFC-normalized before matching), `ParsedAnswer`. Pure, browser-safe.
  - [x] `packages/comments/src/decision-answer/index.ts` + subpath export `./decision-answer` in `packages/comments/package.json`; root `index.ts` re-exports the grammar.
  - [x] `packages/comments/tests/decision-answer-response-line.spec.ts`: the #1195 property tests (round-trip, hostile labels/comments, newline separators, prose fail-closed, enumerated 8,424-case property run, phantom-answer and forged-note guards) + #1206 tests 8–9 (label accepted forms: NBSP, narrow NBSP, lowercase, no accent, no space before colon, newline after label; refused forms: repeated, misplaced, `Ma réponse :`, `Réponses :`, `Re:`, `;`, `::`) + the four F-4 cases (NFC vs NFD, Track reserved line `Réponse : aucune décision en attente` → `[]`, one enclosing backtick pair stripped, multi-line prose + line → `[]`).
  - [x] Import-graph test: `./decision-answer` sources contain no `node:`, hono or zod import (F13).
  - [x] Lot gate: `make typecheck-comments` + `make test-comments` (17 files, 127 tests) + `make build-comments` green.

- [x] **Lot 2 (S2) — validator, binding, reducer, envelope id**
  - [x] `packages/comments/src/decision-answer/envelope.ts`: `decisionAnswerEnvelopeId` (`dra:` + sha256 of `artifactId|commentId|editedAt|live-or-archived`, first 24 hex — F2 correction), `decisionAnswerDedupeKey`, `validateDecisionAnswerBody` (closed C7 schema; unknown field such as `ownerProof`/`answeredBy` or `attestation !== "none"` is a rejection), `capCommentBody` (8 KiB UTF-8 cap with `bodyTruncated`, code-point safe).
  - [x] `packages/comments/src/decision-answer/binding.ts`: `bindDecisions` (C5 order: archived → stale/unknown-release → unknown-code → unanswered → bound; question map keeps `trackDecisionId`) and the C6.1 reducer `reduceDecisionAnswer` (same-comment edit/archive always supersedes with notice `edited`/`archived`, `archived` wins on re-archive; cross-comment supersede only between `bound` decisions with notice `newer-answer`; non-bound never supersedes).
  - [x] `packages/comments/tests/fixtures/return-flow/`: recorded fixtures 1–2 copied from `sentropic-apps/fixtures/return-flow/` with their README.
  - [x] `packages/comments/tests/decision-answer-envelope.spec.ts`: the #1199 failing-first tests (bound answer binds both decisions; stale/unknown/null release never binds; closed schema rejects `ownerProof`/`answeredBy`/`attestation`; deterministic id collapses a redelivery and separates an archive notice; 8 KiB cap) + test 17 of #1206 (the real owner answer `Réponse : D1 A · D2 B` binds both decisions).
  - [x] `packages/comments/tests/decision-answer-reducer.spec.ts`: #1204 F-2/F-3 RED tests (edit after delivery supersedes with notice `edited`; archive after delivery supersedes with notice `archived`, re-archive keeps `archived`; a non-bound comment never supersedes a bound answer) + fixture-driven tests over recorded fixtures 1–2 (witness `threadReleaseId === publishedReleaseId` proves G1; the archived fixture comment binds `archived`; the stale fixture comment binds `stale-release`; an edit of the delivered answer supersedes with notice `edited`).
  - [x] Lot gate: `make typecheck-comments` + `make test-comments` (19 files, 149 tests) + `make build-comments` green.

- [x] **Lot 3 — Package release mechanics**
  - [x] Bumped `packages/comments/package.json` to `0.5.0` (minor: new exported subpath; registry version is 0.4.0) and added the CHANGELOG entry and the README surface line.
  - [x] `make pack-comments ENV=test-rf-s12` green (manifest guard PASS on 0.5.0).

- [x] **Lot 3b — BRRF-EX1: cluster-mesh peer compatibility with comments 0.5.0** (conductor decision 19/12 21:1x)
  - [x] Widen the `@sentropic/comments` peer range to `^0.3.0 || ^0.4.0 || ^0.5.0` in `packages/cluster-mesh/package.json` and `COMMENTS_RANGE` in `src/modules/catalog.ts`; add the CHANGELOG entry.
  - [x] Bump cluster-mesh 0.33.0 → 0.33.1 (patch): the `enforce-package-bump` CI gate requires a version bump for any `src/` change; the conductor's clause « do not bump unless a gate requires it » applies. Originally 0.31.5 → 0.31.6, then rebased to 0.33.0 → 0.33.1 after PR #1296 (0.33.0) merged on main. PR #1293 (rf-s36) carries its own 0.34.0 minor bump and rebases on main if it merges second — stated in the PR body. Ripple: `src/memory/host-entry.ts` publisher packageVersion, `tests/packaging/fixtures/selected/package.json` + `package-lock.json` tgz filename and version lines, root/api lockfiles (`make lock-root lock-api`).
  - [x] Refresh the C0 live-corpus pins and the migration-test reverse edits in `tests/comments-contract-boundaries.spec.ts` for the 0.5.0 manifest and the new `src/index.ts` bytes.
  - [x] Align the `tests/packaging/fixtures/selected/package-lock.json` cluster-mesh peer-range metadata line with the widened range (prepare-artifacts.spec.ts alignment gate).
  - [x] Pin the `@sentropic/comments` entry in the `selected` fixture lock to the CI sibling candidate: version 0.4.0 → 0.5.0, resolved URL, and integrity `sha512-B36geIel…` (updated after each Helium fix round changed the pack bytes; the sha512 of the CI `package-candidates` archive, cross-checked by downloading the artifact and running `openssl dgst -sha512` — deterministic pack proven; precedent c7e8fd239 on origin/main). The fixture `package.json` spec follows to 0.5.0. Required by the `validate-cluster-mesh (lazy)` lane's `siblings` lock-integrity check.
  - [x] Refresh the root and api lockfiles (`make lock-root lock-api`) for the widened range, the comments 0.5.0 workspace version and the cluster-mesh 0.33.1 workspace version. The ui lockfile keeps its own pinned cluster-mesh snapshot; no ui lock target exists and no CI gate reads its cluster-mesh peer range.
  - [x] Lot gate: `make scope-check` PASS C2, `make test-cluster-mesh` (320 files, 3326 tests green), `make typecheck-cluster-mesh` + `make lint-cluster-mesh` green, `make consumer-contracts-verify` with the real CI changes context (api/ui/cluster_mesh/comments true) returns ok:true (selection full, no problems), all under `DOCKER_CONTEXT=kiri ENV=test-rf-s12`.
  - [x] CI verification of the `validate-cluster-mesh` lanes, `build-api-image` and `enforce-package-bump` on the final head — all green (104 SUCCESS, 36 SKIPPED, 0 FAILURES).

- [x] **Lot 4 — Final validation and PR**
  - [x] Full gate: `make typecheck-comments`, `make test-comments` (19 files, 149 tests), `make build-comments`, `make pack-comments` all green under `nice -n 19`, `DOCKER_CONTEXT=kiri`, `ENV=test-rf-s12`.
  - [x] `make scope-check ENV=test-rf-s12` clean (PASS C2) before the commits.
  - [x] Push, open the PR ready (not draft) with this BRANCH.md as the body, watch CI with `gh`, fix every red job this branch causes.
  - [x] Drive to merge-ready: pushed, CI green (104 SUCCESS, 36 SKIPPED, 0 FAILURES), every review finding closed. Do NOT merge — the conductor merges on the stp-apps recommendation.
  - [ ] Cleanup: `make clean-node-modules`, `make down ENV=test-rf-s12`, purge test image tags.

---

# Feature: Node 26 compatibility and base-images dispatcher (PR1)

## Objective
Wire the `rhanka/base-images` reusable dispatcher (dry-run) with a base-image guard test, and land Node 26 compatibility without rebasing application images yet (review PR plan items 0 and 1).

## Scope / Guardrails
- Scope limited to PR plan items 0 and 1 from `REVIEW-opus55.md`.
- No application image rebases (`scw-tem-mock`, `auth-idp/web`, `e2e`, `ui`, `api`, `sandbox-node`).
- Published package `engines` stay unchanged.
- Make-only workflow, Docker-first, `DOCKER_CONTEXT=kiri`, `ENV=test-node26` last.
- Ports: `API_PORT=9741 UI_PORT=6041 MAILDEV_UI_PORT=1741`.
- Atomic commits <=150 lines; selective `git add` then separate `make commit MSG="..."`.
- Zero Python; zero attribution trailers; never rebase/force.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `scripts/ci/check-base-images.mjs`
  - `scripts/ci/check-base-images.test.mjs`
  - `scripts/ci/base-images-allowlist.json`
  - `scripts/ci/ci-lockfile-installs.test.mjs`
  - `scripts/ci/package-qualification-dag.test.mjs`
  - `scripts/ci/seat-custody/Makefile`
  - `scripts/ci/seat-custody/package.json`
  - `scripts/ci/tool-locks.json`
  - `scripts/publish-api-image.sh`
  - `scripts/security/hono-node-server-image.sh`
  - `.security/ci-lockfile-installs.mk`
  - `packages/skills/package.json`
  - `package-lock.json`
  - `packages/cluster-mesh/packaging.mk`
  - `packages/local-scheduler/Dockerfile.systemd-ci`
  - `apps/auth-idp/web/Dockerfile`
  - `deploy/ci/idp-identity-sync/workflow.selftest.mjs`
  - `deploy/ci/preprod-a4/targets.mk`
  - `packages/cluster-mesh/tests/**`
  - `packages/cluster-mesh/src/workstation/lane-pilot/admission.ts`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `api/package-lock.json`
  - `packages/local-scheduler/package.json`
  - `packages/local-scheduler/src/allowlist.ts`
  - `tools/memory-mcp-l5/tests/lock-fingerprint.test.mjs`
  - `tools/memory-mcp-l5/artifacts/**`
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `api/Dockerfile`
  - `ui/Dockerfile`
  - `e2e/Dockerfile`
  - `tools/scw-tem-mock/Dockerfile`
  - `apps/sandbox-node/k8s/Dockerfile`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `Makefile`
  - `.github/workflows/**`
- **Exception process**:
  - [x] `BRN26-EX1` — `Makefile`: switch runner/lock image variables to `ghcr.io/rhanka/base/node-dev:26`, bump `isolated-vm@6.1.2` to `isolated-vm@7.0.2`, add `LOCAL_SCHEDULER_SYSTEMD_NODE_IMAGE`, add `-u 0:0` on `ci-dossier-tools` chown, and wire `check-base-images`. Rationale: make-only rule and PR1 scope. Impact: matches CI `global` filter. Rollback: `git revert`.
  - [x] `BRN26-EX2` — `.github/workflows/**`: add `.github/workflows/base-images-dispatch.yml`, wire `check-base-images` in `validate-publishable-manifests`, add the Node 24.15 consumer leg in `validate-cluster-mesh`, and bump `actions/setup-node` to `'26'` in `email-code-hmac-secret.yml`, `idp-session-secret.yml`, `idp-workload-secret.yml`. Rationale: PR1 scope items 0 and 1. Impact: CI workflows only. Rollback: `git revert`.
  - [x] `BRN26-EX3` — `packages/cluster-mesh` BusyBox `flock` fix (`0.37.0 -> 0.39.0`, skipping `0.38.x` reserved for modal-hints fix): `node:24-bookworm-slim` lacked `/usr/bin/git` (skipping `lane-pilot-supervisor.spec.ts:116`), whereas `ghcr.io/rhanka/base/node-dev:26` ships `/usr/bin/git` plus BusyBox `flock` 1.38.0 (which rejects `--exclusive --timeout 30`, `-w`, and `--version`). Switch `createFileCapacityAdmission` to `-x -n 3` with a bounded 30s retry loop using injectable `now`/`sleepMs`, probe `flock -x -n 3` in `HAS_FLOCK`, add contention wait/timeout unit tests, sync with `origin/main` (#1300, `0.37.0`), update `catalog.ts` comments range (`<0.40.0`) and `registry.spec.ts` (`0.40.0`), and bump `cluster-mesh` to `0.39.0`. Rollback: `git revert`.

## Feedback Loop
- [x] `BRN26-EX1` (`acknowledge`): `Makefile` authorized by owner task prompt.
- [x] `BRN26-EX2` (`acknowledge`): `.github/workflows/**` authorized by owner task prompt.
- [x] `BRN26-PROBE-1` (`acknowledge`): `buffer-equal-constant-time@1.0.1` probed on `ghcr.io/rhanka/base/node-dev:26` (`v26.15.0`): `require("buffer").SlowBuffer` is `undefined`; direct `require("buffer-equal-constant-time")` throws `TypeError: Cannot read properties of undefined (reading 'prototype')` at `index.js:37:35`. Sole dependent in `package-lock.json` and `api/package-lock.json` is `jwa@2.0.1`, which guards behind `'timingSafeEqual' in crypto` and never loads `buffer-equal-constant-time` on Node 26 (`require("google-auth-library")`, `require("jws")`, and `jwa("HS256").verify(...)` all pass). No newer npm release exists (`1.0.1` is latest); no unvetted override added.
- [x] `BRN26-PROBE-2` (`acknowledge`): `isolated-vm@7.0.2` tested on `ghcr.io/rhanka/base/node-dev:26` (`v26.15.0`) with `--ignore-scripts` and zero Python: prebuilds include `abi137` and `abi147` for both `glibc` and `musl` on `linux-x64`; `evalSync("1+2")` returns `3`.
- [x] `BRN26-L5-1` (`acknowledge`): `MEMORY_L5_NODE_IMAGE` stays frozen at `node:24-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6` per `spec/evidence/memory-mcp-l5/l0-freeze.json` and `tools/memory-mcp-l5/runtime.mjs`. `IDP_SYNC_NODE_IMAGE` stays pinned to `node:24-bookworm-slim` for `deploy/ci/idp-identity-sync/idp-sync.selftest.mjs:333`.
- [x] `BRN26-Q0-1` (`acknowledge`): Verified `@sentropic/engram-live@0.2.0-pre.1` inside `make test-cluster-mesh SCOPE=tests/storage/qualification-q0.spec.ts ENV=test-node26` with `8c25f7e9c7`'s `qualification-fixture.ts` restored: `createSafeGitExecutor({ gitExecutable: gitBin })` throws `Error: live-git: a resolved Git executable path is required` at `dist/git-executor.js:215:15` because `SafeGitOptions` expects `{ gitPath: string }`, and `SafeGitExecutor` (`probe`, `run`, `blame`, `assertNoConfigIncludes`, `probeNoConfigIncludes`) does not implement `GitProcessPort.start(launch: GitLaunch)`. On `node:24-bookworm-slim`, `git` was absent so `detectGitExecutable()` returned `null`; on `base/node-dev:26`, `/usr/bin/git` is present and exposes the broken branch removed in `3ac73dc025`.
- [x] `BRN26-SIZE-1` (`acknowledge`): Mechanical regeneration commits `b848680987` and `a50226d6b0` (`tools/memory-mcp-l5/artifacts/**`) and single-concern Makefile uid passthrough commit `886c10d40b` exceed the 150-line guideline as generated/mechanical changes.
- [x] `BRN26-SCOPE-1` (`acknowledge`): Per sentropic-apps move order, `scripts/publish-api-image.sh:13` default bump was reverted; `api/Dockerfile` and `ui/Dockerfile` allowlist entries remain (required for guard to pass on `main`) with `owner: "sentropic-apps legacy move"`. `HONO_NPM_IMAGE` (`Makefile:758`) and `scripts/security/hono-node-server-image.sh` only mount npm read-only for inspection (and power `test-security-sca-gate*` and `test-%-security-sca`); they do not change the api production artifact.

## AI Flaky tests
- [x] None declared.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: Single PR1 branch `feat/node26-compat` covering items 0 and 1.

## UAT Management (in orchestration context)
- [x] Not applicable (no UI surface changes).

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify branch `feat/node26-compat` at `origin/main` (`c5d109b613`).
  - [x] Probe `isolated-vm@7.0.2` and `buffer-equal-constant-time@1.0.1` on `base/node-dev:26` (`v26.15.0`).
  - [x] Declare `BRN26-EX1` and `BRN26-EX2` scope exceptions.
  - [x] Confirm `ENV=test-node26`, `API_PORT=9741`, `UI_PORT=6041`, `MAILDEV_UI_PORT=1741`, `DOCKER_CONTEXT=kiri`.

- [x] **Lot 1 — Base-images dispatcher and guard (item 0)**
  - [x] Add `.github/workflows/base-images-dispatch.yml` (cron `41 6 * * *`, `workflow_dispatch`, `dry-run: true`).
  - [x] Add `scripts/ci/base-images-allowlist.json`, `scripts/ci/check-base-images.mjs`, `scripts/ci/check-base-images.test.mjs`.
  - [x] Pin `apps/auth-idp/web/Dockerfile` existing `node:24-alpine` tag to digest (no rebase to Node 26).
  - [x] Pin `packages/local-scheduler/Dockerfile.systemd-ci` default `NODE_IMAGE` to existing Debian digest.
  - [x] Wire `check-base-images` in `Makefile` and `.github/workflows/ci.yml`.
  - [x] Lot gate: `make check-base-images ENV=test-node26`.

- [x] **Lot 2 — Node 26 compatibility without image rebases (item 1)**
  - [x] Upgrade `isolated-vm` `6.1.2` to `7.0.2` in `packages/skills/package.json`, `package-lock.json`, `Makefile`, and `scripts/ci/tool-locks.json`.
  - [x] Add `LOCAL_SCHEDULER_SYSTEMD_NODE_IMAGE` in `Makefile` for `systemd-ci`.
  - [x] Move runner and lock images to `ghcr.io/rhanka/base/node-dev:26@sha256:11975b72663ddc26496810c2619c41b4cdd398ec5bade50847f222264242f2dd`.
  - [x] Add Node 24.15 consumer leg next to Node 22 leg in `validate-cluster-mesh` and update `scripts/ci/package-qualification-dag.test.mjs`.
  - [x] Bump `actions/setup-node` to `'26'` in `email-code-hmac-secret.yml`, `idp-session-secret.yml`, `idp-workload-secret.yml`.
  - [x] Update `scripts/ci/seat-custody/package.json` and `scripts/ci/seat-custody/Makefile`.
  - [x] Lot gate:
    - [x] `ci-lockfile-installs.test.mjs` (31/31 pass on Node 26; `buildx` activity dir read-only in sandbox)
    - [x] `make typecheck-skills ENV=test-node26`
    - [x] `make test-skills ENV=test-node26` (136/136 pass)
    - [x] `make test-publishable-manifests ENV=test-node26` (163/163 pass)
    - [x] `make test-ci-package-qualification-dag ENV=test-node26`
    - [x] `make test-ci-static test-ci-expected-results ENV=test-node26` (12/12 + 30/30 pass)
    - [x] `make test-ci-seat-contract ENV=test-node26` (101/102; unrelated `security-report-control.yml` preflight check, `base-images-dispatch.yml` passes)

- [ ] **Lot 3 — L5 fingerprint & final validation**
  - [x] Update `tools/memory-mcp-l5/tests/lock-fingerprint.test.mjs` and regenerate `tools/memory-mcp-l5/artifacts/pre-candidate-manifest.json` (`85d9cc71...`).
  - [x] Run `make check-base-images ENV=test-node26` (7/7 pass) and `check-no-python` (13/13 pass, zero Python).
  - [x] Confirm published package `engines` are unchanged (only `packages/skills/package.json` `isolated-vm: 6.1.2 -> 7.0.2`).
  - [x] Fix `lane-pilot-supervisor.spec.ts:116` BusyBox `flock` failure on `base/node-dev:26` (`admission.ts` `-x -n 3` bounded 30s retry loop with injectable `now`/`sleepMs`, BusyBox-safe `HAS_FLOCK` probe, contention wait/timeout tests, merge `origin/main` #1300, bump `cluster-mesh` to `0.39.0`).
  - [ ] Push branch, open PR to `main`, drive CI to fully green.
