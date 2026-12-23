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
  - `packages/cluster-mesh/src/messaging/**`
  - `packages/cluster-mesh/src/dossier-return/**`
  - `packages/cluster-mesh/tests/modules/registry.spec.ts`
  - `packages/cluster-mesh/tests/messaging-*.spec.ts`
  - `packages/cluster-mesh/tests/messaging-fixture.ts`
  - `packages/cluster-mesh/tests/messaging-durable-fixture.ts`
  - `packages/cluster-mesh/tests/messaging/**`
  - `packages/cluster-mesh/tests/dossier-return*.spec.ts`
  - `packages/cluster-mesh/tests/storage/postgres-messaging.spec.ts`
  - `packages/cluster-mesh/tests/storage/postgres-dossier-return.spec.ts`
  - `packages/cluster-mesh/design/M01-messaging.md`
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
  - `packages/remote/package.json` (BR36-EX4, `config.clusterMeshCandidate` only)
  - `package-lock.json` (BRRF-EX1, lockfile churn excepted from the 150-line ceiling)
  - `api/package-lock.json` (BRRF-EX1, lockfile churn excepted)
  - `ui/package-lock.json` (BRRF-EX1, lockfile churn excepted)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `packages/pages/**` (PR #1222 files)
  - `packages/comments/**` (for PR #1293 changes; #1292 merged on main)
  - `packages/artifacts/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `package-lock.json` (lockfile churn excepted from the 150-line commit ceiling)
  - `api/package-lock.json`
- **Exception process**:
  - [x] **BRRF-EX1** (conductor decision 19/12 21:1x, option (a) authorized) — the comments 0.5.0 bump requires the cluster-mesh peer/COMMENTS_RANGE widening, the C0 live-corpus pin refresh and the lock refresh; without them CI fails on `build-api-image` (npm ERESOLVE: cluster-mesh peer `^0.3.0 || ^0.4.0` vs workspace comments 0.5.0), on the four `validate-cluster-mesh` lanes (C0 frozen-M1 corpus pins in `comments-contract-boundaries.spec.ts`) and on `consumer-contracts`. Precedents: 074cfa474 (peer range widening + lock) and 0fcfe220d (COMMENTS_RANGE + live-corpus pins). Impact: `packages/cluster-mesh/package.json` (peer range + version — originally 0.31.5 → 0.31.6, rebased to 0.33.0 → 0.33.1 after PR #1296 merged on main; required by the `enforce-package-bump` CI gate because `src/modules/catalog.ts` and `src/memory/host-entry.ts` changed — the conductor's « do not bump unless a gate requires it » clause; PR #1293/rf-s36 carries its own 0.34.0 minor and rebases on main if it merges second), `packages/cluster-mesh/CHANGELOG.md` (0.33.1 entry), `packages/cluster-mesh/src/modules/catalog.ts` (COMMENTS_RANGE), `packages/cluster-mesh/src/memory/host-entry.ts` (publisher packageVersion), `packages/cluster-mesh/tests/comments-contract-boundaries.spec.ts` (live pins + migration-test reverse edits), `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json` + `package-lock.json` (tgz filename + version + peer-range metadata), root/api lockfiles. Rollback: revert the BRRF-EX1 commits, which restores the previous range, pins, version and locks.
  - [x] **BRRF-EX2** (Helium review 20/12 10:3x, REWORK item 3; conductor rework binding) — two commits exceed the 150-line ceiling and cannot be split without rewriting history (forbidden): `0eb09d9f1` (203 lines, S1 property tests — the enumerated 8,424-case property run is a single indivisible test table) and `a74280d57` (247 lines, recorded fixture 2 — a single recorded JSON payload copied verbatim from `sentropic-apps/fixtures/return-flow/`). Rollback: none needed; the commits are already pushed and history rewrite is forbidden. All other commits are ≤149 lines.
  - [x] **BRRF-EX3** (CI fix after the #1296 merge, 20/12 ~17:30) — PR #1296 added `packages/cluster-mesh/tests/workstation/package-surface.spec.ts` which hardcodes `expect(manifest.version).toBe('0.33.0')`. Our rebase bump to 0.33.1 (required by `enforce-package-bump`) breaks this assertion. Impact: `packages/cluster-mesh/tests/workstation/package-surface.spec.ts` (version assertion 0.33.0 → 0.33.1, 2 lines). Rollback: revert the commit, which restores the 0.33.0 assertion (but then `enforce-package-bump` fails on the version bump).
  - [x] **BR36-EX1** — Allow conditional path `package-lock.json`: refreshed via `make lock-root` (`packages/cluster-mesh` `0.31.5` -> `0.32.0`, then `0.33.0` -> `0.34.0` after PR #1296 merged on main, 1-line diff each; synced to `0.39.0` with main `#1292`/`#1294`) to satisfy the CI release-train lock-sync check in `changes`. Impact: root workspace lockfile matches `packages/cluster-mesh/package.json`; no dependency graph changes. Rollback: revert this commit (alongside the version bump if reverted).
  - [x] **BR36-EX2** — Allow conditional path `api/package-lock.json`: refreshed via `make lock-api` (`@sentropic/cluster-mesh` `0.31.5` -> `0.32.0`, then `0.32.0` -> `0.34.0`, synced to `0.39.0` with main `#1292`/`#1294`) to match `packages/cluster-mesh/package.json` and root `package-lock.json`. Impact: zero dependency graph changes. Rollback: revert the lock sync commit.
  - [x] **BR36-EX3** — Allow `packages/cluster-mesh/CHANGELOG.md` and `packages/cluster-mesh/tests/workstation/package-surface.spec.ts`: re-version 0.33.0 -> 0.34.0 (and later 0.39.0 above main 0.35.0/0.35.1). The CHANGELOG keeps both 0.39.0 and 0.35.1 entries; the workstation package-surface spec pins PR #1293's 5 subpath exports. Impact: version pins and surface assertions only, no behavior change. Rollback: revert the version bump commit.
  - [x] **BR36-EX4** — Allow one line of `packages/remote/package.json`: `config.clusterMeshCandidate` follows the cluster-mesh version (`0.48.3` -> `0.50.0`). `packages/remote/Makefile` and `verify-packed-consumer.mjs` refuse a candidate whose version differs; main does the same at each cluster-mesh bump (`4b0a3124a`). Impact: no source, dependency or published version change in Remote. Rollback: revert the version commit.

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

## PR #1293 — Feature: Return-Flow Durable Messaging Store & Dossier Registration (Lots S3a–c + S6)

### Objective
Implement durable SQLite and PostgreSQL backends for `@sentropic/cluster-mesh` messaging (behind the existing `ClusterMeshMessagingPort` and `NativeDrainCoordinatorPort` ports, lifting M01 D-A per owner directive) and the server-side dossier-return registration store and tool contract (lots S3a–c + S6).

### Scope / Guardrails
- Scope limited to `packages/cluster-mesh/**` and `BRANCH.md`.
- No changes to `packages/pages/**`, PR #1222 files, `packages/comments/**` (PR #1292), or HTTP routers (lot S4).
- Reuse the existing cluster-mesh SQLite (`openSqliteEngine`, `node:sqlite`) and PostgreSQL (`InjectedPgDriver`, serializable transactions) backend patterns — no new connection layer or dependency.
- Retention default (14 days, purge on close) is a configurable design default, not an owner decision.
- Make-only workflow, no direct Docker commands; `DOCKER_CONTEXT=kiri`; test containers with `--init`; tests under `nice -n 19`, at most 2 workers.
- Clone: `/home/antoinefa/src/sentropic/tmp/clones/rf-s36`, branch `feat/return-flow-messaging-store` from `origin/main` (`9c7a5c869`).
- Environment mapping: `ENV=test-rf-s36`, `API_PORT=9650`, `UI_PORT=5950`, `MAILDEV_UI_PORT=1650`, `ENV` last in every `make` command.
- Never `ENV=dev`, never `make clean-all`, never force-push, never rewrite history, no attribution trailer.
- Atomic commits under 150 lines (lockfile churn excepted); `git add <files>` and `make commit MSG="..."` as separate calls.
- All new text in English.

### Feedback Loop
- [ ] attention: Shared Pages + Remote instance takeover table inventory (9 new tables, created idempotently per SQLite DB or PostgreSQL schema): `cm_msg_schema_version`, `cm_msg_messages`, `cm_msg_mailboxes`, `cm_msg_deliveries`, `cm_msg_ack_tombstones`, `cm_msg_drains`, `cm_dossier_mailboxes`, `cm_dossier_registrations`, `cm_dossier_registration_releases`.
- [ ] attention: Owner lifted M01 D-A (2026-12-19): durable persistence uses cluster-mesh SQLite locally and PostgreSQL in the online cluster — the same backends as the memory module. Retention (14 days max, purge on close) is a configurable design default, not an owner decision.
- [ ] attention: F2 alignment: `nativeMessageId` helper emits `<commentId>@<editedAt|orig>@<live|archived>` and `sourceId` is per registration (`dossier-return:<registrationId>`), preventing producer deadlock on `invalid_batch` across edits/archives.
- [ ] attention: F4/F7/F8 alignment: mailboxes are keyed by `(ownerPrincipalId, relay)` with server-minted opaque IDs; requester stores only `{ instance, h2aSessionId }`; `proof` is forced/validated to `'native-required'`; close purges the registration's messages and deliveries (including leased deliveries); health counts expose `{ pending, oldestPendingAt, expiredSinceLastPop, quarantined }` with zero bodies.
- [ ] attention: F3 (Pages MCP resource audience binding) and HTTP/MCP pop+ack routes belong to lot S4 (next PR); `DossierReturnDrain` and `ReceiptStore` belong to lot S5.

### AI Flaky tests
- [ ] No AI flaky tests in scope.

### Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single cohesive PR combining S3a–c + S6 in `@sentropic/cluster-mesh`)
- [ ] **Multi-branch**
- Rationale: S3a–c and S6 share the same package (`@sentropic/cluster-mesh`), the same SQLite/PostgreSQL backend pair, and S6's close-with-purge directly calls S3's durable messaging purge.

### UAT Management (in orchestration context)
- [x] No UI changes; automated unit and PostgreSQL integration tests serve as lot gates.

### Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `rules/testing.md`, `REVIEW-opus.md`, `SUPPORT-PASS.md`, `carbon-output.md`, `REVIEW-decision-module-opus.md`.
  - [x] Confirm clone `/home/antoinefa/src/sentropic/tmp/clones/rf-s36` and branch `feat/return-flow-messaging-store` from `origin/main` `9c7a5c869`.
  - [x] Inspect `packages/cluster-mesh/src/messaging`, `storage/sqlite`, `storage/postgres`, `engram-memory`, `storage/identity`.
  - [x] Confirm port allocation `API_PORT=9650 UI_PORT=5950 MAILDEV_UI_PORT=1650 ENV=test-rf-s36` and `DOCKER_CONTEXT=kiri`.
  - [x] Confirm PR #1222 and PR #1292 file sets do not overlap with this branch.
  - [x] Record shared Pages + Remote table inventory in Feedback Loop.

- [x] **Lot 1 — S3a: Durable messaging schema, contracts & shared core**
  - [x] Add `src/messaging/durable-contracts.ts` (session abstraction, options, health counts, purge & owner-binding ports).
  - [x] Add `src/messaging/durable-schema.ts` (idempotent DDL for `cm_msg_messages`, `cm_msg_mailboxes`, `cm_msg_deliveries`, `cm_msg_ack_tombstones`, `cm_msg_drains` in SQLite and PostgreSQL dialects).
  - [x] Add `src/messaging/durable-sql-helpers.ts` (row decoders, byte accounting, expiry/tombstone cleanup helpers).
  - [x] Add `src/messaging/durable-messaging-store.ts` (put/pop/subscribe/ack/drain fence/importBatch/health/purge/owner-binding over the session port).
  - [x] Add `src/messaging/durable-drain-ops.ts` (acquire/renew/release/importBatch extracted to keep files compact).
  - [x] Update `src/messaging/index.ts` (types only — no eager `node:sqlite` or `pg` import in root barrel).

- [x] **Lot 2 — S3b: SQLite & PostgreSQL messaging backend bindings**
  - [x] Add `src/messaging/sqlite.ts` (`openSqliteMessagingStore` using `openSqliteEngine`, `node:sqlite`, `BEGIN IMMEDIATE`).
  - [x] Add `src/messaging/postgres.ts` (`createPostgresMessagingStore` using `InjectedPgDriver`, serializable tx with `40001`/`40P01` retry).
  - [x] Export `./messaging/sqlite` and `./messaging/postgres` in `packages/cluster-mesh/package.json`.

- [x] **Lot 3 — S3c: Shared messaging suites across in-memory, SQLite & PostgreSQL**
  - [x] Parameterize `tests/messaging-fixture.ts` and `tests/messaging-{core,core-depth,authorization,capacity-expiry,fail-closed,native-drain,handoff}.spec.ts` to run against in-memory and SQLite (and PostgreSQL when `CM_PG_URL` is set).
  - [x] Add `tests/messaging-durable.spec.ts` (restart durability, owner-principal fail-closed refusal on pop/ack/subscribe, workstation pop/ack-only port, schema-failure quarantine, health counts with zero bodies, purge incl. leased deliveries).
  - [x] Add `tests/storage/postgres-messaging.spec.ts` (enrols shared and durable messaging specs in CI postgres lane).

- [x] **Lot 4 — S6: Dossier-return registration store, backends & tool contract**
  - [x] Add `src/dossier-return/contracts.ts` (types, closed input validation, minimal requester `{ instance, h2aSessionId }`, `proof: 'native-required'`, opaque IDs, 14-day configurable default retention, F2 `nativeMessageId` and `sourceId` helpers).
  - [x] Add `src/dossier-return/schema.ts` (idempotent DDL for `cm_dossier_mailboxes`, `cm_dossier_registrations`, `cm_dossier_registration_releases`).
  - [x] Add `src/dossier-return/store.ts` (dialect-neutral server-side registration store: register with idempotency on `(artifactId, releaseId, relay)`, republish append, list/get, `hasOpenRegistration`, close with purge).
  - [x] Add `src/dossier-return/sqlite.ts` and `src/dossier-return/postgres.ts` (same backend pair as messaging and memory).
  - [x] Add `src/dossier-return/tools.ts` (`artifacts_dossier_return_register` and `artifacts_dossier_return_close` MCP tool definitions and fail-closed executors).
  - [x] Add `src/dossier-return/index.ts` and export `./dossier-return`, `./dossier-return/sqlite`, `./dossier-return/postgres` in `packages/cluster-mesh/package.json`.
  - [x] Add `tests/dossier-return-registration.spec.ts` and `tests/storage/postgres-dossier-return.spec.ts`.

- [x] **Lot 5 — Docs, version bump & quality gates**
  - [x] Update `packages/cluster-mesh/design/M01-messaging.md` noting D-A lifted by owner (2026-12-19) for SQLite/PostgreSQL backends.
  - [x] Bump `packages/cluster-mesh/package.json` version (strictly greater than npm published version).
  - [x] Run `make typecheck-cluster-mesh`, `make lint-cluster-mesh`, `make build-cluster-mesh` (`DOCKER_CONTEXT=kiri ENV=test-rf-s36`).
  - [x] Run `make test-cluster-mesh` on messaging and dossier-return specs (SQLite + in-memory).
  - [x] Run `make -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-test` on `tests/storage/postgres-messaging.spec.ts` and `tests/storage/postgres-dossier-return.spec.ts`.
  - [x] Run `make scope-check` before every commit.

- [ ] **Lot 6 — Final validation & PR**
  - [x] Push `feat/return-flow-messaging-store` and open ready (non-draft) PR (#1293) using `BRANCH.md` content plus the takeover table inventory.
  - [ ] Monitor PR CI via `gh` and resolve any branch-caused red jobs.
  - [ ] Run `make clean-node-modules`, `make -f Makefile -f packages/cluster-mesh/tests/storage/postgres.mk cluster-mesh-pg-down ENV=test-rf-s36`, and `make down ENV=test-rf-s36`.

- [x] **Lot 7 — Review fix round (Mistral CHANGES REQUESTED)**
  - [x] Add `cm_msg_schema_version` table and versioned migrations (`applyMessagingMigrations`, `MESSAGING_SCHEMA_VERSION = 2`) with additive `fence_lease_id` column and missing indexes (`lease_subscription_id`, `lease_id`, `lease_expires_at`, `expires_at`, `fence_lease_id`).
  - [x] Bound `cleanupDurableState` with `LIMIT` + set-based deletes and add `DurableCleanupScheduler` throttling (`cleanupBatchSize` / `cleanupIntervalMs`); remove N+1 purge loops and full-table `cm_msg_drains` scan.
  - [x] Wire `retentionMs` as storage `expires_at` ceiling without mutating wire payload; document `purgeRegistration` trust boundary in `durable-contracts.ts`.
  - [x] Add `tests/messaging-durable-evolution.spec.ts` and `tests/messaging-durable-cleanup.spec.ts`, enrolled in `tests/storage/postgres-messaging.spec.ts`.
  - [x] Sync `api/package-lock.json` via `make lock-api` (`@sentropic/cluster-mesh` `0.32.0`, `@sentropic/auth-hono` `0.19.3`, `BR36-EX2`).
  - [x] Check PR #1296 status before pushing: still open on 2026-12-20, so keep `0.32.0` until #1296 merges.

- [x] **Lot 8 — Re-version above main (PR #1296 merged, binding 20/12 11:5x)**
  - [x] Merge `origin/main` (PR #1296 workstation core, cluster-mesh 0.33.0) as a merge commit.
  - [x] Bump `packages/cluster-mesh/package.json` to `0.34.0` (next free minor above main `0.33.0`; adds API).
  - [x] Update dependent ranges: `catalog.ts` comments range `>=0.21.0 <0.35.0`, `registry.spec.ts` next unqualified minor `0.35.0`, `host-entry.ts` publisher `0.34.0`, packaging fixtures `0.34.0` tgz pins, `workstation/package-surface.spec.ts` manifest version `0.34.0`.
  - [x] Add `CHANGELOG.md` 0.34.0 entry (BR36-EX3).
  - [x] Sync root `package-lock.json` and `api/package-lock.json` to `0.34.0` (BR36-EX1/EX2).
  - [ ] Run publish-related checks bounded (typecheck, build, messaging/dossier-return tests).
  - [ ] Push once, watch CI green.

- [x] **Lot 9 — Resync + re-version above main 0.35.0 (binding 20/12 18:1x)**
  - [x] Merge `origin/main` (`de1610ddb`, PR #1282 gitlive-sloc, cluster-mesh 0.35.0) as a merge commit, no rebase/force.
  - [x] Resolve conflicts keeping both sides: BRANCH.md (keep this branch's plan), lockfiles (regenerate), CHANGELOG.md (both 0.39.0 and 0.35.0 entries), package.json (0.39.0), host-entry.ts (publisher 0.39.0), catalog.ts (comments range `>=0.21.0 <0.40.0`), registry.spec.ts (next unqualified minor `0.40.0`), packaging fixtures (0.39.0 tgz pins), package-surface.spec.ts (main's version-agnostic form).
  - [x] Re-version `packages/cluster-mesh/package.json` to `0.39.0` (allocation: #1298=0.36.0, #1300=0.37.0, #1292=0.38.0, #1293=0.39.0).
  - [x] Add `CHANGELOG.md` 0.39.0 entry (supersedes the 0.34.0 entry from Lot 8).
  - [x] Regenerate root `package-lock.json` and `api/package-lock.json` via `make lock-root` / `make lock-api` (both report "up to date" — lockfiles already in sync at 0.39.0 from merge resolution).
  - [x] Run publish-related checks bounded: `make typecheck-cluster-mesh`, `make lint-cluster-mesh` (0 errors), `make build-cluster-mesh`, `make test-cluster-mesh SCOPE=tests/messaging` (66 passed), `SCOPE=tests/dossier-return` (4 passed), `SCOPE=tests/modules` (108 passed), `SCOPE=tests/workstation` (32 passed).
  - [x] Push once, watch CI fully green (head `1d1c37bdf`, all jobs SUCCESS/SKIPPED).

- [x] **Lot 10 — Restore dropped subpath exports (Helium delta review CHANGES REQUESTED, binding 20/12 21:1x)**
  - [x] Restore the 5 PR #1293 subpath exports dropped by merge `bb494cfec5` in `packages/cluster-mesh/package.json`: `./messaging/sqlite`, `./messaging/postgres`, `./dossier-return`, `./dossier-return/sqlite`, `./dossier-return/postgres` — inserted after `./storage/sqlite`, alongside main's 6 `./workstation/*` exports; version stays `0.39.0`.
  - [x] Pin the 5 exports in `tests/workstation/package-surface.spec.ts` (new `EXPECTED_RETURN_FLOW_EXPORTS` block + dedicated test).
  - [x] Bounded checks: `make scope-check` PASS, `make test-cluster-mesh SCOPE=tests/workstation` (33 passed incl. new surface test), `make typecheck-cluster-mesh` PASS, `make build-cluster-mesh` PASS (dist artifacts match export paths), `make lint-cluster-mesh` (0 errors), `SCOPE=tests/messaging` (66 passed). Note: `SCOPE=tests/dossier-return` SQLite tests time out at 5000ms under `nice -n 19` in this lane — reproduced on clean HEAD `1d1c37bdf` (pre-existing, CI green on that head).

- [x] **Lot 11 — Resync with `origin/main` (#1292/#1294, cluster-mesh 0.35.1, comments 0.5.0)**
  - [x] Merge `origin/main` (`035d4dd65`) as a merge commit; keep cluster-mesh at `0.39.0` (above main `0.35.1`, avoiding open PRs `0.36.0`, `0.37.0`, `0.41.0`) and keep both 0.39.0 and 0.35.1 CHANGELOG entries.
  - [x] Keep all 5 PR #1293 subpath exports + main's widened `@sentropic/comments` peer range `^0.3.0 || ^0.4.0 || ^0.5.0` and `COMMENTS_RANGE`.
  - [x] Regenerate `package-lock.json` (`make lock-root`) and `api/package-lock.json` (`make lock-api`); preserve `@sentropic/contracts` registry URL and `@sentropic/comments` 0.5.0 registry URL/sha512 in `tests/packaging/fixtures/selected/package-lock.json` (verified against `origin/main`).
  - [x] Run `make typecheck-cluster-mesh`, `make lint-cluster-mesh` (0 errors), `make build-cluster-mesh`, and scoped cluster-mesh tests (`workstation`, `modules`, `comments-contract-boundaries`, `messaging`, `dossier-return`, `packaging/prepare-artifacts`, `packaging/artifacts-tuple`) on `ENV=test-resync-1293`. Note: root `make typecheck` / `make lint` stopped in `prepare-node-workspace` at `docker compose build api` due to read-only `/home/antoinefa/.docker/buildx/activity/`; CI covers full `api`/`ui`.
  - [ ] Commit via `make commit`, push (no force), report CI state, clean up `ENV=test-resync-1293`.

- [ ] **Lot 12 — Resync with `origin/main` (`a93c1d44e`, cluster-mesh 0.48.3) and re-version to 0.50.0 (owner decision 22/12)**
  - [x] Merge `origin/main` as a merge commit (`10b8f6259`): main's side for lockfiles, packaging fixtures and version pins; this branch's `BRANCH.md`; both CHANGELOG entries; the 5 PR #1293 subpath exports kept next to main's exports.
  - [x] Re-version cluster-mesh to `0.50.0` (`d3f5d0460`; npm published `0.48.3`, `0.49.0` allocated to #1304, earlier 0.39.0/0.44.x/0.45.x allocations void) and align every pin: comments leaf range `<0.51.0`, registry spec, publisher version, surface spec, selected fixture, both locks, Remote candidate (BR36-EX4).
  - [x] `make lock-root` and `make lock-api` report no drift: only the cluster-mesh version line differs from main. In the selected fixture lock, only the cluster-mesh tarball `resolved` differs from main.
  - [x] Static gates on `ENV=test-rf-s36`: `typecheck-cluster-mesh`, `lint-cluster-mesh`, `build-cluster-mesh`, `pack-cluster-mesh`, `typecheck-remote`, `lint-remote`, `scope-check` pass.
  - [x] Scoped `test-cluster-mesh` on `ENV=test-rf-s36`: `tests/messaging`, `tests/dossier-return`, `tests/modules`, `tests/packaging`, `tests/memory-host`, `tests/boundar`, `package-surface`, `dist-module-scope` and `comments-contract-boundaries` pass.
  - [x] `cluster-mesh-pg-test`: `postgres-dossier-return` 9 passed; `postgres-messaging` 93 passed when run alone, twice. A first run next to three other jobs had 2 failures, both expired delays (5 s test limit, 2 s connection limit).
  - [ ] CI green on the pushed head; cross-family delta review.
