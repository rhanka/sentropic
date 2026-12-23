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
  - `packages/chat-core/package.json` (PR #1304)
  - `packages/chat-core/src/index.ts` (PR #1304)
  - `packages/chat-core/tests/node-imports.mjs` (PR #1304)
  - `packages/chat-core/tests/packed-exports.test.ts` (PR #1304)
  - `packages/chat-core/tests/runtime/chat-core-host.spec.ts` (PR #1304)
  - `packages/cluster-mesh/src/storage/index.ts` (PR #1304)
  - `packages/cluster-mesh/tests/modules/registry.spec.ts` (PR #1304)
  - `packages/cluster-mesh/tests/fixtures/train.ts` (PR #1304)
  - `packages/cluster-mesh/tests/packaging/lib-exports.spec.ts` (PR #1304)
  - `packages/cluster-mesh/tests/lib-exports.test.ts` (PR #1304)
  - `packages/cluster-mesh/tests/compile/contract.spec.ts` (PR #1304)
  - `packages/cluster-mesh/tests/compile/fixtures/execution-node-contract.ts` (PR #1304)
  - `packages/llm-gateway/package.json` (PR #1304)
  - `packages/llm-gateway/tests/packed-exports.test.ts` (PR #1304)
  - `packages/chat-ui/tests/fixtures/production-widget-snippets.ts` (PR #1304)
  - `packages/chat-ui/tests/fixtures/chat-widget-snippets.svelte` (PR #1304)
  - `packages/chat-server/package.json` (PR #1304, via `BRLX-EX1`)
  - `packages/chat-ui/package.json` (PR #1304, via `BRLX-EX1`)
  - `packages/chat-ui/tests/chat-conversation.spec.ts` (PR #1304, via `BRLX-EX1`)
  - `packages/chat-ui/tests/documents-module.spec.ts` (PR #1304, via `BRLX-EX1`)
  - `packages/cowork-bridge/package.json` (PR #1304, via `BRLX-EX1`)
  - `packages/cowork-desktop/package.json` (PR #1304, via `BRLX-EX1`)
  - `api/tests/unit/gateway-package-version.test.ts` (PR #1304, via `BRLX-EX2`)
  - `packages/remote/package.json` (PR #1304, `config.clusterMeshCandidate` and `config.chatServerCandidate` only, via `BRLX-EX3`: they follow the package versions)
  - `.github/workflows/ci.yml` (PR #1304, line 1386 only, via `BRLX-EX1`)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `packages/pages/**` (PR #1222 files)
  - `packages/cluster-mesh/**` except the BRRF-EX1 and PR #1304 paths listed in Allowed Paths (S3+S6 PR)
  - `apps/sandbox-node/**` (PR #1304)
  - `plan/NN-BRANCH_*.md` (except this branch file)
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

# Feature: Export deep-imported library subpaths and remove reverse dependencies (PR #1304, `feat/lib-export-surface`)

## Objective
Expose the missing public exports in `@sentropic/chat-core` (`0.4.0`), `@sentropic/cluster-mesh` (`0.40.0`), and `@sentropic/llm-gateway` (`0.27.0`), verify each new subpath from packed tarballs, and remove the two library-test reverse dependencies onto `ui/src` and `apps/sandbox-node/src` so the legacy app can consume published npm versions from `sentropic-apps` (spec: `INVENTORY.md` §2, §6 PR 2 and PR 4).

## Scope / Guardrails
- Scope limited to `packages/chat-core/**`, `packages/cluster-mesh/**`, `packages/llm-gateway/**`, `packages/chat-ui/tests/fixtures/**`, and `BRANCH.md`.
- No changes to `api/`, `ui/`, or `apps/sandbox-node/src/contract.ts`.
- Make-only workflow, Docker-first, `ENV=test-lib-exports` as last argument; never `ENV=dev`.
- Atomic commits <=150 lines via `make commit MSG="..."` with selective `git add`.
- No AI attribution trailers; zero Python.
- All new text in English.

## Feedback Loop (PR #1304)
- `attention` (`BRLX-NOTE1`, 2026-12-20): `@sentropic/cluster-mesh` bumped `0.35.0 -> 0.40.0` per conductor instruction because open PRs hold `0.36.0–0.39.0` (#1298 = `0.36.0`, #1300 = `0.37.0`). Internal pins in `src/memory/host-entry.ts`, `src/modules/catalog.ts` (`comments` range `<0.41.0`), `tests/modules/registry.spec.ts`, and `tests/packaging/fixtures/selected/package{,-lock}.json` updated to match `0.40.0` following commit `9d1c97edb8`.
- `attention` (`BRLX-NOTE2`, 2026-12-20): `packages/cluster-mesh/tests/compile/contract.spec.ts` uses a local snapshot fixture (`tests/compile/fixtures/execution-node-contract.ts`) mirroring the frozen S1-T0 contract declarations asserted by the test rather than moving `apps/sandbox-node/src/contract.ts`. Temporary drift is bounded until PR 3 packages the contract.
- `attention` (`BRLX-NOTE3`, 2026-12-20): `packages/llm-gateway/package.json` already exports `./auth` pointing to `./dist/caller-auth/service-auth.js`; `./caller-auth/service-auth` is added as an explicit alias alongside `./auth`. `packages/cluster-mesh/package.json` already exports `./engram-live` pointing to `./dist/live/index.js`; `./live` is added as an explicit alias alongside `./engram-live`.
- `attention` (`BRLX-NOTE4`, 2026-12-20): `harness` CLI is not installed on PATH in this clone; branch and scope verified manually via `git branch --show-current` and `git diff --name-only`.
- `acknowledge` (`BRLX-EX1`, 2026-12-20): Minor bump of `@sentropic/chat-core` to `0.4.0` causes `npm ci` (`install-internal-packages`) and `qualify-chat-pair` to fail with `ERESOLVE` because `chat-server`, `chat-ui`, `cowork-bridge`, and `cowork-desktop` declare `"@sentropic/chat-core": "^0.3.0"`. Exception widens those ranges to `"^0.3.0 || ^0.4.0"` with patch bumps (`0.4.2`, `1.3.1`, `0.2.1`, `0.2.3`) to satisfy `publishable-manifests.mjs` exact-artifact guard, updates matching version assertions and `.github/workflows/ci.yml:1386` (`sentropic-chat-ui-1.3.1.tgz`), and syncs workspace entries in `package-lock.json`, `api/package-lock.json`, and `ui/package-lock.json`. Rollback: revert the compatibility commit and lockfile sync commit.
- `acknowledge` (`BRLX-EX2`, 2026-12-20): `api/tests/unit/gateway-package-version.test.ts:20` asserts the exact workspace version of `@sentropic/llm-gateway` (`'0.26.4'`); updated to `'0.27.0'` (test assertion only, no `api/src` change). Rollback: revert commit.
- `acknowledge` (`BRLX-EX3`, 2026-12-23): `packages/remote/package.json` fields `config.clusterMeshCandidate` and `config.chatServerCandidate` follow cluster-mesh `0.49.0` and chat-server `0.5.1`; `packages/remote/Makefile` refuses a candidate whose version differs. Impact: two lines, no runtime change. Rollback: revert the lines.
- `acknowledge` (`BRLX-NOTE5`, 2026-12-21): Resynced with `origin/main` (`#1292` merged `cluster-mesh` `0.35.1` and `comments` `0.5.0`; `#1294` was already merged on this branch). Kept `cluster-mesh` `0.40.0`, adopted `comments` `0.5.0` and peer range `^0.3.0 || ^0.4.0 || ^0.5.0`, regenerated lockfiles via make targets (`selected` fixture keeps `@sentropic/contracts` registry URL).
- `acknowledge` (`BRLX-NOTE6`, 2026-12-21): Resynced with `origin/main` at `15d7165bba` (`#1303` node26-compat, `#1309` cluster-mesh-engram-0.36). Took main's `cluster-mesh` `0.44.0` untouched (version allocated by conductor before merge; npm already publishes `0.44.0`), main's internal pins (catalog comments range `<0.45.0`, host-entry packageVersion, registry probe `0.45.0`, selected fixture tgz `0.44.0` + contracts `0.3.3`) and kept this PR's pins (`llm-gateway` `0.27.0` in the selected fixture, `./live` export). Other package versions unchanged and still strictly above npm (verified 2026-12-21: `chat-core` `0.4.0` > `0.3.5`, `llm-gateway` `0.27.0` > `0.26.4`, `chat-server` `0.4.2` > `0.4.1`, `chat-ui` `1.3.1` > `1.3.0`, `cowork-bridge` `0.2.1` > `0.2.0`, `cowork-desktop` `0.2.3` > `0.2.2`).
- `acknowledge` (`BRLX-NOTE7`, 2026-12-23): Round-2 resync with `origin/main` (`a93c1d44e6`, 906 commits: #1333 cluster-mesh `0.48.3` dist module scope, #1329 joint heap margin). Merge conflicts limited to `BRANCH.md` (kept branch file), `packages/chat-server/package.json` (main `0.5.0` kept, widened `@sentropic/chat-core` peer kept by rerere), and `package-lock.json`/`api/package-lock.json` (main content + PR workspace pins). Owner decision 22/12: all prior cluster-mesh allocations void; conductor allocation for this PR is `0.49.0`, strictly above the `0.48.x` line. This PR still touches `packages/cluster-mesh/src/storage/index.ts`, so cluster-mesh moves `0.48.3 -> 0.49.0` with every pin aligned: `package.json`, `CHANGELOG.md` (`0.49.0` entry), `src/memory/host-entry.ts` publisher `packageVersion`, `src/modules/catalog.ts` comments range `<0.50.0`, `tests/modules/registry.spec.ts` next-minor probe `0.50.0`, `tests/packaging/fixtures/selected/package{,-lock}.json` tgz `0.49.0` (contracts `resolved` byte-identical to main), `tests/workstation/package-surface.spec.ts` `0.49.0`, root/api locks regenerated via `make lock-root lock-api` (2 lines each). `chat-server` moves `0.4.2 -> 0.5.1` (main `0.5.0`, npm `0.4.1`) keeping the widened peer. Still above npm/main: `chat-core` `0.4.0` > `0.3.5`, `llm-gateway` `0.27.0` > `0.26.4`.

## AI Flaky tests (PR #1304)
- None expected; no AI tests touched in this branch.

## Orchestration Mode (PR #1304)
- [x] **Mono-branch + cherry-pick** (single clone, independent small package changes, single test/CI cycle)
- [ ] **Multi-branch**
- Rationale: All five items are small, orthogonal library changes in one PR (`feat/lib-export-surface`).

## UAT Management (PR #1304)
- Not applicable (no UI runtime changes; library exports and test fixtures only).

## Plan / Todo (lot-based, PR #1304)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `rules/testing.md`, and `INVENTORY.md`.
  - [x] Confirm clone `/home/antoinefa/src/sentropic/tmp/clones/lib-exports` on branch `feat/lib-export-surface`.
  - [x] Verify published npm versions (`chat-core@0.3.5`, `cluster-mesh@0.33.0`, `llm-gateway@0.26.4`).
  - [x] Confirm scope boundaries (`Allowed`/`Forbidden`/`Conditional`).
  - [x] Create `BRANCH.md` from `plan/BRANCH_TEMPLATE.md`.

- [x] **Lot 1 — `@sentropic/chat-core` exports (0.4.0)**
  - [x] Re-export `./live-document-port.js` and `./assistant-rounds.js` in `packages/chat-core/src/index.ts`.
  - [x] Add `./live-document-port` and `./assistant-rounds` to `packages/chat-core/package.json` exports and bump `0.3.5 -> 0.4.0`.
  - [x] Classify both subpaths under `node` in `packages/chat-core/tests/node-imports.mjs`.
  - [x] Add packed-tarball consumer test `packages/chat-core/tests/packed-exports.test.ts`.

- [x] **Lot 2 — `@sentropic/cluster-mesh` exports (0.40.0)**
  - [x] Re-export `StorageScope` and `validateStorageScope` in `packages/cluster-mesh/src/storage/index.ts`.
  - [x] Add `./live` export (`./dist/live/index.{d.ts,js}`) to `packages/cluster-mesh/package.json` and bump `0.35.0 -> 0.40.0`.
  - [x] Align internal pins (`src/memory/host-entry.ts`, `src/modules/catalog.ts`, `tests/modules/registry.spec.ts`, `tests/packaging/fixtures/selected/package{,-lock}.json`).
  - [x] Add packed-tarball consumer tests (`tests/lib-exports.test.ts` and `tests/packaging/lib-exports.spec.ts`).

- [x] **Lot 3 — `@sentropic/llm-gateway` exports (0.27.0)**
  - [x] Add `./caller-auth/service-auth` and `./native-lifecycle` exports to `packages/llm-gateway/package.json` and bump `0.26.4 -> 0.27.0`.
  - [x] Add packed-tarball consumer test `packages/llm-gateway/tests/packed-exports.test.ts`.

- [x] **Lot 4 — Reverse-dependency fixes**
  - [x] Extract verbatim snippets from `ui/src/lib/components/ChatWidget.svelte` to `packages/chat-ui/tests/fixtures/chat-widget-snippets.svelte` and update `production-widget-snippets.ts`.
  - [x] Add local frozen contract fixture `packages/cluster-mesh/tests/compile/fixtures/execution-node-contract.ts` and update `packages/cluster-mesh/tests/compile/contract.spec.ts`.

- [ ] **Lot 5 — Final validation & PR**
  - [x] Run `make typecheck-chat-core build-chat-core test-pkg-chat-core ENV=test-lib-exports` (typecheck/build passed; `node-imports.test.ts`, `chat-core-host.spec.ts`, and `packed-exports.test.ts` passed; full run hit host Docker seccomp `kill EACCES` on Vitest forks teardown).
  - [x] Run `make typecheck-cluster-mesh lint-cluster-mesh build-cluster-mesh ENV=test-lib-exports` (0 errors) and scoped `make test-cluster-mesh` (`lib-exports.test.ts`, `compile/contract.spec.ts`, `engram-memory/h2a-registry-entry.spec.ts`, `modules/registry.spec.ts` — 90/90 passed, 0 type errors).
  - [x] Run `make typecheck-llm-gateway lint-llm-gateway build-llm-gateway test-llm-gateway SCOPE=tests/packed-exports.test.ts ENV=test-lib-exports` (passed, exit 0).
  - [x] Run `make test-chat-ui-dom` scoped (`chat-widget-production-gate.dom.spec.ts`, `chat-widget-production-list.dom.spec.ts` — 3/3 passed) and `make test-chat-ui` (35/35 files, 558/558 passed).
  - [x] Round 2 (2026-12-23, after `BRLX-NOTE7` resync + `0.49.0`/`0.5.1` re-bump): `make typecheck-cluster-mesh lint-cluster-mesh build-cluster-mesh ENV=test-lib-exports` green (lint 0 errors, 7 pre-existing warnings in untouched workstation/terminal files); scoped `make test-cluster-mesh` — `tests/packaging` 92 passed (incl. `prepare-artifacts` 20/20 fixture alignment, `lib-exports.spec` skipped without CI candidates), `tests/modules` 109/109, `package-surface.spec` 4/4, `compile/contract.spec` 32/32, `comments-contract-boundaries.spec` 54/54, `lib-exports.test` 2/2 after aligning its version pin to `0.49.0`; `make typecheck-chat-core build-chat-core` + scoped `test-pkg-chat-core` (packed-exports + node-imports + chat-core-host) 25/25; `make typecheck-llm-gateway lint-llm-gateway build-llm-gateway` + `test-llm-gateway SCOPE=tests/packed-exports.test.ts` 1/1; `make typecheck-chat-server` green; `make test-chat-ui-dom` scoped widget gate specs exit 0 (forks-teardown EACCES noise as in round 1); `make audit-llm-routing-package-versions` confirms npm `@sentropic/llm-gateway` registry `0.26.4` < local `0.27.0`. Not run locally: `test-api-unit` scoped to `gateway-package-version.test.ts` (needs the api compose stack; merged content verified by inspection: `0.27.0` + `dist/package.json` expectations), full `test-cluster-mesh`/`test-chat-ui` suites and pack guards (CI lanes).
  - [ ] Push `feat/lib-export-surface`, open PR with `BRANCH.md` body, verify CI fully green.
