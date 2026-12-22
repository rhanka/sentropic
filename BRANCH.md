# Feature: Remote V6 cluster-mesh takeover (0.37.0, PR-S-CM2)

## Objective
- [ ] Deliver PR-S-CM2 of the Remote re-cut in `@sentropic/cluster-mesh@0.37.0`: verbatim move of the h2a auth stack (deleting `#1296` rewrites), `workstation/link` node adapter over `createTrunkLinkOwner` plus `catalogue-watch` move, `workstation/run-proof` with OS evidence reader and Claude/Muse qualification, `workstation/consent` with D5 fix and workspace-link resolver, `workstation/runner` policy, and committed remote-scope proof tooling with `isProductionPath` parity test.
- [ ] Retained from `origin/main` (PR #1292 — `feat(comments): decision-dossier return flow — response-line grammar and decision-answer envelope (lots S1 + S2)`):
  - [x] S1: move the response-line grammar (`responseLine()` formatter + `parseResponseLine()` parser, optional single leading `Réponse :` label) into `@sentropic/comments` as a browser-safe `./decision-answer` subpath, with the property tests from rhanka/h2a #1195/#1206 and the four F-4 cases from SUPPORT-PASS.
  - [x] S2: move the closed C7 validator, C5 binding (question map keeps `trackDecisionId`), C6.1 reducer and the deterministic `dra:` envelope-id logic from rhanka/h2a #1199/#1204 into the same subpath, with the failing-first tests, the recorded fixtures 1–2 and test 17 of #1206. `depositRelayEnvelope` stays in h2a.
  - [x] One wide coherent PR (owner: « Mutualiser les pr pour qu elles soient plus larges »); commits stay atomic, under 150 lines each.

## Scope / Guardrails
- [ ] Branch `feat/cluster-mesh-remote-cm2` verified from `origin/main` `67f5ff761a53d026d91578fdc969f7a529ae4648`.
- [ ] Version allocated by conductor: `@sentropic/cluster-mesh` `0.37.0` (`0.33.1`-`0.36.0` reserved by open PRs).
- [ ] Source repo `/home/antoinefa/src/h2a` is strictly read-only (`origin/main` `d34082bb40dfdb364c2631a8a50b46ef27f3d09e`).
- [ ] All commands via `make` targets with `DOCKER_CONTEXT=kiri`, `API_PORT=9731 UI_PORT=6031 MAILDEV_UI_PORT=1731 ENV=test-remote-cm2` (ENV last, never `ENV=dev`).
- [ ] Atomic commits <= 150 lines except verbatim moves declared as `BRCM2-EXn`.
- [ ] Zero Python; selective `git add` then separate `make commit MSG="..."`; no attribution trailers; never rebase/force.
- [ ] 90% cumulative split is indicative per owner foundation; PR body reports measured cumulative and net-new split from committed tooling.
- [x] Retained from `origin/main` (PR #1292 guardrails):
  - [x] Scope limited to `packages/comments/**`, the BRRF-EX1 cluster-mesh paths and `BRANCH.md`. No `packages/pages`, no file of sentropic PR #1222, no cluster-mesh tables (S3+S6 PR), no h2a runtime files.
  - [x] `./decision-answer` imports nothing outside its own pure modules: no `node:`, no hono, no zod (F13) — `responseLine()` runs in the Focus browser renderer.
  - [x] Make-only workflow, no direct Docker commands; `DOCKER_CONTEXT=kiri`; test containers with `--init`; tests under `nice -n 19`, at most 2 workers.
  - [x] `ENV=test-rf-s12`, ports API_PORT=9651 UI_PORT=5951 MAILDEV_UI_PORT=1651, `ENV` last in every make command.
  - [x] Never `ENV=dev`, never `make clean-all`, never force-push, never rewrite history, no attribution trailer.
  - [x] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/package.json` (BRRF-EX1 / PR #1298)
  - `packages/cluster-mesh/CHANGELOG.md` (BRRF-EX1 / PR #1298)
  - `packages/cluster-mesh/README.md`
  - `packages/cluster-mesh/scripts/install-lane-pilot.sh` (PR #1298)
  - `packages/cluster-mesh/src/workstation/**` (including `lane-pilot/**` and `process-pilot/index.ts` from PR #1298)
  - `packages/cluster-mesh/src/memory/host-entry.ts` (BRRF-EX1 / PR #1298)
  - `packages/cluster-mesh/src/modules/catalog.ts` (BRRF-EX1 / PR #1298)
  - `packages/cluster-mesh/tests/comments-contract-boundaries.spec.ts` (PR #1292, BRRF-EX1)
  - `packages/cluster-mesh/tests/modules/registry.spec.ts` (PR #1298)
  - `packages/cluster-mesh/tests/workstation/**` (PR #1298 / BRRF-EX3)
  - `packages/cluster-mesh/tests/remote/trunk-operational-inventory.spec.ts`
  - `packages/cluster-mesh/tests/remote/trunk-ownership-closure.spec.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json` (BRRF-EX1 / PR #1298)
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json` (BRRF-EX1 / PR #1298)
  - `scripts/remote-scope-count.mjs`
  - `scripts/remote-scope-manifest.json`
  - `scripts/remote-scope-exceptions.json`
  - `scripts/remote-scope-count.test.mjs`
  - `package-lock.json` (BRRF-EX1 / BRLP-EX1, lockfile churn excepted from the 150-line ceiling)
  - `api/package-lock.json` (BRRF-EX1, lockfile churn excepted)
  - `ui/package-lock.json` (PR #1292, BRRF-EX1, lockfile churn excepted)
  - `packages/comments/src/decision-answer/**` (PR #1292)
  - `packages/comments/src/index.ts` (PR #1292)
  - `packages/comments/tests/decision-answer*.spec.ts` (PR #1292)
  - `packages/comments/tests/fixtures/return-flow/**` (PR #1292)
  - `packages/comments/package.json` (PR #1292)
  - `packages/comments/CHANGELOG.md` (PR #1292)
  - `packages/comments/README.md` (PR #1292)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
  - `packages/pages/**` (PR #1222 files, retained from PR #1292)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`
  - `api/drizzle/*.sql`
  - `package-lock.json` (lockfile churn excepted from the 150-line commit ceiling)
- **Exception process**:
  - [x] `BRCM2-EX1`: Verbatim move of h2a auth-token, refresh-lock, enroll-flow, oauth-pkce, publish-errors, publish-config, remote-profile, bind-decision, workspace-binding, and tests from `h2a` `origin/main` `d34082bb40` (>150 lines per move commit). Rationale: binding REVIEW-opus55 mandate requires verbatim moves with tests rather than rewrites; splitting files breaks verbatim fidelity. Impact: new files under `packages/cluster-mesh/src/workstation/enrolment-client/` and `tests/workstation/`; `#1296` rewrites deleted. Rollback: `git revert` the move commit(s).
  - [x] `BRCM2-EX2`: Verbatim move of h2a `keyring.ts`, `node-key.ts`, `durable.ts`, `local-files/locks.ts` (2 import lines adapted only), and `local-files/succession-lock.ts` (byte-identical) from `h2a` `origin/main` `d34082bb40`, plus the 22-line `shared/request-lock-budget.ts` AsyncLocalStorage carrier matching `handover/mutation.js` (>150 lines). Rationale: replaces the initial 160-line `shared/locks.ts` rewrite (Mistral Blocker 1) so hard-link owner publication, death proof on qualified storage, generation revalidation, quarantine copy, and clause-24 keyring locking are preserved verbatim. Impact: replaces `shared/locks.ts` and adds `shared/succession-lock.ts`, `shared/request-lock-budget.ts`, and `tests/workstation/locks.spec.ts`. Rollback: `git revert` the move commit(s).
  - [x] `BRCM2-EX3`: Verbatim move of h2a `catalogue-watch.ts`, `catalogue-plan.ts`, `catalogue.ts`, `exclusions.ts`, `share-allowlist.ts`, `canonical.ts`, `remote-agent/types.ts` (1 import line adapted), `remote-agent/trunk-contract.ts` (1 import line adapted), and `workstation/link` node adapter over `createTrunkLinkOwner` (>150 lines), plus `trunk-contract-types.ts` extracting the 3 provider interfaces from `trunk-client.ts:252-310`. Sequencing before PR-H2: the remaining 8 trunk-client stack files (`trunk-client.ts` 2,523 L, `trunk-instance.ts` 633 L, `trunk-authority.ts` 332 L, `trunk-websocket.ts` 121 L, `trunk-pong-anchor.ts` 85 L, `terminal-output.ts` 496 L, `terminal-input-log.ts` 665 L, `trunk-credit.ts` 175 L) are NOT moved in PR-S-CM2 and MUST be moved verbatim in follow-up **PR-S-CM3** before PR-H2 deletes them — zero shims in h2a. Impact: adds `shared/canonical.ts`, `link/types.ts`, `link/trunk-contract-types.ts`, `link/trunk-contract.ts`, `tests/workstation/trunk-contract.spec.ts`, and exports them via `./workstation/link`. Rollback: `git revert` the move commit(s).
  - [x] `BRCM2-EX4`: Touch `.github/workflows/ci.yml` to add new `./workstation/*` subpaths (`./workstation/link`, `./workstation/run-proof`, `./workstation/runner`, `./workstation/consent/tty`) to the Node 22 verification step added in PR `#1296`. Rationale: keeps Node 22 compatibility mechanically verified for every new workstation subpath. Impact: `.github/workflows/ci.yml` workstation Node 22 matrix list only. Rollback: `git revert` the CI commit.
  - [x] `BRCM2-EX5`: Update `package-lock.json` root cluster-mesh version entry (`0.33.0` -> `0.37.0`). Rationale: keeps workspace lockfile aligned with `packages/cluster-mesh/package.json`. Impact: version metadata only. Rollback: `git revert` the version bump commit.
  - [x] **BRRF-EX1** (retained from PR #1292, conductor decision 19/12 21:1x, option (a) authorized) — the comments 0.5.0 bump requires the cluster-mesh peer/COMMENTS_RANGE widening, the C0 live-corpus pin refresh and the lock refresh; without them CI fails on `build-api-image` (npm ERESOLVE: cluster-mesh peer `^0.3.0 || ^0.4.0` vs workspace comments 0.5.0), on the four `validate-cluster-mesh` lanes (C0 frozen-M1 corpus pins in `comments-contract-boundaries.spec.ts`) and on `consumer-contracts`. Precedents: 074cfa474 (peer range widening + lock) and 0fcfe220d (COMMENTS_RANGE + live-corpus pins). Impact: `packages/cluster-mesh/package.json` (peer range + version — originally 0.31.5 → 0.31.6, rebased to 0.33.0 → 0.33.1 after PR #1296 merged on main; required by the `enforce-package-bump` CI gate because `src/modules/catalog.ts` and `src/memory/host-entry.ts` changed — the conductor's « do not bump unless a gate requires it » clause; PR #1293/rf-s36 carries its own 0.34.0 minor and rebases on main if it merges second), `packages/cluster-mesh/CHANGELOG.md` (0.33.1 entry), `packages/cluster-mesh/src/modules/catalog.ts` (COMMENTS_RANGE), `packages/cluster-mesh/src/memory/host-entry.ts` (publisher packageVersion), `packages/cluster-mesh/tests/comments-contract-boundaries.spec.ts` (live pins + migration-test reverse edits), `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json` + `package-lock.json` (tgz filename + version + peer-range metadata), root/api lockfiles. Rollback: revert the BRRF-EX1 commits, which restores the previous range, pins, version and locks.
  - [x] **BRRF-EX2** (retained from PR #1292, Helium review 20/12 10:3x, REWORK item 3; conductor rework binding) — two commits exceed the 150-line ceiling and cannot be split without rewriting history (forbidden): `0eb09d9f1` (203 lines, S1 property tests — the enumerated 8,424-case property run is a single indivisible test table) and `a74280d57` (247 lines, recorded fixture 2 — a single recorded JSON payload copied verbatim from `sentropic-apps/fixtures/return-flow/`). Rollback: none needed; the commits are already pushed and history rewrite is forbidden. All other commits are ≤149 lines.
  - [x] **BRRF-EX3** (retained from PR #1292, CI fix after the #1296 merge, 20/12 ~17:30) — PR #1296 added `packages/cluster-mesh/tests/workstation/package-surface.spec.ts` which hardcodes `expect(manifest.version).toBe('0.33.0')`. Our rebase bump to 0.33.1 (required by `enforce-package-bump`) breaks this assertion. Impact: `packages/cluster-mesh/tests/workstation/package-surface.spec.ts` (version assertion 0.33.0 → 0.33.1, 2 lines). Rollback: revert the commit, which restores the 0.33.0 assertion (but then `enforce-package-bump` fails on the version bump).

## Feedback Loop
- [ ] `acknowledge`: `REVIEW-opus55` D5 fix enforced in `workstation/consent`: flush type-ahead before prompt, treat Enter/default/EOF as deny, approve only when exact displayed confirmation code is typed.
- [ ] `acknowledge`: `REVIEW-opus55` D4 fix enforced in `scripts/remote-scope-manifest.json`: `workspace-store` excluded from numerator; every move source counted on h2a side until deleted in PR-H2.
- [ ] `acknowledge`: `REVIEW-opus55` finding #2 fixed: `#1296` `enrolment-client` rewrites (`token-store.ts`, `pkce.ts`, `refresh-lock.ts`, `node-key.ts`) deleted in favor of verbatim h2a moves keyed per issuer/cluster.
- [ ] `clarification`: `packages/cluster-mesh/src/memory/host-entry.ts` keeps `packageVersion` synced with `package.json` (`0.37.0`); verify no other internal test pins `0.33.0`.
- [ ] attention (PR #1292): F2 (SUPPORT-PASS) changes the `dra:` id to `sha256(artifactId|commentId|editedAt|live-or-archived)[0:24]`; S2 implements the corrected triple so an archive notice never overwrites the original in the inbox. The h2a-side consumer (H4) must adopt the same formula.
- [ ] attention (PR #1292): REVIEW-1195c m2/m3 are recorded choices, not defects: prose starting `D1 A —` binds (label carries the dash text), and `D1 — (commentaire : x)` is accepted (note on an unanswered decision). The H-6 receiver rule is "show, do not auto-record".
- [ ] attention (PR #1292): REVIEW-1204 residuals carried by name: two live answers after edit + newer answer (S2 reducer keeps the same-comment priority; the receiver rule lives in H-6), re-archive notice (S2 reducer: `archived` wins over `edited`), NaN guard on the prune floor (S8, poller side — out of this PR).
- [ ] acknowledge (PR #1292): F-4 case 3 (backtick-wrapped line) — pinned behaviour: strip one enclosing backtick pair before parsing (recommendation of SUPPORT-PASS).
- [ ] acknowledge (PR #1292): F-4 case 4 (multi-line prose followed by the line) — fail-closed: yields `[]`; the H-6 rule shows the raw body.

## Helium Review Fix Round (PR #1292, 20/12 10:3x, REWORK)
- [x] **B1 (version/range)**: PR #1296 (cluster-mesh 0.33.0) MERGED on main (20/12 ~16:45). This branch merged origin/main and took the next free version above main: **0.33.1** (never backwards). `COMMENTS_RANGE = '^0.3.0 || ^0.4.0 || ^0.5.0'` is kept, and the catalog `range: '>=0.21.0 <0.34.0'` follows #1296. PR #1293 (0.34.0) is still OPEN and will rebase on main if it merges second.
- [x] **B2 (type-closed validator)**: `validateDecisionAnswerBody` now validates field TYPES and ranges, not only keys — non-string `federation`/`workspaceRef`/`artifactId`/`ledgerReleaseId`/`dedupeKey`/`requester.*`/`comment.commentId`/`comment.body`/`decisions[i].code`; non-boolean `isOwner`/`archived`/`bodyTruncated`; non-nullable-string `threadReleaseId`/`editedAt`/`optionCode`/`questionId`/`optionId`/`trackDecisionId`/`note`/`supersedes.editedAt`; non-integer/negative `otherCommentsSinceLast`; `comment.body` over the 8 KiB `BODY_CAP_BYTES`. Tests for each wrong-type case added in `decision-answer-envelope.spec.ts`.
- [x] **M3 (out-of-order supersede)**: `reduceDecisionAnswer` same-comment branch now checks `activity(delivered) < activity(incoming)` — a late replay of an unedited comment no longer supersedes a newer deposited edit. `localeCompare` replaced by plain code-unit comparison (UTC ISO strings). Regression test added in `decision-answer-reducer.spec.ts`.
- [x] **m4 (editedAt mapping)**: `decisionAnswerEnvelopeId` now maps `editedAt: null` to `'orig'` (consistent with `decisionAnswerDedupeKey`), not `''`.
- [x] **m6 (browser-safe guard)**: the F13 import-graph test now also catches side-effect imports (`import 'node:fs'`), dynamic imports (`import('node:fs')`) and `import 'hono'`/`import 'zod'`, not only `from '...'` forms.
- [ ] **m7 (lock snapshots)**: `package-lock.json:20484`, `ui/package-lock.json:155`, `packages/remote/package-lock.json:969` list `^0.3.0 || ^0.4.0` for `@sentropic/comments` — these are snapshots of PUBLISHED npm packages (the registry cluster-mesh that `packages/remote` and `ui` depend on), not workspace references. They reflect the actual published state and cannot be changed unilaterally; they will update naturally when the widened cluster-mesh is published and the dependents re-lock. No action taken.
- [ ] **m5 (isOwner enforcement in bindDecisions)**: recorded as a known boundary — `bindDecisions` does not filter non-owners; callers must filter before binding (the H-6 receiver rule). The fixture 2 test asserts `isOwner === false` for the guest comment. Out of scope for this PR (the receiver rule lives in H-6).
- [x] **CI fix (validate-cluster-mesh lazy lane)**: the source changes to `envelope.ts`/`binding.ts` changed the deterministic pack sha512 of `@sentropic/comments@0.5.0`. The `selected` fixture lock integrity was updated from `sha512-yH8I4h8…` to `sha512-C18T3heZ…`, then to `sha512-B36geIel…` after the Helium round-2 fix changed the pack bytes again — cross-checked against the CI `package-candidates` artifact (downloaded and verified with `openssl dgst -sha512`). The root/api lockfiles use workspace links and are unaffected.

## Helium Review Fix Round 2 (PR #1292, 20/12 16:4x, CHANGES REQUESTED)
- [x] **Rebase on origin/main (20/12 ~23:00)**: PR #1282 (feat/gitlive-sloc, cluster-mesh 0.35.0) merged on main, making the PR CONFLICTING. Merged origin/main (merge commit), resolved conflicts, and took the next free version above main: **0.35.1** (was 0.33.1; progression: 0.31.6 → 0.33.1 after #1296 → 0.35.1 after #1282). `COMMENTS_RANGE = '^0.3.0 || ^0.4.0 || ^0.5.0'` preserved; catalog `range: '>=0.21.0 <0.36.0'` follows main. The `package-surface.spec.ts` version assertion was relaxed by main to `>= 0.33.0` (range check), so BRRF-EX3 is no longer needed. Ripple: `src/memory/host-entry.ts` publisher packageVersion 0.35.1, `tests/packaging/fixtures/selected/package.json` + `package-lock.json` tgz filename 0.35.1, root/api lockfiles.
- [x] **Blocking — same-timestamp archive supersede** (`binding.ts`): the strict `<` at the same-comment rule rejected archiving when `editedAt` does not advance (`null → null` or `T1 → T1`, `archived: false → true`), though F2 puts `live`/`archived` in the dedupe key for exactly that case and real Pages archives without bumping `editedAt` (recorded fixture 2). Fixed with a deterministic tie-break: a forward archive transition at EQUAL activity (`!delivered.archived && incoming.archived`) still supersedes with notice `archived`; a late replay that is strictly older, or equal-activity without the live→archived transition, supersedes nothing (M3 out-of-order protection kept). Tests added in `decision-answer-reducer.spec.ts`: same-timestamp archive with `editedAt: null`, same-timestamp archive with `editedAt` set (T1 → T1).
- [x] **Minor 2 — stale replay cross-comment fall-through** (`binding.ts`): a stale replay of a comment whose newer revision is already delivered now returns early (no cross-comment supersede), so an unedited replay of `c-1` can no longer supersede an older `c-0` on the same code. Test added in `decision-answer-reducer.spec.ts`.
- [x] **Minor 3 — F13 regex regression** (`decision-answer-response-line.spec.ts`): the static-import pattern again catches `export ... from 'node:...'` (`(?:import|export)\s+[^;]*?from\s+['"]node:`), and dynamic `import('hono'|'zod')` is now caught alongside `import('node:...')`.
- [x] **Minor 4 — `envelope.ts` requester array guard**: added `!Array.isArray(b.requester)` to the requester type-check block, consistent with the `comment`/`supersedes`/`decisions[i]` guards. Test added in `decision-answer-envelope.spec.ts` (`requester` as an array is rejected).
- [x] **Minor 5 — stale doc refs**: `packages/cluster-mesh/CHANGELOG.md` and `BRANCH.md` now state PR #1293 (rf-s36) carries **0.34.0** (verified on its head `28401c0c6`), not 0.32.0.
- [x] cluster-mesh version: rebased from 0.33.1 to **0.35.1** (next free above main's 0.35.0 after PR #1282 merged; required by the rebase, not by a src/ change this round).
- [x] **CI fix (validate-cluster-mesh lazy lane, round 2)**: the `binding.ts`/`envelope.ts` source changes altered the deterministic pack bytes of `@sentropic/comments@0.5.0`. The `selected` fixture lock integrity was updated from `sha512-C18T3heZ…` to `sha512-B36geIel…`, cross-checked by downloading the CI `package-candidates` artifact (run 50683677431) and running `openssl dgst -sha512` on `comments/sentropic-comments-0.5.0.tgz` — matches the CI-computed sibling sha512 exactly. The C0 source pins (`package.json`, `src/index.ts`) are unchanged (those files were not touched this round).

## AI Flaky tests
- [ ] Deterministic unit/conformance tests only; no live AI calls in PR-S-CM2.
- [x] PR #1292: None expected. No AI path is touched; all tests are deterministic (enumerated fixtures, no runtime randomness).

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single builder lane on `feat/cluster-mesh-remote-cm2`)
- Rationale: all four deliverables share package exports, version bump `0.37.0`, and proof tooling manifest.
- [x] PR #1292: Mono-branch. One builder, one PR, one test cycle.

## UAT Management (in orchestration context)
- [ ] Library and tooling PR; no browser UI changes. Validation runs via `make typecheck-cluster-mesh`, `make lint-cluster-mesh`, `make test-cluster-mesh`, `make build-cluster-mesh`, `make pack-cluster-mesh`, and `node --test scripts/remote-scope-count.test.mjs`.
- [x] PR #1292: No UI surface changes; UAT is the package test suite plus CI. Cross-review by Gemini Helium on the PR.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & BRANCH.md**
  - [x] Verify branch `feat/cluster-mesh-remote-cm2` at `origin/main` `67f5ff761a`.
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `carbon-output.md`, `REVIEW-opus55.md`, `REVIEW-helium.md`.
  - [x] Write `BRANCH.md` from `plan/BRANCH_TEMPLATE.md` with scope boundaries and `BRCM2-EX1..5`.
  - [x] Confirm `DOCKER_CONTEXT=kiri`, `API_PORT=9731 UI_PORT=6031 MAILDEV_UI_PORT=1731 ENV=test-remote-cm2`.

- [x] **Lot 1 — Auth stack verbatim moves (delete #1296 rewrites)**
  - [x] Move `auth-token.ts`, `refresh-lock.ts`, `enroll-flow.ts` + tests from h2a (`BRCM2-EX1`).
  - [x] Move `publish-errors.ts`, `publish-config.ts`, `oauth-pkce.ts` (loopback, refresh grant, ID-token validation) (`BRCM2-EX1`).
  - [x] Move `remote-profile.ts`, `bind-decision.ts`, `workspace-binding.ts` + tests (`BRCM2-EX1`).
  - [x] Move `keyring.ts`, `node-key.ts`, `durable.ts`, `locks.ts` and keep `enrolment-record.ts` for `ceremony.ts` / `status-gate.ts` (`BRCM2-EX2`).
  - [x] Delete `#1296` rewrites (`token-store.ts`, `pkce.ts`, old `refresh-lock.ts`, old `node-key.ts`) and rewire `enrolment-client/index.ts`.
  - [x] Update `tests/workstation/enrolment-client.spec.ts` and run moved auth tests under Vitest.

- [x] **Lot 2 — `workstation/link` node adapter + `catalogue-watch` move**
  - [x] Add `packages/cluster-mesh/src/workstation/link/` node adapter over `createTrunkLinkOwner` (no second sequencer/owner) + status file helpers.
  - [x] Move `catalogue-watch.ts` and minimal pure/local helpers (`catalogue-plan.ts`, `catalogue.ts`, `exclusions.ts`, `share-allowlist.ts`) (`BRCM2-EX3`).
  - [x] Add `tests/workstation/link.spec.ts` covering handshake, catalogue emission, reconnect reset, credit/terminal forwarding, and status file.
  - [x] Update `tests/remote/trunk-operational-inventory.spec.ts` and `trunk-ownership-closure.spec.ts` for new `trunk/index.ts` edges.

- [x] **Lot 3 — `run-proof`, OS evidence reader, CLI qualification, consent D5, workspace-link, runner**
  - [x] Add `packages/cluster-mesh/src/workstation/run-proof/` (10-field tuple verifier, HMAC `runId`, OS `/proc` + macOS `sysctl` reader, Claude V11 + Muse V12 + generic CLI qualification manifests) + `tests/workstation/run-proof.spec.ts`.
  - [x] Extend `packages/cluster-mesh/src/workstation/consent/` with D5-safe prompt engine (type-ahead flush, Enter/default deny, displayed code approval), POSIX `/dev/tty` engine, `/h2a:rc` physical-human line recognizer (V14), ANSI banner & token-free URL builder (V15, no QR), and workspace-link resolver + tests.
  - [x] Add `packages/cluster-mesh/src/workstation/runner/` (record-driven V8a and consent-scoped V8b controller) + `tests/workstation/runner.spec.ts`.

- [x] **Lot 4 — Remote-scope proof tooling**
  - [x] Add `scripts/remote-scope-manifest.json` (both repos, every move source counted on h2a side, `workspace-store` excluded).
  - [x] Add `scripts/remote-scope-exceptions.json` (per-file justification ledger).
  - [x] Add `scripts/remote-scope-count.mjs` (cumulative file-state + net-new diff + G0 footnote).
  - [x] Add `scripts/remote-scope-count.test.mjs` including `isProductionPath` parity test vs h2a `scripts/check-prod-lines.mjs`.

- [ ] **Lot 5 — Package surface, version `0.37.0`, CI wiring, PR & verification**
  - [x] Export `./workstation/link`, `./workstation/run-proof`, `./workstation/runner`, `./workstation/consent/tty` in `packages/cluster-mesh/package.json`.
  - [x] Bump `packages/cluster-mesh/package.json` `0.33.0` -> `0.37.0`, update `CHANGELOG.md`, `README.md`, `src/memory/host-entry.ts`, `tests/workstation/package-surface.spec.ts`, `tests/workstation/subpath-imports.spec.ts`.
  - [x] Update `.github/workflows/ci.yml` Node 22 check list (`BRCM2-EX4`).
  - [ ] Run `make typecheck-cluster-mesh`, `make lint-cluster-mesh`, `make test-cluster-mesh`, `make build-cluster-mesh`, `make pack-cluster-mesh`, `make check-no-python`, and proof-tooling tests.
  - [ ] Run `make scope-check`, push branch, open draft PR with measured split, monitor CI green.

- [ ] **Lot 6 — Mistral cross-review fix round (`e462e00cdb`)**
  - [x] Align `comments` leaf peer range (`<0.38.0`), `registry.spec.ts` (`0.38.0`), and selected packaging fixture (`0.37.0`) to fix the 3 failing CI checks.
  - [x] Blocker 1: move h2a `local-files/locks.ts` and `local-files/succession-lock.ts` verbatim into `workstation/shared/` with `request-lock-budget.ts` seam and tests; update `BRCM2-EX2` and exception ledger.
  - [x] Blocker 2: move h2a `canonical.ts`, `remote-agent/types.ts`, and `remote-agent/trunk-contract.ts` verbatim into `workstation/link/` (`+ trunk-contract-types.ts` and tests); record exact follow-up sequencing for the remaining trunk-client stack before PR-H2 (no shims).
  - [x] Non-blocking: harden `presence-port.ts` with explicit allowlist field plan and add `ProviderEvidence` subset comment in `run-proof.ts`.
  - [x] Update `scripts/remote-scope-manifest.json` and `scripts/remote-scope-exceptions.json`; re-verify split count.
  - [ ] Run cluster-mesh checks, push, update PR #1300 body, confirm CI green.

- [x] **Lot 7 — Resync with `origin/main` (#1292, `cluster-mesh@0.35.1`)**
  - [x] Merge `origin/main` (merge commit, no rebase/force). Keep `0.37.0`, keep both CHANGELOG entries (`0.37.0` and `0.35.1`), keep `COMMENTS_RANGE = '^0.3.0 || ^0.4.0 || ^0.5.0'`, keep `host-entry.ts` at `0.37.0`, keep `BRANCH.md` combined content.
  - [x] Regenerate lockfiles via `make` targets (`make lock-root`, `make lock-api`, `make -f packages/cluster-mesh/packaging.mk refresh-lazy-package-lock`).
  - [x] Verify cluster-mesh typecheck, lint (0 errors, 4 warnings), build, and full test suite (346 passed, 85 skipped, 0 type errors) on `ENV=test-resync-1300`.
  - [x] Commit via `make commit`, push, check CI, and clean up (`make down ENV=test-resync-1300`, `make clean-node-modules`).

- [x] **Lot 8 — Resync with `origin/main` (#1298, `cluster-mesh@0.36.0`)**
  - [x] Merge `origin/main` (`59117a53c`, merge commit, no rebase/force). Keep `0.37.0`, keep CHANGELOG `0.37.0` then `0.36.0` then older, keep `cluster-mesh-lane` bin and exports from `#1298` plus remote-cm2 additions, keep `comments` range `<0.38.0` and `registry.spec.ts` refusal at `0.38.0`, keep `BRANCH.md` combined content.
  - [x] Regenerate lockfiles via `make lock-root`, `make lock-api`, and `make -f packages/cluster-mesh/packaging.mk refresh-lazy-package-lock`; restore `@sentropic/contracts` registry `resolved` URL in `tests/packaging/fixtures/selected/package-lock.json` and pass `check-train-lock-integrity`.
  - [x] Verify `typecheck-cluster-mesh`, `lint-cluster-mesh` (0 errors, 4 warnings), `build-cluster-mesh`, and `test-cluster-mesh` (352 passed, 86 skipped, 3502 tests passed, 0 type errors) on `ENV=test-resync-1300`.
  - [ ] Commit via `make commit`, push, report head and CI state, and clean up (`make down ENV=test-resync-1300`, `make clean-node-modules ENV=test-resync-1300`).

## Plan / Todo (retained from `origin/main` PR #1292)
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

## Feature: Cluster-Mesh Headless Lane Pilot (PR #1298, `feat/cluster-mesh-lane-pilot`)
- [x] Objective: add `@sentropic/cluster-mesh/workstation/lane-pilot` and the `cluster-mesh-lane` CLI (`run`, `status`, `doctor`) as the headless mode of the workstation process pilot (Carbon v2 A.1-A.12 and Opus 5.5 v2 B1-B5, M2-M4, N1-N3).
- [x] Scope / Guardrails: scoped to `packages/cluster-mesh/**` and `BRANCH.md`; isolated clone `/home/antoinefa/src/sentropic/tmp/clones/lane-pilot`; `DOCKER_CONTEXT=kiri`; bounded test runs (`--maxWorkers=1`, `nice -n 19`, `ENV=test-lane-pilot`, `API_PORT=9701 UI_PORT=6001 MAILDEV_UI_PORT=1701`).
- [x] `BRLP-M1-DEFERRED` — `acknowledge`: Owner decision (20/12): M1 (TCP loopback isolation / `--unshare-net` + exact-host SNI relay) deferred to PR-3; known residual in PR-1 is shared host network namespace.
- [x] `BRLP-EX1` — `package-lock.json`: Sync `packages/cluster-mesh` version entry to `0.36.0` (required by CI train lock-sync check in `.github/workflows/ci.yml`).
- [x] `BRLP-VERSION` — `acknowledge`: Allocated version is `0.36.0` (skips `0.33.1` `#1292`, `0.34.0` `#1293`, `0.35.0` `#1282`, and `0.35.1` `#1292` rebased). Catalog `comments` range is `>=0.21.0 <0.37.0` with `COMMENTS_RANGE = '^0.3.0 || ^0.4.0 || ^0.5.0'` preserved from `origin/main`.
- [x] `BRLP-N2-RUNTIME` — `acknowledge`: Node floor `>=24.15.0 <25.0.0 || >=25.9.0` enforced in `runtime-pin.ts` and `scripts/install-lane-pilot.sh`.
- [x] `BRLP-M2-DOCKER` — `acknowledge`: Docker sockets hidden by default via `--tmpfs /run`; opt-in `allowDocker: true` requires canonical repo root in `dockerApprovedRepos` (`workstation.json` `0600`) and is recorded in receipts.
- [x] `BRLP-VIBE-FLAGS` — `acknowledge`: Emits only verified `vibe` 3.2.7 flags (`--prompt-file`, `--model`, `--thinking`, `--workdir`, `--auto-approve`, `--output streaming`, `--time-limit`).
- [x] `BRLP-PR-BASE` — `acknowledge`: `#1296` merged (`0.33.0`) and `#1292` merged (`0.35.1`); PR `#1298` merged `origin/main` keeping `0.36.0`.
- [x] `BRLP-VALIDATION` — `acknowledge`: `typecheck-cluster-mesh`, `lint-cluster-mesh`, `build-cluster-mesh`, and `tests/workstation` / `tests/modules` / `tests/engram-memory/h2a-registry-entry.spec.ts` / packaging specs passed pre-resync; live `bwrap` namespace test remains a residual for a host Linux runner.
- [x] `BRLP-MISTRAL-FIX` — `acknowledge`: Addressed Mistral cross-review (`REVIEW-mistral.md` at `9f6e6a6f2`): BLOCKER-1 (M4 `createFileCapacityAdmission`), BLOCKER-2 (B5 fail-closed `verifyCallerCgroup`), and Majors M1-M4.
- [x] **Lot 0 — Baseline & constraints**: read rules/specs, verified branch and ports, recorded M1 deferral, initialized `BRANCH.md`.
- [x] **Lot 1 — Policy, worktree, caller identity, admission (A.1-A.3, B5, M4, N3 lock)**: `types.ts`, `policy.ts`, `worktree.ts`, `caller-cgroup.ts`, `admission.ts`.
- [ ] **Lot 2 — Profile gate & cage confinement (A.4-A.6, B1, B3, M2, N1)**: `profile-gate.ts`, `cage-sockets.ts`, `cage-mounts.ts`.
- [ ] **Lot 3 — Out-of-cage git audit & CLI profiles (A.7-A.9, B2, B4, M3)**: `git-audit.ts`, `profiles/agy.ts`, `profiles/vibe.ts`.
- [ ] **Lot 4 — Scope lifecycle, supervisor, runtime pin, CLI, package bump (A.10-A.12, N2, N3)**: `scope-runner.ts`, `teardown.ts`, `supervisor.ts`, `runtime-pin.ts`, `doctor.ts`, `index.ts`, `cli.ts`, `scripts/install-lane-pilot.sh`, export `./workstation/lane-pilot`, bin `cluster-mesh-lane`, version `0.36.0`.
- [x] **Lot 5 — Unit & Linux namespace acceptance tests**: `lane-pilot-{policy,admission,gate,cage,git-audit,profiles,supervisor}.spec.ts`, updated `package-surface.spec.ts` and `subpath-imports.spec.ts`.
- [x] **Lot 6 — Final validation & draft PR**: validated and pushed PR `#1298`.
- [x] **Lot 7 — Resync with `origin/main` (#1292)**: merge `origin/main` (`035d4dd65`), keep `0.36.0` + `COMMENTS_RANGE` `^0.3.0 || ^0.4.0 || ^0.5.0`, regenerate locks via `make`, run `typecheck`/`lint`/`build`/scoped tests (`ENV=test-resync-1298`), commit & push, report CI state, clean up.

## Feature: Publish @sentropic/connector-host and @sentropic/skills to npm (PR #1305, `feat/lib-publish-blocked`)
- [x] Objective: make `@sentropic/connector-host` publishable and add publish pipelines (`Makefile` targets, `ci.yml` jobs, `publish_filters`, bootstrap wiring) for both `@sentropic/connector-host` and `@sentropic/skills`. Owner-gated items (`ubo-contracts`, `mcp-connector-google`) remain untouched.
- [x] Scope / Guardrails: `packages/connector-host/{package.json,LICENSE,README.md}`, `packages/skills/**` (no src changes), root `Makefile` (`BRLP-EX1`), `.github/workflows/ci.yml` (`BRLP-EX2`), `scripts/ci/{publishable-manifests.mjs,ci-expected-results.test.mjs}` (`BRLP-EX3`), root `package-lock.json` + `api/package-lock.json` (`BRLP-EX4`).
- [x] `BRLP-EX1` (root `Makefile`): add `publish-connector-host`, `publish-connector-host-token`, `publish-skills`, `publish-skills-token`, `pack-connector-host`, and extend `ci-capacity-publish-dry-run` allow-list.
- [x] `BRLP-EX2` (`.github/workflows/ci.yml`): add `connector_host_publish` + `skills_publish` filters (in `publish_filters`) and outputs, `publish-connector-host` + `publish-skills` jobs, `validate-connector-host` pack step, `bootstrap_publish_target` option/guard/steps, and `ci-gate` needs.
- [x] `BRLP-EX3` (`scripts/ci/**`): register `connector-host` and `skills` in `STEADY_STATE_PUBLISHERS`/`BOOTSTRAP_TARGETS` (`connector-host` in `PACK_TARGETS`) and update `ci-expected-results.test.mjs` constants (dry-run count 21 → 23, `publish-connector-host` upstream `publish-mcp-platform`).
- [x] `BRLP-EX4` (`package-lock.json`, `api/package-lock.json`): refresh `@sentropic/mcp-platform` range `^0.3.0` → `^0.4.4` in `packages/connector-host` lock entries.
- [x] **Lot 0 — Baseline & scope**: verified branch `feat/lib-publish-blocked`, registry 404 state, `BRANCH.md` exceptions `BRLP-EX1..4`.
- [x] **Lot 1 — connector-host manifest**: removed `private`, added `files`/`publishConfig`/LICENSE/README, bumped `@sentropic/mcp-platform` `^0.3.0` → `^0.4.4`, refreshed locks, typecheck/test green (22 passed).
- [x] **Lot 2 — connector-host publish pipeline**: Makefile targets, `publishable-manifests.mjs`, `ci.yml` wiring, `pack-connector-host` + manifest tests green.
- [x] **Lot 3 — skills publish pipeline**: Makefile targets, `publishable-manifests.mjs`, `ci.yml` wiring, `pack-skills` + manifest tests green.
- [x] **Lot 4 — Guard test constants & full verification**: updated `ci-expected-results.test.mjs`, ran full CI guard suite + dry-runs + `typecheck-skills`/`test-skills` (136 passed).
- [x] **Lot 5 — PR & CI green**: PR #1305 CI run 50709637722 green (110 pass / 36 skipping / 0 fail) at `82b145d4d6`.
- [x] **Lot 6 — Resync with `origin/main` (`e38adbf3c`, #1298/#1297/#1300)**: merge `origin/main` (merge commit, no rebase/force); in `ci.yml` keep #1297 `publish_filters` + computed affected-set, #1300 4 cluster-mesh subpath lines, and PR #1305 publish jobs/filters; keep `BRANCH.md` combined content; verify YAML + job diff against both parents + CI checks on `ENV=test-resync-1305`; commit via `make commit`, push without force, clean up.

## Feature: Track engram 0.36.0 for memory subpaths (`chore/cluster-mesh-engram-0.36`)
- [x] Objective: bump the `@sentropic/engram` peer range `>=0.33.0 <0.34.0` -> `>=0.36.0 <0.37.0` and dev pin `0.33.0` -> `0.36.0` in `@sentropic/cluster-mesh`, prove the engram owner's .d.ts surface check (memory-substrate byte-identical; mcp-memory same exports + optional sessionHistory; session-front-contracts same exports + two additive types; export paths unchanged; no requiredMember removed/renamed) with the existing catalog/contract tests against 0.36.0, and release `@sentropic/cluster-mesh@0.44.0` (0.42.0 reserved for #1303, 0.43.0 for the modal-hints fix).
- [x] Branch `chore/cluster-mesh-engram-0.36` verified from `origin/main` `6c964c91f`.
- [x] Conductor answer (09:5x): option 1 — declare scope exception `BR-ENGRAM-EX1` and bump EVERY engram@0.33.0 pin to 0.36.0 outside `packages/cluster-mesh/**` too (Makefile, `.github/workflows/ci.yml`, cold-workspace.sh). Do NOT touch the separate `engram-substrate-receipt@npm:@sentropic/engram@0.21.3` alias.
- [x] Zero Python; make-only; `ENV=test-cm-engram-036` last; selective `git add` + separate `make commit MSG="..."` (single line, no trailers); atomic commits <= 150 lines.

### Branch Scope Boundaries (this branch)
- **Allowed Paths**:
  - `BRANCH.md`
  - `packages/cluster-mesh/**` (src, tests, package.json, CHANGELOG.md, packaging fixtures)
  - `package-lock.json`, `api/package-lock.json` (lockfile churn excepted from the 150-line ceiling)
  - `Makefile` (BR-ENGRAM-EX1)
  - `.github/workflows/ci.yml` (BR-ENGRAM-EX1)
  - `scripts/ci/publishable-ci-wiring.test.mjs`, `scripts/ci/ci-lockfile-installs.test.mjs`, `scripts/ci/tool-locks.json` (BR-ENGRAM-EX1 ext, conductor answer 2 / Blocker 2)
- **Forbidden Paths**: `docker-compose*.yml`, `.cursor/rules/**`, `plan/NN-BRANCH_*.md`, `packages/pages/**`.
- **Exception process**:
  - [x] `BR-ENGRAM-EX1` (conductor answer 09:5x, option 1): the engram peer pin is duplicated outside `packages/cluster-mesh/**` — `Makefile:1370` `CLUSTER_MESH_PEER_TOOLS`, `Makefile:1406` PEERS (install lane), `.github/workflows/ci.yml:3621` and `:3845` PEERS lists, `packages/cluster-mesh/tests/storage/cold-workspace.sh:135`. Rationale: leaving the duplicates at 0.33.0 would make the test/qualification harness install an engram the new peer range rejects. Impact: test/qualification harness installs engram 0.36.0 instead of 0.33.0; `.github/workflows/ci.yml` added to Allowed Paths under the same exception. Rollback: revert the pin lines.
  - [x] `BR-ENGRAM-EX1` extended (conductor answer 2, Blockers 1+2, PR #1283 precedent): the same duplicate pin lives in `scripts/ci/publishable-ci-wiring.test.mjs:479` (CLUSTER_MESH_PEERS tuple), `scripts/ci/ci-lockfile-installs.test.mjs:80-87` (workspace-lock engram version assertion), and `scripts/ci/tool-locks.json` (4 shallow tool-profile keys + manifests + resolved locks). Rationale: CI runs both test files (`test-ci-lockfile-installs`, `test-publishable-manifests` SCOPE) and `locked-tools.mjs` resolves the exact spec key, so leaving them at 0.33.0 fails CI and the cold-workspace install. Impact: the two test files assert 0.36.0; tool-locks.json re-keyed to `@sentropic/engram@0.36.0` and re-resolved via `make lock-ci-tools LOCK_PROFILES="@sentropic/engram@0.36.0"` (registry integrity `sha512-5+Q+5m1yOjFE19HxP8EMpaZ/s4LcEXmqj0BmZajkDROdEoukPdnucqyVqxQnPYzQFHSmCjHF6MQSu12j7cY6ig==` verified against `npm view`); `scripts/ci/**` added to Allowed Paths. Two pinned make targets added under the same exception, in the `lock-vite-8-catalog` / `lock-api-direct` style: `lock-engram-036-catalog` (repin the 4 catalog profile keys + manifest specs ahead of the lock-ci-tools renewal) and `lock-engram-036-direct` (3-field version/resolved/integrity bump of the nested engram entry in the root lock + the dev-pin/peer-range spec lines in root + api locks) — required because `make lock-root` alone ERESOLVEs: arborist re-hoists the changed devDep to the root slot where `packages/remote`'s published cluster-mesh@0.30.18 declares peerOptional engram `>=0.29.2 <0.30.0` (pre-existing structural constraint, reproduced on a clean origin/main worktree: peer-range-only change re-authors fine, dev-pin change ERESOLVEs). Stability proven by running `make lock-root` + `make lock-api` afterwards (both no-op). The `engram-substrate-receipt@npm:@sentropic/engram@0.21.3` alias and the 0.21.3/0.22.0 profiles are untouched. The `tools/memory-mcp-l5/artifacts/**` snapshots are historical campaign receipts pinned to specific commits; the P1 lock fingerprint (`make memory-l5-verify`) was re-run after the lock regeneration and still passes (the engram peer pin is outside the mcp-platform/mcp-broker P1 closure), so no regeneration was needed — unlike #1283 whose larger lock delta did move the fingerprint. Rollback: revert the pin lines, the two test-file assertions, the tool-locks.json renewal, and the two make targets.

### Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & scope**: branch verified, rules read, all engram 0.33.0/0.34.0 pins inventoried, `BRANCH.md` section + `BR-ENGRAM-EX1` declared.
- [x] **Lot 1 — Engram pin bump (0.33.0 -> 0.36.0)**: `src/modules/catalog.ts` ENGRAM_MEMORY_RANGE, `package.json` peer+dev, `Makefile:1370/1406`, `ci.yml:3621/3845`, `cold-workspace.sh:31/135`, test expectations (`mcp-memory.spec.ts`, `dreaming-local.spec.ts`, `intent-carriage.spec.ts`, `closing-host.ts` comment). Committed in `df63cfacf`. The `engram-substrate-receipt@npm:@sentropic/engram@0.21.3` alias and the 0.21.3 receipt fixtures untouched.
- [x] **Lot 2 — Version 0.44.0 + ripple**: `package.json` version, `CHANGELOG.md` entry, `src/memory/host-entry.ts` publisher packageVersion, `tests/workstation/package-surface.spec.ts`, `tests/packaging/fixtures/selected/package.json` tgz filename. Committed in `85481ae34`. Also the version-ripple ceiling: `src/modules/catalog.ts:135` comments leaf range `>=0.21.0 <0.42.0` -> `>=0.21.0 <0.45.0` and `tests/modules/registry.spec.ts:99` "refuse next unqualified minor" pin 0.42.0 -> 0.45.0 (repo precedent: every cluster-mesh bump raises this line, verified via `git log -L`).
- [x] **Lot 3 — Lockfiles**: root `package-lock.json` (6-line delta: workspace version 0.41.0->0.44.0, dev pin, peer range, nested engram entry version/resolved/integrity) and `api/package-lock.json` (3-line delta) via the pinned `lock-engram-036-direct` target, then `make lock-root` + `make lock-api` re-run to prove stability (both no-op). `scripts/ci/tool-locks.json` renewed via `lock-engram-036-catalog` + `make lock-ci-tools LOCK_PROFILES="@sentropic/engram@0.36.0"`. Selected packaging fixture refreshed via `make -f packages/cluster-mesh/packaging.mk refresh-lazy-package-lock CI_PACKAGE_CANDIDATES=tmp/ci-package-candidates`; KNOWN TRAP fired and fixed: `@sentropic/contracts` `resolved` restored to the registry URL, verified byte-identical to origin/main. `check-train-lock-integrity` PASS. Fixture expectation committed in `880503b07`.
- [x] **Lot 4 — Proof gates**: `make typecheck-cluster-mesh` PASS, `make lint-cluster-mesh` PASS (0 errors, 4 warnings — matches baseline), `make build-cluster-mesh` PASS, `make test-cluster-mesh` PASS (353 files / 3512 tests; the 3 engram catalog rows green: mcp-memory.spec.ts "should align the catalog engram peer range with package.json across 0.36.0", mcp-composition.spec.ts imports MEMORY_PROVIDER_MANIFEST/MEMORY_TOOL_NAMES from real `@sentropic/engram/mcp-memory`, intent-carriage.spec.ts imports `@sentropic/engram/session-front-contracts`; all engram-memory/*.spec.ts passed; typecheck compiles all requiredMembers against installed 0.36.0 .d.ts). `make ci-package-candidate` PASS. `make ci-package-qualification PACKAGE_LANE=source` PASS (exit 0, 353 files / 3512 tests in the prepared cold workspace with engram 0.36.0 installed via CLUSTER_MESH_PEER_TOOLS). `make ci-package-qualification PACKAGE_LANE=install` FAIL with the pre-existing-on-main signature: `npm install failed` / `No matching version found for @sentropic/contracts@^0.3.3` — the qualification registry does not serve the sibling install graph (cluster-mesh 0.41.0 itself returns 404 on the public registry; engram 0.36.0 resolves fine, verified via `npm view`). Same "npm install failed" signature as the known main-red 0.41.0 install-qualification failure (lane cm-install-041); NOT an engram issue. `make scope-check` PASS C2 before every commit.
- [x] **Lot 5 — Commits, push, PR**: 8 atomic commits (df63cfacf, 85481ae34, 880503b07, ba3faad07, 68474eaa7, ba6f080ab, 2dd0222ec, 4125d68c7), all <= 150 lines, scope-check PASS before each. Push + PR pending.
- [ ] **Lot 6 — Cleanup**: `make down ENV=test-cm-engram-036`, `make clean-node-modules ENV=test-cm-engram-036`.

### Feedback Loop
- [x] `acknowledge` (conductor 09:5x): `PACKAGE_LANE=install` failed with the pre-existing-on-main "npm install failed" signature — `No matching version found for @sentropic/contracts@^0.3.3` (the qualification registry does not serve the sibling install graph; cluster-mesh 0.41.0 returns 404 on the public registry). Engram 0.36.0 itself resolves fine on the registry (`npm view @sentropic/engram@0.36.0 version` -> `0.36.0`). Reported as pre-existing-on-main per the conductor's instruction; continuing to push + PR.

### Resync with origin/main (fede12830, #1303 node26-compat 0.42.0 + #1307 cluster-mesh 0.41.0 install fix)
- [x] Merged `origin/main` (`fede12830`, merge commit, no rebase/force). Kept our `0.44.0` + engram `0.36.0` pins and the comments leaf ceiling `<0.45.0`; accepted main's other changes (isolated-vm 7.0.2, local-scheduler 0.2.2, node26-compat, install-fix CI wiring). CHANGELOG keeps both the `0.44.0` and `0.42.0` entries. Lockfiles re-authored on top of main's via `lock-engram-036-direct` + workspace version 0.42.0->0.44.0, then `make lock-root` + `make lock-api` re-run to prove stability. Fixture lock cluster-mesh entries bumped 0.42.0->0.44.0; `@sentropic/contracts` resolved stays on the registry URL (main already fixed the trap in #1307). `BRANCH.md` kept branch-side per repo precedent ("keep branch BRANCH.md").

## Feature: Clear parse5, glib and expired CI-catalog advisories (`fix/sca-parse5-e2e-image`)
- [x] Objective: make the security gates of `main` pass by upgrading the vulnerable packages, so that `publish-remote-image` is no longer skipped (evidence: run 50917457676).
- [x] Branch `fix/sca-parse5-e2e-image` verified from `origin/main` `790290b3b`; isolated clone `tmp/clones/sec-parse5`.
- [x] Make-only; `DOCKER_CONTEXT=kiri`; `ENV=test-sec-parse5` / `ENV=e2e-sec-parse5` last; API_PORT=8742 UI_PORT=5142 MAILDEV_UI_PORT=1042.

### Branch Scope Boundaries (this branch)
- **Allowed Paths**:
  - `BRANCH.md`
  - `package.json`, `package-lock.json`, `ui/package.json`, `ui/package-lock.json`
  - `packages/pages/package.json`, `packages/pages/package-lock.json`
  - `scripts/ci/tool-locks.json`
  - `e2e/Dockerfile`
  - `.security/**`, `scripts/security/sca-gate.test.mjs`
  - `scripts/ci/qualify-published-install.mjs`, `scripts/ci/qualify-published-install.test.mjs` (`BRP5-EX1`)
  - `packages/cluster-mesh/tests/packaging/prepare.sh`, `packages/cluster-mesh/tests/packaging/tuple-strict.spec.ts`, `packages/cluster-mesh/tests/storage/cold-workspace.sh` (`BRP5-EX2`)
- **Conditional Paths** (`BRP5-EXn` required): `Makefile`, `docker-compose*.yml`, `.github/workflows/**`.
- **Forbidden Paths**: every other path, including `scripts/ci/optional-peer-pins.json`.
- **Exception process**:
  - [x] `BRP5-EX1` (granted by the conductor): temporary `parse5` 8.1.1 override in the published-install qualification, only under `@sentropic/engram`.
    - Rationale: published `@sentropic/engram@0.36.0` pins `parse5` 7.3.0 exactly, and no covered lock or catalog profile serves that version any more, so the cluster-mesh install lane fails with ETARGET.
    - Impact: the lane qualifies engram with the patched parser and fails if any other `parse5` below 8.1.1 is resolved, or if the post-install lock is missing, unreadable or empty. Real consumers of cluster-mesh still resolve `parse5` 7.3.0 through engram 0.36.0 until engram publishes a fixed release.
    - Rollback: remove the override as soon as engram publishes on `parse5` >= 8.1.1; reverting the commit restores the previous script.
  - [x] `BRP5-EX2` (granted by the conductor): the same engram-only `parse5` 8.1.1 override in the `latest` fixture of the packed-consumer lane and in the durable-memory consumer of `cold-workspace.sh`.
    - Rationale: `latest` installs every cluster-mesh peer, engram 0.36.0 included, from the frozen registry, which serves only `parse5` 8.1.1 on this branch; `validate-cluster-mesh (lazy)` failed on `639b47724`. The durable-memory consumer installs engram 0.36.0 the same way.
    - Impact: the strict published tuple is proven with the patched `parse5`, not with what a real consumer gets from engram 0.36.0 today. A new assertion checks that 8.1.1 is the only `parse5` installed. The `cold-workspace.sh` path is `unverified`: no CI job of this PR or of `main` runs it (only `make memory-stage-b` and `qualify-engram-e2`, reserved for `feat/engram-e2-integration`); its shell syntax and generated `package.json` were checked. Test files only, no version bump.
    - Rollback: same removal condition as `BRP5-EX1`.

### Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline**: reproduce the SCA gate failure; confirm GHSA-wp8c-jm64-5g84 covers `>=7.0.0 <8.1.1`, patched in 8.1.1; read PRs #1312, #1313 and rhanka/h2a#1252.
- [x] **Lot 1 — parse5 8.1.1**: root and ui overrides, pages direct dependency, root/pages/ui locks, four engram catalog profiles.
- [x] **Lot 2 — Expired catalog entries**: image-size 2.0.3, pdfjs-dist 6.2.108 and adm-zip 0.6.1 as pinned profile overrides; remove their eight register entries.
- [x] **Lot 3 — e2e image**: pin glib 2.88.4-r1 (CVE-2026-58016). The bundled tar 7.5.24 keeps its existing register entries (review_due 2027-01-13): tar 7.x has no fixed release and the latest npm CLI still bundles tar 7.x.
- [ ] **Lot 4 — Gates**
  - [x] Updated tests: `scripts/security/sca-gate.test.mjs`, `scripts/ci/qualify-published-install.test.mjs`. API, UI and E2E test files: none changed.
  - [x] `make test-api-security-sca ENV=test-sec-parse5-b` and `make test-ui-security-sca ENV=test-sec-parse5-b`
  - [x] `make test-security-sca-gate ENV=test-sec-parse5`: 0 unregistered findings.
  - [x] `make ci-build-e2e-target REGISTRY=local ENV=e2e-sec-parse5`: image built, Chromium probe passed with glib 2.88.4-r1.
  - [x] `make test-e2e-security-container REGISTRY=local ENV=e2e-sec-parse5`: `unverified` locally (see `BRP5-FL3`); CI job `security-container-e2e` passed on `639b47724`.
  - [x] `make qualify-published-install PKG=@sentropic/cluster-mesh@0.45.0` with the CI peer list: pass, `parse5` 8.1.1 under engram.
  - [x] `make test-qualify-published-install ENV=test-sec-parse5`: the four new tests pass, the fail-closed one seen red first; five existing tests fail locally with `kill EACCES`, identically on the unmodified script (see `BRP5-FL3`); CI job `validate-publishable-manifests` passed on `639b47724`.
  - [x] `make test-ci-lockfile-installs ENV=test-sec-parse5`: 32/32.
  - [x] `make test-pages SCOPE="tests/head-prefix.test.ts tests/artifact-frame.test.ts" ENV=test-sec-parse5-pages`: 32/32.
  - [x] `make test-pages ENV=test-sec-parse5`: 315 tests reported ok, but the local run did not exit (see `BRP5-FL3`); CI job `validate-pages` passed on `639b47724`.
  - [x] `make test-ui API_PORT=8742 UI_PORT=5142 MAILDEV_UI_PORT=1042 ENV=test-sec-parse5` (jsdom 24 with parse5 8): local image build lost its daemon connection; CI job `test-ui` passed on `24f150d66`.
  - [x] `make typecheck-skills test-skills ENV=test-sec-parse5` (image-size): CI job `validate-skills` passed on `24f150d66`.
  - [x] `make typecheck-cluster-mesh ENV=test-sec-parse5` (engram profiles): CI job `validate-cluster-mesh (source)` passed on `639b47724`.
  - [ ] `make -f packages/cluster-mesh/packaging.mk test-lazy-package ENV=test-sec-parse5-lazy`: 170 of 176 pass locally, including the nine tests that failed in CI on `639b47724` and the new `parse5` assertion. The six local failures are 5 s test timeouts on an overloaded host; the same six passed in CI on `639b47724`. Proven by CI job `validate-cluster-mesh (lazy)`.
  - [ ] Merge condition (review of `24f150d66`): on the final head, `security-container-e2e`, the install lane, `validate-pages`, `test-ui`, `validate-skills` and the cluster-mesh typecheck are all green.
- [ ] **Lot 5 — PR**: push, open a draft PR, do not merge. No UAT: no user-facing surface changes.

### Feedback Loop
- [x] `BRP5-FL1` — `acknowledge`: install lane ETARGET handled through `BRP5-EX1`; the conductor asks engram for a fixed release.
- [x] `BRP5-FL2` — `acknowledge` (owner decision, 2026-12-21): register entry `npm_audit_ci_catalog_zod_high` renewed for two weeks (review_due 2027-01-04), this entry only. Retirement is not part of this branch: raise the auth-hono floor and move its tests to a zod 4 release, and override zod in the comments profile.
- [x] `BRP5-FL3` — `acknowledge`: the local host blocks two checks. Its AppArmor profile denies signals to child processes (`kill EACCES`, documented next to `PAGES_TEST_APPARMOR` in the Makefile). The container scan target also mounts `/var/run/docker.sock`, while the image was built through the `kiri` socket; the first scan answered "No such image". Both checks passed in CI on `639b47724`.
- [x] `BRP5-FL4` — `acknowledge` (owner decision, 2026-12-21): GHSA-fc4x-77cm-c82f / CVE-2026-127109, promzard 3.0.1 bundled in npm 11.21.3, accepted until 2027-01-04 in two locations: `e2e/npm-toolchain` and `ci-catalog`. No fixed release exists. Planned fix, in a separate PR: remove `npm init` from its four callers (`packages/cluster-mesh/tests/packaging/stateful-consumer.sh:28`, `packages/cluster-mesh/tests/storage/postgres.mk:139`, `Makefile:2389`, `Makefile:2416`) and check again for a fixed npm before 2027-01-04.
- [x] `BRP5-FL5` — `acknowledge`: no committed positive-path fixture for the engram override. It would need the public registry for `parse5` 8.1.1 inside an offline suite; the real `@sentropic/cluster-mesh@0.45.0` qualification covers that path.
- [x] `BRP5-FL6` — `acknowledge`: this branch carries two exceptions in total, both by owner decision of 2026-12-21 and due 2027-01-04: zod 3.25.76 (renewed, one entry) and promzard 3.0.1 (new, two entries).

## Feature: Bring the production Pages server back into packages/pages (JP-1, `feat/pages-sync-server`)

### Objective
- [ ] Synchronise the Pages server and its dependencies with production (`sentropic-apps` `280d4632a`, `apps/pages`): the refused-upload fix (#132) first, then the single dependency tree (#118) on `@sentropic/cluster-mesh` 0.45.0.

### Scope / Guardrails
- [x] Branch verified from `origin/fix/sca-parse5-e2e-image` `639b47724` (#1315); isolated clone `tmp/clones/pages-sync-server`.
- [x] Make-only; `DOCKER_CONTEXT=kiri`; API_PORT=8761 UI_PORT=5161 MAILDEV_UI_PORT=1061 `ENV=test-pages-sync-server` last. One test container at a time.
- [x] `sentropic-apps` is read-only (`git show 280d4632a:<path>`). A file taken as is has the same Git blob hash in both repositories.
- [x] Commits of at most 150 changed lines, lock files and whole-file deletions excepted; no attribution trailer; no force-push.

### Branch Scope Boundaries (this branch)
- **Allowed Paths**:
  - `BRANCH.md`
  - `packages/pages/server/app.ts`, `packages/pages/server/router.ts`, `packages/pages/server/v1/artifacts.ts`
  - `packages/pages/package.json`, `packages/pages/package-lock.json`, `packages/pages/Dockerfile`
  - `packages/pages/server/comments/package.json`, `packages/pages/server/comments/package-lock.json` (deleted)
  - `packages/pages/tests/**`, only the files listed in Lots 1 and 2
- **Forbidden Paths**: every other path, including `docker-compose*.yml`, `.github/workflows/**`, `packages/pages/shell/**` (JP-2) and `packages/pages/Makefile` (J2-2).
- **Conditional Paths** (`BRJP1-EXn` required): `Makefile`, `scripts/security/sca-gate.test.mjs`, root `package-lock.json`.
- **Exception process**:
  - [x] `BRJP1-EX1` (approved by the conductor): root `Makefile` lines 2304 and 2307, remove the second install in `server/comments`.
  - [x] `BRJP1-EX2` (approved by the conductor): `scripts/security/sca-gate.test.mjs` line 117, remove `packages/pages/server/comments` from the fixed list of lock files.
    - Rationale: the nested package no longer exists. Impact: Pages gates and the security gate. Rollback: restore the lines.
  - [x] `BRJP1-EX3` (approved by the conductor): regenerate the root `package-lock.json` with `make lock-root`, in its own commit.
    - Rationale: `packages/pages` is a root workspace, so the root lock copies its dependencies and must follow its manifest.
    - Impact: every install made from the repository root. Only `packages/pages` entries change; `node_modules/jose` keeps its version and loses its `peer` flag. No new install script, no source outside the npm registry.
    - Rollback: revert that commit together with the manifest change.

### Feedback Loop
- [ ] `BRJP1-FL1` — `attention`: `@sentropic/cluster-mesh` 0.45.0 declares Node `>=24.15.0 <25 || >=25.9.0`, while the Pages gates and `Dockerfile` run Node 22.22.1. npm only warns. `@sentropic/engram-live` 0.2.0-pre.1 declares Node 20, 22 or 24, so Node 26 warns too.
- [ ] `BRJP1-FL2` — `attention`: 14 tests of the updated suites need a database and skip here. The gate of J2-2 must prove them with cluster-mesh 0.45.0.
- [ ] `BRJP1-FL3` — `attention`: outside this scope, `packages/pages/Makefile` (`install-pages-comments`) and `packages/pages/README.md` still describe the deleted nested package. Owner proposed: J2-2 and DOC.
- [x] `BRJP1-FL4` — `acknowledge`: `make lock-root` kept the stale nested `jose` 6.2.18 for an exact 5.10.0 pin. Its entry and the SDK entry under `packages/pages` were removed, then `make lock-root` resolved them again.
- [x] `BRJP1-FL5` — `acknowledge`: in the root workspace only, root overrides give Pages `@hono/node-server` 2.1.6 and `svelte` 5.56.8. The Pages lock, used by its gates and image, has the pinned versions.
- [ ] `BRJP1-FL6` — `attention`: the full Pages suite never finished in one local run, because the `kiri` Docker host restarts and because AppArmor blocks `kill` between processes of the container.
  - Full run: 300 passed, 26 skipped, 0 failed, then the host stopped before `v0-server` and `v0-sharing` reported.
  - These two files, run alone: 14 of 15 passed with `PAGES_TEST_APPARMOR=unconfined` and no browser. The 15th needs the browser and passed in the default run.

### AI Flaky tests
- [x] None: no AI suite is in scope.

### Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**: JP-1 and JP-2 are gathered in one pull request, opened by the conductor.

### UAT Management (in orchestration context)
- [x] No separate UAT: the behaviour is already live in production. Preprod acceptance belongs to the joint cutover.

### Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**: rules, design sections 4.2, 5.1 and 5.2 read; blob hashes compared between both repositories.
- [x] **Lot 1 — Upload fix (#132)**
  - [x] Taken as is: `server/app.ts`, `server/router.ts`
  - [x] New test, taken as is: `tests/upload-publish-large-body.test.ts`
  - [x] Updated tests, taken as is: `tests/artifact-sharing-reader.test.ts`, `tests/fixtures/v0/server-http.ts`
  - [x] 4/4: `make test-pages SCOPE="tests/upload-publish-large-body.test.ts" API_PORT=8761 UI_PORT=5161 MAILDEV_UI_PORT=1061 ENV=test-pages-sync-server`
- [x] **Lot 2 — Dependencies (#118)**
  - [x] Taken as is: `server/v1/artifacts.ts`
  - [x] `package.json` and lock: production versions, except `@sentropic/cluster-mesh` 0.45.0 and `parse5` 8.1.1; `hono` 4.13.23 and `@hono/node-server` 2.1.13 added
  - [x] Deleted: nested `server/comments` package and lock, its install in `Dockerfile` and the root `Makefile`, `tests/comments-lock.test.ts`, `tests/fixtures/comments-lock-plan.json`, `tests/fixtures/comments-resolve-probe.mjs`
  - [x] New assertion: the comments SQL files are identical in cluster-mesh 0.30.0 and 0.45.0
  - [x] Updated tests: `artifacts-host`, `comments-config`, `comments-d12-annotation`, `comments-d12-thread-comment`, `comments-dependencies`, `comments-deploy-migrations`, `comments-lifecycle`, `comments-listings`, `comments-migrate`, `comments-ui` (`tests/*.test.ts`)
  - [x] Kept, sentropic only: `tests/runner-force-exit.test.ts`
  - [x] API, UI and E2E test files of the legacy product: none changed
- [ ] **Lot 3 — Final validation**
  - [x] With the nine other updated suites, 22 passed and 14 skipped without a database: `make test-pages SCOPE="tests/comments-dependencies.test.ts ..." ... ENV=test-pages-sync-server`
  - [x] Node 26, once, 127/127: `handler`, `mcp-oauth`, `head-prefix`, `focus-csp-i1`, `v0-oidc`, `v0-s3`
  - [x] 19/19: `make test-security-sca-gate-unit ... ENV=test-pages-sync-server`
  - [x] Clean install from the root lock: `make -f packages/remote/Makefile test-remote-workspace SCOPE="tests/enrollment-schema.test.ts" ... ENV=test-pages-sync-server`
  - [x] `make typecheck-pages lint-pages ... ENV=test-pages-sync-server`: 0 errors, 0 warnings
  - [ ] `make test-pages ... ENV=test-pages-sync-server`: `partial` locally, CI job `validate-pages` decides (see `BRJP1-FL6`)
  - [ ] `make test-security-sca-gate ... ENV=test-pages-sync-server`: 12 lock files, 0 unregistered findings; 5 tool-catalog profiles of other packages could not be audited locally, CI decides
  - [x] No package version bump: `@sentropic/pages` is private.
  - [x] Pushed without a pull request; the conductor opens it with JP-2 and closes #1299.
