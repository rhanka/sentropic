# Feature: Centered IdP passkey screen (feat/passkey-screen-look)

## Objective
- [x] Match the approved passkey screen for the IdP.

## Scope / Guardrails
- [x] Worktree based on PR #1372. Keep the automatic and manual passkey flows intact.

## Branch Scope Boundaries
- **Allowed Paths**:
  - `BRANCH.md`
  - `apps/auth-idp/web/**`
  - `packages/auth-ui/**`
  - `packages/auth-hono/src/oauth/login-policy-handler.ts`
  - `packages/auth-hono/tests/oauth-login-policy.test.ts`
  - `api/tests/api/auth/idp-magic-link-continuation.test.ts`
  - `packages/auth-hono/package.json`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package*.json`
  - `packages/cluster-mesh/tests/workstation/package-surface.spec.ts`
  - `packages/remote/package.json`
  - `package-lock.json`
  - `api/package-lock.json`
- **Forbidden Paths**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`

## Plan / Todo
- [x] Include the verified client display name in the existing login-policy response and update its assertions.
- [x] Assert the registered client display name in the IdP magic-link continuation integration test.
- [x] Render the centered IdP passkey screen and retain its additional sign-in actions.
- [x] Build the IdP web app and verify the French phone route in both themes.
- [x] Qualify the updated auth siblings in the selected cluster-mesh consumer and widen the auth-ui peer for the new minor.
- [x] Merge main and align the cluster-mesh version, locks and candidate pin at 0.54.2.
- [x] Merge the games parental update from main and align cluster-mesh 0.55.1 and auth-hono 0.19.7 across candidate pins and locks.

# Feature: Games parental accounts (`feat/games-parental`)

## Objective

- [x] Integrate the accounts package from the accounts branch and implement Lot A of the games parental design and screen contract.

## Scope / Guardrails

- [x] Use the isolated `tmp/parental` worktree and test environment `test-games-parental`.
- [x] Use repository Make targets and one test worker for focused validation in the isolated test environment.
- [x] Leave the origin/main merge open for review.

## Branch Scope Boundaries (MANDATORY)

- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `.h2a/REPORT-PARENTAL-A.md`
  - `.h2a/REPORT-MERGE-MAIN.md`
  - `.h2a/REPORT-MERGE-MAIN-2.md`
  - `.h2a/REPORT-PARENTAL-FIX.md`
  - `packages/cluster-mesh/src/accounts/**`
  - `packages/cluster-mesh/tests/accounts-*.spec.ts`
  - `packages/cluster-mesh/tests/fixtures/accounts/**`
  - `packages/cluster-mesh/README.md`
  - `packages/cluster-mesh/CHANGELOG.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
  - `packages/cluster-mesh/package.json`
  - `package-lock.json`
  - `api/package-lock.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package*.json`
  - `packages/cluster-mesh/tests/packaging/accounts-consumer.spec.ts`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/tests/modules/registry.spec.ts`
  - `packages/cluster-mesh/tests/workstation/package-surface.spec.ts`
  - `packages/remote/package.json`
- **Exception process**:
  - [x] Record each exception ID, reason, impact and rollback in `## Feedback Loop`.

## Feedback Loop

- [x] `BRGP-EX1` — Align the manifest, root and API locks, selected fixture, memory publisher, catalog, registry and package-surface specs, and Remote candidate with cluster-mesh 0.55.0. This admits both release lines for feedbacks and preserves the contracts 0.3.4 requirement and chat-ui candidate from main. Rollback restores the release pins, compatibility bounds and assertions together.
- [x] `BRGP-EX2` — Extend the packed accounts consumer spec to qualify the public parental contract before release. Impact is limited to installed-package tests. Rollback restores the previous consumer assertions.
- [x] `BRGP-FL1` — The earlier index-lock failure is historical. The reviewed merge resolution is present in `c793677a40`, and this review pass leaves its changes unstaged.
- [x] `BRGP-FL2` — The SQLite restore case passed on default container storage in 800 ms during the review run.
- [ ] `BRGP-FL3` — `deferred`: The games host owner and privacy reviewer must settle the product and retention choices in `.h2a/REPORT-PARENTAL-FIX.md` before launch.
- [x] `BRGP-EX3` — Apply the release alignment paths from `BRGP-EX1` to the PR #1374 merge. Keep auth-hono 0.19.6 and qualify feedbacks 0.54.1 through the 0.55 release line. Roll back the merge-specific pins, range and assertions together.

## AI Flaky tests

- [x] Accounts tests use local fixtures and SQLite.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick** (one integrated test cycle in the existing worktree)
- [ ] **Multi-branch**

## UAT Management (in orchestration context)

- [x] Run Lot A checks at the accounts package boundary in the integrated worktree.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline & constraints**
  - [x] Use the headings and checklist structure in `plan/BRANCH_TEMPLATE.md`.
- [x] **Lot A — Accounts integration and rights**
  - [x] Migrate child rights and store versioned, dated notice acceptance.
  - [x] Drop implicit play consent and add family-scoped transactions for later parental flows.
  - [x] Run `accounts-rights.spec.ts`, `accounts-model.spec.ts`, `accounts-calls.spec.ts`, `accounts-attacks.spec.ts`, and `accounts-stop-list.spec.ts`.
  - [x] Check release metadata with `packaging/prepare-artifacts.spec.ts` and `packaging/artifacts-tuple.spec.ts`.
  - [x] Record proof and commit slices.

- [x] **Lot B — Integrate origin/main**
  - [x] Preserve accounts and feedbacks exports and changelog entries alongside the chat-ui change from PR #1379.
  - [x] Align cluster-mesh 0.55.0 metadata and record registry coverage for the feedbacks range.
  - [x] Land the merge resolutions in the reviewed head.
  - [x] Lot gate
    - [x] `make typecheck-cluster-mesh`
    - [x] Pass `accounts-rights.spec.ts`, `accounts-model.spec.ts`, `accounts-calls.spec.ts`, and `accounts-stop-list.spec.ts` with `make test-cluster-mesh SCOPE=tests/accounts-`.
    - [x] Pass `accounts-attacks.spec.ts` on default container storage in the review run.
    - [x] Run `accounts-attacks.spec.ts` with the container temporary directory on tmpfs to check the restore timeout.
    - [x] `make test-cluster-mesh SCOPE=tests/modules/registry.spec.ts`.
    - [x] `make test-cluster-mesh SCOPE=tests/packaging/prepare-artifacts.spec.ts`.
    - [x] `make test-cluster-mesh SCOPE=tests/workstation/package-surface.spec.ts`.
    - [x] `make test-cluster-mesh SCOPE=tests/packaging/artifacts-tuple.spec.ts` in the cold suite, with three installed-consumer skips.
    - [x] `make test-cluster-mesh SCOPE=tests/packaging/lock-integrity.spec.ts`.

- [x] **Lot C — Resolve PR #1376 review**
  - [x] Cover active notice acceptance, router recovery and managed route isolation with named regression cases.
  - [x] Add public accounts API coverage to `tests/packaging/accounts-consumer.spec.ts`.
  - [x] Document pairing limits, erasure, restore and recovery in `packages/cluster-mesh/README.md`.
  - [x] Pass `make typecheck-cluster-mesh ENV=test-games-parental-review` with the registry network override recorded in the report.
  - [x] Pass `make test-cluster-mesh SCOPE=tests/accounts- ENV=test-games-parental-review` for `accounts-rights.spec.ts`, `accounts-attacks.spec.ts`, `accounts-calls.spec.ts`, `accounts-model.spec.ts` and `accounts-stop-list.spec.ts` with the registry network override recorded in the report.
  - [x] Pass `accounts-consumer.spec.ts` against the packed candidate through `make -f packages/cluster-mesh/packaging.mk test-lazy-package ENV=test-games-parental-review` with the registry network override recorded in the report.

- [x] **Lot D — Integrate Games host from PR #1374**
  - [x] Preserve the Games host and feedbacks write option alongside the parental accounts release.
  - [x] Keep cluster-mesh 0.55.0 and auth-hono 0.19.6 aligned across the candidate and locks.
  - [x] Run focused cluster-mesh and Joint type and spec checks in `ENV=test-games-parental-merge2`.
  - [x] Record the merge and validation outcomes in `.h2a/REPORT-MERGE-MAIN-2.md`.

<details>
<summary>History carried from main (69f27f2940)</summary>

~~~text
# Feature: Cluster-mesh feedbacks module — ratings with a comment, first lot (`feat/cluster-mesh-feedbacks`)

## Feedbacks — Objective
- [ ] Deliver the entry `@sentropic/cluster-mesh/feedbacks`: one rating from 1 to 5 per account and target (app + kind + id), changeable and withdrawable, with an optional text of at most 500 characters whose state is `received`, `approved` or `refused`; aggregate count and average per target computed from ratings only; no email, name or address in any public answer.

## Feedbacks — Scope / Guardrails
- [x] Branch `feat/cluster-mesh-feedbacks` from the 0.48.3 release commit `4b0a3124a`, in this clone only.
- [x] No docker, no container, no install and no `make` container target on this workstation tonight; CI runs the tests. No test after 18:10 local time on 2026-12-22.
- [x] No Python, no new dependency, no lock change, no `.track` edit, English everywhere.
- [x] Not in this lot: polls, scores, shared boards, anonymous ratings, API migration, UI, deployment, package publication, cluster-mesh version change.
- [x] Text storage decision: `@sentropic/comments` is not used behind the port because its only states are `open`/`closed` (no approval lifecycle) and its cluster-mesh binding requires a workspace right, which a player must not need.
- [x] The text therefore stays in this module: one own table per rating row, state enforced by constraint and by the storage port.

## Feedbacks — Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**: `BRANCH.md`, `packages/cluster-mesh/src/feedbacks/**`, `packages/cluster-mesh/src/loaders/feedbacks/**`, `packages/cluster-mesh/src/compose/feedbacks.ts`, `packages/cluster-mesh/assets/storage/postgres/feedbacks/**`, `packages/cluster-mesh/tests/feedbacks-*.spec.ts`, `packages/cluster-mesh/package.json`, `packages/cluster-mesh/tests/packaging/**` and topology tests that list the subpaths
- **Forbidden Paths**: every other path, including `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `.track/**`
- **Conditional Paths**: `packages/cluster-mesh/src/modules/contracts.ts` and `packages/cluster-mesh/src/modules/catalog.ts` for registration. See `BRFB-EX4` for release preparation paths.

## Feedbacks — Feedback Loop
- [x] `BRFB-EX7` — Allow `Makefile` to run the feedbacks conformance spec through the existing PostgreSQL target in the CI `postgres` lane. This adds live SQL coverage to the lane. Roll back by removing the second invocation.
- [x] `BRFB-EX6` — Allow `.github/workflows/ci.yml` and `scripts/ci/ci-expected-results.test.mjs` to wire and verify Chat Core's same-PR sibling receipts at the checked-out SHA. Allow `scripts/ci/frozen-registry.mjs` and `scripts/ci/ci-lockfile-installs.test.mjs` to withhold the prospective contracts lock until publication or local candidate supply. Allow `packages/cluster-mesh/tests/storage/cold-workspace.sh` and `packages/cluster-mesh/tests/engram-memory/qualification.mk` to supply the archive to both installed-memory consumers. Revert these changes and the consumer-lock marker together once the registry serves 0.3.4. Also allow `packages/remote/Dockerfile.dockerignore` to copy the publication helper that registry imports.
- [x] `BRFB-EX5` — Allow `Makefile` and `scripts/ci/qualify-chat-pair.mjs` to pack and install the built contracts sibling in the chat pair probe while 0.3.4 awaits publication. Revert the recipe and probe changes together.
- [x] `BRFB-EX4` — Prepare 0.54.0 after main released 0.53.0. Update `packages/cluster-mesh/CHANGELOG.md`, `packages/cluster-mesh/src/memory/host-entry.ts`, `packages/cluster-mesh/src/modules/catalog.ts`, `packages/cluster-mesh/tests/modules/registry.spec.ts`, `packages/cluster-mesh/tests/workstation/package-surface.spec.ts`, `packages/remote/package.json`, `package-lock.json`, `api/package-lock.json`, and `scripts/ci/consumer-locks.json`. The pins and compatibility ranges follow the new candidate, and the frozen contracts digest follows the rebuilt 0.3.4 archive. Roll back these release edits together.
- [x] `BRFB-EX1` — exception: registering `feedbacks` in `CLUSTER_MESH_PROVIDER_MODULE_IDS` (`src/modules/contracts.ts`) and in the module catalog (`src/modules/catalog.ts`) so the loader follows the existing registry pattern. Reason: every delivered module is registered there; impact: one provider id and one catalog entry, no behaviour change for existing modules; rollback: remove both entries and the four export lines.
- [x] `BRFB-EX2` — exception (fourth round): appending `FEEDBACKS_NAMESPACE` (`/feedbacks`) to `CLUSTER_MESH_NAMESPACES` in `packages/contracts/src/cluster-mesh-namespace.ts`, the closed list behind `ClusterMeshNamespace`. Reason: CI typecheck refuses `/feedbacks` in `compose/feedbacks.ts` and `modules/catalog.ts` without it; impact: one appended entry after `/pages` (no earlier index moves, frozen 0.3.0 tuple and the `/code-git` fixture set unchanged, contracts version not bumped in this lot); rollback: remove the constant and its tuple entry.
- [x] `BRFB-EX3` — exception (fourth round): updating the exact namespace-count assertions in `packages/cluster-mesh/tests/namespace-module-contract.spec.ts` (31 to 32, manifest count, unmounted list) and `packages/cluster-mesh/tests/packaging/pages-consumer.spec.ts` (packed probe length 31 to 32; the latter is inside the allowed packaging path). Reason: both fix the closed list exactly; impact: counts follow the appended entry, no assertion dropped; rollback: restore with `BRFB-EX2`.

## Feedbacks — Orchestration Mode (AI-selected)
- [x] **Mono-branch**, one owner. No UAT: no UI in this lot.

## Feedbacks — Plan / Todo (lot-based)
- [x] **Lot 1 — Contract**: types, validation, stable error codes, authority and storage ports.
- [x] **Lot 2 — Storage**: in-memory adapter and PostgreSQL adapter over additive SQL, one shared conformance suite (PostgreSQL execution gated on a host executor in CI).
- [x] **Lot 3 — Routes**: Hono factory with injected authority, rate limit port, same-origin and content-type checks on writes.
- [x] **Lot 4 — Wiring**: index, loader, compose, declared subpath exports, catalog registration (`BRFB-EX1`).
- [x] **Lot 5 — Tests**: contract, conformance (memory in full, PostgreSQL gated on an injected executor), routes, isolation between two apps and two accounts, concurrent double rating, moderation, erasure of one account. Run locally 2026-12-22 before 18:10 from a scratch copy (no install on this workstation): 31 passed; the repository suite itself is for CI.
- [ ] **Lot 6 — Review**: SQL table definitions handed to the engram team; no deployment, no publication, no version change in this lot.
- [x] **Lot 7 — Batch moderation (second round)**: every text carries a growing revision, decisions name the read revision and refuse stale ones, an oldest-first waiting list per app with cursor and opaque reference, an append-only decision log readable and reversible by the owner, and a bulk decision port limited by a caller argument. The automatic reviewer itself is out of this lot; waiting latency stays a host choice (no delay is hardcoded here). Tests first (batch, conformance, contract, PostgreSQL shape, routes), no run after 18:12 local time on 2026-12-22; CI runs them. Contract v2: revision, changed-at, opaque reference, closed reason codes (`ok`, `spam`, `abuse`, `off_topic`, `legal`, `other`), `stale_revision` and `batch_too_large` codes. Memory adapter carries the queue, log and bulk rules above. PostgreSQL: `002-batch-moderation.sql` adds `text_revision`/`text_changed_at`, the per-app waiting index and the append-only `feedbacks_decisions` log; the adapter guards decisions on revision and state in one UPDATE, then inserts the log row. Account erasure deletes ratings and log rows (author or actor) in the same call. Routes: `GET /moderation/waiting`, revisioned `POST /moderation/decision`, bulk `POST /moderation/decisions` bounded by the required `moderationBatchLimit` router option; `/mine` returns text, state, revision and changed-at at once. Written 2026-12-22 before 18:12, not run on this workstation; CI is the judge.
- [x] **Lot 8 — Privacy correction (third round)**: each rating carries a random `crypto.randomUUID()` reference stored in its own column, created at first insert, stable across changes, renewed after withdrawal; it is the only reference in answers, waiting lists, bulk decisions and cursors (a date plus that identifier only; a changed or foreign cursor is a stable `invalid_cursor`). No account id, raw or encoded, in any answer, cursor, error or decision-log answer; the log keeps account and actor ids only as internal columns. Erasing an account deletes its ratings and the decisions about its own texts, and keeps decisions it made about other people's texts with a neutral actor. `002-batch-moderation.sql` folds into one clean `001-ratings.sql` (module never released; the SQL rule in `rules/schema-migrations.md` covers `api/drizzle/` only). Tests first, not run on this workstation (cut-off passed); CI runs them. In progress: existing specs updated to the uuid-reference contract, and a route/port privacy walk with recognizable account ids added (decodes every token, asserts no account id anywhere, foreign and tampered cursors refused). Core contract and paging now carry the uuid reference and date-plus-identifier cursors, and the memory adapter answers by reference only (account id kept in stored rows, erased actors neutralised). The PostgreSQL adapter answers by `rating_id` only (account id kept as an internal column; erasure deletes author decisions and neutralises the actor). The router resolves a reference to its target for the moderator check, then decides by reference, and the SQL is one clean `001-ratings.sql` (`002-batch-moderation.sql` deleted). Written 2026-12-22, not run on this workstation (cut-off passed); CI is the judge.
- [x] **Lot 9 — Typecheck correction (fourth round)**: CI typecheck on `a415358e7` refused `/feedbacks` against the closed namespace list and two misnamed imports (`FEEDBACKS_REASON_CODES` for `FEEDBACK_REASON_CODES` in the module index, `FeedbackBulkEntry` read from `contract.ts` instead of `storage.ts` in the router). `/feedbacks` is appended to `CLUSTER_MESH_NAMESPACES` after `/pages` (`BRFB-EX2`, no contracts version bump in this lot); the exact-count tests follow (`BRFB-EX3`: 31 to 32, manifest count, unmounted list, packed probe length, plus an append test mirroring `/pages`). Every import and export of the module was re-read by hand against its source (index, contract, paging, storage, limiter, memory, postgres and its rows, router and its guards, loader, compose, catalog `requiredMembers`, and the six feedbacks specs); the three reported names were the only mismatches. The API-mounted lists (28 namespaces in `api` and e2e) are unchanged because `/feedbacks` is not mounted there, like `/pages`. Written by hand, not run on this workstation; CI is the judge.

## Feedbacks — 0.54.0 integration
- [x] Resolve the main integration conflicts while retaining the Remote release plans below.
- [x] Apply the release preparation in `BRFB-EX4`, superseding the first-lot version and lock exclusions for this integration.

# Feature: Module scope of the cluster-mesh dist folder, 0.48.3 (`fix/cluster-mesh-dist-module-scope`)

## Dist scope — Objective
- [ ] Publish `@sentropic/cluster-mesh@0.48.3` with a small `dist/package.json`, so that Node no longer reads the 71 KB root manifest again for each imported file (h2a central over its 350 MiB limit; needed for the 24 December switch).

## Dist scope — Scope / Guardrails
- [x] Branch created from `origin/fix/es-toolkit-ghsa-mc5p` `db623179f` (#1331, which merges first); isolated clone `tmp/clones/cm-dist-scope`.
- [x] No container on this machine: CI is the judge. Make-only for the rest; commits of at most 150 changed lines, except lockfiles.
- [x] The exports map does not change; no timeout raised, no test skipped.

## Dist scope — Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**: `BRANCH.md`, `packages/cluster-mesh/**`, `package-lock.json`, `api/package-lock.json`, `packages/remote/package.json` (`clusterMeshCandidate` only)
- **Forbidden Paths**: every other path, including `Makefile`, `docker-compose*.yml`, `.github/workflows/**`, `.cursor/rules/**`
- **Conditional Paths**: none

## Dist scope — Feedback Loop
- [x] `BRDS-FL1` — `attention`: `{"type":"module"}` alone would break tree shaking. Bundlers read `sideEffects` from the nearest `package.json`: one esbuild import of the package went from 1,885 to 37,919 bytes. The file therefore repeats the root list for `dist` (243 bytes); the esbuild outputs are then identical to 0.48.2.
- [x] `BRDS-FL2` — `attention`: one file resolved the package by its own name (`registry/memory-provider.ts`). It now uses a relative URL, and a guard refuses any new case.
- [ ] `BRDS-FL3` — `attention`: h2a must build a new image with 0.48.3. Its image policy refuses a `package.json` that the image manifest does not list.

## Dist scope — Orchestration Mode (AI-selected)
- [x] **Mono-branch**, one owner. No UAT: no user-facing change.

## Dist scope — Plan / Todo (lot-based)
- [x] **Lot 1 — File**: `scripts/dist-scope.mjs`, run by `build` after tsc and by `prepack` (the release candidate runs tsc directly, then packs).
- [x] **Lot 2 — Tests**: `tests/workstation/dist-module-scope.spec.ts` (new), `tests/workstation/local-h2a-image-dist-scope.spec.ts` (new), `tests/packaging/dist-module-scope.spec.ts` (new, on the installed archive), `tests/workstation/package-surface.spec.ts` (version). API, UI and E2E test files: none changed.
- [x] **Lot 3 — Version 0.48.3**: every reference that 0.48.2 changed.
- [ ] **Lot 4 — PR**: open to `main`, ready for review, after #1331; CI green; not merged and not published by this branch.

# Feature: Resolve es-toolkit 1.53.2 for GHSA-mc5p-3gj7-h877 (`fix/es-toolkit-ghsa-mc5p`)

## GHSA-mc5p — Objective
- [ ] Make `security-sca-gate` pass again on `main` and on every pull request: no live lock resolves an es-toolkit inside `>=1.26.0 <1.53.1` (CVE-2026-144776, high).

## GHSA-mc5p — Scope / Guardrails
- [x] Branch created from `origin/main` `641002ce7`; isolated clone `tmp/clones/es-toolkit-fix`.
- [x] Make-only; `ENV=test-es-toolkit` last; one container at a time, none after 16:50 local time on 2026-12-22.
- [x] Lock entries only: no manifest, no override, no register entry, no gate change.

## GHSA-mc5p — Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**: `BRANCH.md`, `package-lock.json`, `ui/package-lock.json`, `scripts/ci/tool-locks.json`
- **Forbidden Paths**: every other path, including `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `.security/**` and `tools/memory-mcp-l5/artifacts/lock-snapshots/**`
- **Conditional Paths**: none

## GHSA-mc5p — Feedback Loop
- [x] `BRESTK-FL1` — `acknowledge`: three other catalog profiles already resolve es-toolkit 1.54.0, outside the advisory range. They stay as they are, so that nothing is downgraded.
- [x] `BRESTK-FL2` — `attention`: Dependabot #1330 moves `ui/package-lock.json` alone to 1.54.0. It does not cover the root lock or the catalog.

## GHSA-mc5p — Orchestration Mode (AI-selected)
- [x] **Mono-branch**, one owner. No UAT: no user-facing change.

## GHSA-mc5p — Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline**: list the live locks. Only three files name es-toolkit; `api` and `packages/remote` have no entry of their own.
- [x] **Lot 1 — Locks**: root 1.50.0, ui 1.46.1 and one catalog profile 1.53.0 to 1.53.2 (version, URL, integrity, `workspaces` metadata of the published manifest).
  - [x] The sha512 of the downloaded archive equals the registry integrity, and the registry signature of that integrity verifies.
  - [x] Comparison of the three files without the es-toolkit entries: identical to the base.
- [ ] **Lot 2 — Gates** (API, UI and E2E test files: none changed)
  - [ ] `make test-security-sca-gate ENV=test-es-toolkit`
  - [ ] `make test-ci-lockfile-installs ENV=test-es-toolkit`
  - [ ] CI: `security-sca-gate`, `security-code-api (sca)`, `security-code-ui (sca)`
- [ ] **Lot 3 — PR**: open to `main`, ready for review, not merged by this branch.

# feat(workstation): port the h2a local-workstation runtime into @sentropic/cluster-mesh

## Objective
- [x] Publish `@sentropic/cluster-mesh@0.48.0` carrying the h2a local-workstation runtime as the verbatim port under `packages/cluster-mesh/src/workstation/local/h2a/` (rhanka/h2a `v0.98.13-rc.17`, `0f224e6c4`), behind a typed host-injection API (`INJECTION_MANIFEST`, 20 `registerX` seams, `assertInjected()`) and 248 enumerated deep exports (`scripts/h2a-deep-exports.mjs` is the single writer of that `package.json` block). No production path imports the subtree yet; the h2a thin consumer (rhanka/h2a PR #1255) switches on 24 December. The 0.47.0 memory service is untouched.
- [ ] Publish `@sentropic/cluster-mesh@0.48.1` carrying the post-rc.17 delta to `b47841692` and the R2 security port (rhanka/h2a #1264) under the same port. Open: nothing has run yet.
- [ ] Publish `@sentropic/cluster-mesh@0.48.2` (branch `fix/cluster-mesh-mutation-lock-retry`): conductor seat writes await the mutation lock without blocking the central loop, and four `h2a remote` fixes (P17).

## Lots (P1-P15)
- [x] P1-P6 — verbatim copy of the h2a `runtime/` and `registry/` trees (merged from `origin/port/h2a-p1` … `origin/port/h2a-p6`).
- [x] P7 — leaf/host/vendor modules, self-import rewrites, cold-workspace dependency locks.
- [x] P8/P8b/P8c — stable injection API, host-path seams (`registerHostPaths`), lockfile-guard allowlist for the verbatim npm payload strings.
- [x] P9 (consumer side, rhanka/h2a `feat/thin-h2a-p9`) — registers every seam and calls `assertInjected()` at boot.
- [x] P10 — re-port of the rc.17 delta, enumerated deep exports, CI source-lane staging of `packages/cluster-mesh/scripts`.
- [x] P11 — selected-fixture lock kept at 0.48.0.
- [x] P12 — review corrections F1/F2-wording/F3/F4/F7 and F5 defects D1/D2/D4 (see below); merge of `origin/main` (`fb6b4016f`) keeping 0.48.0.
- [x] P13 — delta-review corrections N1-N5, F2 code, F6 and F5-final defect D5 (see below); version stays 0.48.0 at P13 (0.48.1 in P15).
- [x] P14 — REVIEW-1311-p13 corrections P13-1/3/4/5/6/7 + source-lane test fix (see below).
- [ ] P15 — post-rc.17 port (`v0.98.13-rc.17`..`b47841692`), P14-1 lazy-bridge fix, version 0.48.1; REVIEW-rc18port corrections R1/R3/R4, R2 security port (rhanka/h2a #1264: `h2a_session_open` declared `pid`/`startTime` stripped), D1/D2 records, D3 host-injected shipped-entry digest tables (`registerShippedEntryDigests`, 21st seam; thin host registers its generator-owned current + prior tables, reads refuse without it) and D4 changelog; C1 bridge version read from the injected host (`embeddedPackageVersion` no longer exported from `runtime/mcp-central-descriptor`), C6 stale peer-load exemption removed, E1 unreadable bridge version announced as `unknown`, E2 managed-image worker preload refusal recorded as a known limitation (no code fix in 0.48.1). Runs still open.
- [ ] P16 — mutation lock (0.48.2): `h2a_conductor_grant`, `h2a_conductor_revoke` and `h2a_conductor_claim` take the writer turn asynchronously in `runtime/mcp/handlers.ts` (`withGovernanceTurn`); spec `local-h2a-grant-lock-contention.spec.ts`, red on 0.48.1 (2 of 3) and green after. Targeted specs only; CI not run yet.
  - [x] CI source lane: `local-h2a-grant-lock-contention.spec.ts` skips in the Wolfi container, whose BusyBox flock has neither `--timeout` nor `--no-fork`; it still runs on the Node 22 and 24.15 runner replays, where `CI` turns a missing flock into a failure. The lock is unchanged. CI not run yet.
- [ ] P17 — `h2a remote` (0.48.2), in `runtime/remote-agent/`; one commit and one spec per fix, targeted specs only, CI not run yet:
  - [x] A refused handshake writes its state and `err` code to `link-status.json`; `status` says what the owner must do for `recovery-required` (`local-h2a-remote-handshake-status.spec.ts`, red before 7 of 7).
  - [x] `.runner.lock` is reclaimed when its owner is proven dead on this host, pid reuse included, and never in doubt (`local-h2a-remote-runner-lock-reclaim.spec.ts`, red before 6 of 11). Consumer note: the h2a test `remote-agent-r4-runner-lock.test.js` pins the exact keys of the record and must accept `provenance`.
  - [x] `up` releases the worker's stderr pipe and returns; it never answers `ok` without `linkEstablished` and a `notice` (`local-h2a-remote-up-return.spec.ts`, real processes, red before 6 of 7).
  - [x] The `up` verb says `agentRunning: true` only for a start that gives a pid (same spec, 2 new cases, red before 2 of 2). CI source lane: the remote sandbox leaves the package `tmp/` when the package is under the host's /tmp (`fixtures/remote-agent-sandbox.ts`); the refusal of /tmp is unchanged. CI not run yet.
  - [x] `down` waits for the last status write, signals only between writes, and leaves neither lock nor quarantine (`local-h2a-remote-down-last-write.spec.ts`, real slow worker, red before 3 of 3; the fourth case covers the new lock removal).

## Scope / Guardrails
- [ ] Scope limited to `packages/cluster-mesh/**`, `BRANCH.md`, the lockfiles (`package-lock.json`, `api/package-lock.json`, `scripts/ci/tool-locks.json`, `packages/cluster-mesh/tests/storage/cold-workspace.sh`, packaging fixture), and the explicit exceptions below.
- [ ] Zero Python, no direct npm writes on the host except `npm --ignore-scripts` lock regeneration; `make`-only build/test/lint with `ENV=...` as the LAST argument; never `ENV=dev`; never `make clean-all`.
- [ ] Selective `git add` (never `git add .`), merge-only syncs of `origin/main` (never rebase), no force push, no AI attribution trailer.
- [ ] KNOWN TRAP: the packaging fixture `@sentropic/contracts` `resolved`/`integrity` must stay the registry values (`https://registry.npmjs.org/@sentropic/contracts/-/contracts-0.3.3.tgz`), never the local pack.
- [ ] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/**` (includes `THIRD-PARTY-NOTICES.md`, `scripts/h2a-deep-exports.mjs`, the ported `src/workstation/local/h2a/**` tree)
  - `package-lock.json`, `api/package-lock.json` (lockfile churn excepted from any line ceiling)
  - `packages/remote/package.json` (`clusterMeshCandidate` 0.48.1, then 0.48.2 only)
  - `Makefile` (WL-EX1)
  - `.security/ci-lockfile-policy.json` (WL-EX2)
  - `scripts/ci/ci-lockfile-installs.mjs`, `scripts/ci/ci-lockfile-installs.test.mjs`, `scripts/ci/tool-locks.json` (WL-EX3)
  - `package.json` (WL-EX4, root override only)
  - `.github/workflows/ci.yml` (WL-EX5, two staging lines only)
  - Merge-brought from `origin/main` (main's own files, never branch-authored): everything main lands between syncs, recorded as BRCM-EX entries in the exception process below.
- **Forbidden Paths (must not change in this branch)**:
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths**:
  - `api/drizzle/*.sql`
- **Exception process** (branch-authored, reviewed in PR #1311):
  - [x] **WL-EX1 `Makefile`** — scoped lint override for the verbatim subtree (`prefer-const`, `no-unused-expressions`, `no-this-alias` off only under `**/src/workstation/local/h2a/**`, rationale + removal condition at the override) and the cluster-mesh package lanes. `lint-artifacts` keeps the base config. (Review F9; removed at the next re-sync.)
  - [x] **WL-EX2 `.security/ci-lockfile-policy.json`** — one expiring exemption (`review_by 2027-06-30`) for the textual unlocked-npm check in 4 exact verbatim-copied product files (k8s bootstrap / self-upgrade payload strings, never CI installs); authoring-ref and workflow checks still apply. Provenance string updated to rc.17 (`0f224e6c4`) in P12 (F7).
  - [x] **WL-EX3 `scripts/ci/**`** — `ci-lockfile-installs.mjs` + its test (the 4-file exemption above, fifth-file refusal proven), `tool-locks.json` (exact tool graph for the new dependencies; P12/F1 drops the never-imported `hono-rate-limiter` as a requested tool — it remains only as the npm-resolved peer of `@hono/mcp`), `locked-tools.mjs` unchanged.
  - [x] **WL-EX4 root `package.json`** — `parse5@8.1.1` override only (no-op pin matching what both locks already resolve; see commit `4777ca3980`).
  - [x] **WL-EX5 `.github/workflows/ci.yml`** — two staging lines only (copy `packages/cluster-mesh/scripts` into the source-lane test tree, needed by `package-surface.spec.ts`); no job, timeout or condition change.
  - [x] **BRCM-EX1 merge `3beefbf3d4` of `origin/main` `fb6b4016fc`** — the 37 files main changed since merge base `f178605ef4`, brought in unmodified except `BRANCH.md` (this branch's plan, F4) and the clean-union `.github/workflows/ci.yml` (WL-EX5): `.github/workflows/ci.yml`, `BRANCH.md`, `apps/joint/image.mk`, `apps/joint/tests/image/fixtures/gate.sh`, `apps/joint/tests/image/fixtures/stack.ts`, `apps/joint/tests/image/fixtures/terminal.ts`, `apps/joint/tests/image/heap.test.ts`, `apps/joint/tests/image/peak.test.ts`, `apps/joint/tests/image/traffic.test.ts`, `packages/pages/docs/mcp.md`, `packages/pages/server/app.ts`, `packages/pages/server/body-admission.ts`, `packages/pages/server/router.ts`, `packages/pages/server/v1/artifact-application.ts`, `packages/pages/server/v1/artifact-routes.ts`, `packages/pages/shell/svelte/src/api.ts`, `packages/pages/tests/artifact-routes.test.ts`, `packages/pages/tests/body-admission.test.ts`, `packages/pages/tests/fixtures/upload-site.ts`, `packages/pages/tests/json-shape-limit.test.ts`, `packages/pages/tests/mcp-oauth.test.ts`, `packages/remote/Makefile`, `packages/remote/deploy/k8s/joint/README.md`, `packages/remote/deploy/k8s/joint/deployment.patch.yaml`, `packages/remote/deploy/k8s/joint/kustomization.yaml`, `packages/remote/deploy/k8s/joint/networkpolicy.patch.yaml`, `packages/remote/deploy/k8s/joint/service.yaml`, `packages/remote/deploy/k8s/overlays/joint-preprod/kustomization.yaml`, `packages/remote/deploy/k8s/overlays/joint-prod/kustomization.yaml`, `packages/remote/equivalence.json`, `packages/remote/scripts/preprod-release.ts`, `packages/remote/scripts/render-activation.sh`, `packages/remote/tests/activation-render.test.ts`, `packages/remote/tests/browser-gate/workstation.ts`, `packages/remote/tests/joint-manifests.test.ts`, `packages/remote/tests/overlay-contract.test.ts`, `scripts/ci/publish-joint-image.test.mjs`.
  - [x] **BRCM-EX2 merge of `origin/main` `fb7e72744c`** — the files main changed since merge base `50be98b279` (#1323, #1324, #1322), brought in unmodified except `BRANCH.md` (this plan first, main's plan carried at the end), `package-lock.json`, `api/package-lock.json` and `packages/cluster-mesh/tests/packaging/fixtures/selected/**`, which keep both versions: artifacts 0.2.36 from main, cluster-mesh 0.48.1 from this branch.

## P12 review corrections (REVIEW-1311 + F5 report)
- [x] F1 — `hono-rate-limiter` removed from `dependencies` (zero imports in the port); cold-workspace tool list and `tool-locks.json` profile updated; root/api/fixture locks regenerated.
- [x] F2 wording — the changelog no longer claims every host edge is injected; the nine direct `@sentropic/h2a-runtime` / `@sentropic/track` loads are named. Routing them through `inject-ports.ts` with a guard test is planned before the 24 December switch.
- [x] F3 — `THIRD-PARTY-NOTICES.md` added and listed in `package.json` `files`, with the verbatim MIT notices of the BPMN bundle closure inlined in `bpmn-port.js` (`bpmn-moddle`, `moddle`, `moddle-xml`, `min-dash`, `saxen`) and the h2a/engram MIT notice for the ported tree. `bpmn-port.js` stays byte-identical to its upstream source.
- [x] F7 — every provenance string now cites `v0.98.13-rc.17 (0f224e6c4)` (`inject-ports.ts`, `scripts/ci/ci-lockfile-installs.mjs`, `.security/ci-lockfile-policy.json`, plus the widened `index.ts` scope note).
- [x] D1 — `runtime/governance/seat-conductor` and `runtime/governance/seat-conductor-run` added to `H2A_DEEP_EXPORT_STEMS` and regenerated (248 deep exports); guard spec `local-h2a-deep-exports.spec.ts` compares the stems against the frozen thin-host imports (`fixtures/thin-h2a-imports.json`, from rhanka/h2a `origin/feat/thin-h2a-p9`).
- [x] D2 — optional `workerPreload` host path (`HostPathsPort` + `FocusBuildManagerOptions`) passed as `node --import <url>` when spawning the Focus build worker, so the fresh worker process registers the seams; real-process spec `local-h2a-focus-worker-preload.spec.ts`.
- [x] D3 — NOT changed, per ruling: the `@sentropic/engram` peer stays `>=0.36.0 <0.37.0` (h2a moves to 0.36.0 on its side).
- [x] D4 — `jose` peer widened to `^5.10.0 || ^6.1.0` (jose 5 keeps working; `auth-hono` and Pages untouched), so a clean h2a install resolves exactly one `cluster-mesh`.

## P13 corrections (REVIEW-1311-delta N1-N5, F2/F6 of REVIEW-1311, D5 of the F5 final)
- [x] N1 — the Focus worker preload now activates from the thin host's existing wiring alone: `hostPathsFromPackageRoot` derives `workerPreload` (`<root>/dist/cm-injections.js`), `assertInjected()` refuses host paths without it, and the default worker entry fails the job loudly (`worker_preload_missing`) instead of spawning a doomed worker. Spec: real `focus-worker` (tsc-emitted from sources) + real injection registry via `registerHostPaths` only, in `local-h2a-focus-worker-preload.spec.ts`.
- [x] N2 — `fixtures/thin-h2a-imports.json` regenerated from rhanka/h2a `1b93d8503` (247 stems; delta is exactly the two seat-conductor stems); the spec pins the count.
- [x] N3 — `THIRD-PARTY-NOTICES.md` version labels aligned with the root lock that resolves the bundle closure (`bpmn-moddle 10.3.1`, `moddle-xml 12.3.2`, `saxen 11.2.0`); changelog deep-path count corrected to 248.
- [x] N4 — BRCM-EX1 above records merge `3beefbf3d4` and its 37 main-brought files; the scope-check result is recorded below.
- [x] N5 — `JOSE_RANGE` re-spelled `>=5.10.0 <7.0.0` so the runtime `gateway/auth` preflight admits the same jose majors as the npm peer (`^5.10.0 || ^6.1.0`); range test covers 5.10/6.1/6.2/6.3 admitted, 5.9/7.0 refused.
- [x] F2 code — every direct `@sentropic/h2a-runtime` / `@sentropic/track` load (the nine edges of F2, ten files) now goes through `inject-ports.ts`: six via `loadH2aRuntime()` (focus publish, canevas pane capture, loop agents, remote-agent catalogue/terminal), human-output via the new `registerHumanOutputLoader` seam, and the three resolution edges (Track package probe, native-terminal op, Focus runtime dependencies) via the new `registerPeerPackageResolver` seam (20 seams total). Guard spec `local-h2a-peer-loads.spec.ts` forbids new direct peer loads outside `inject-ports.ts`.
- [x] F6 — `registryPackageManifestText` loads on registration (a primitive export cannot trap its own read): any read after `registerHostPaths` returns the exact file bytes in either wiring order; spec `local-h2a-registry-manifest.spec.ts` covers text-before-manifest in both orders.
- [x] D5 — provider evidence is synchronous again in `createMcpServer` via the new `registerProviderEvidence` (already-loaded module); a loader-only registration fills in late and now says so on the diagnostic stream. Spec `local-h2a-provider-evidence.spec.ts` opens AND claims (`h2a_session_open` → `h2a_conductor_claim`) in the same tick as server creation against a real git workspace/presence/journal: the claim lands (`claimedBy` set), while the loader-only control's claim is refused `attachment-provider-unverified`. h2a's F5 suites remain the packaged-dist acceptance.
- [x] Timing hunt (`HUNT-1311-timing`, FIN: GO WITH CORRECTIONS) — T1 (= D5, plus: no async load failure stays silent), T2 (= N1), T5 (= F6, plus: `bridge-lock`/`cli-registry` read the Track manifest through the strict `getTrackRegistryManifest()`), T6 (= F2 code) as above; T3 blocking — `currentCliVersion()` never returns a foreign package's version (name-matched walk deepened to 12, foreign fallback dropped) and `runBootUpgrade` treats `0.0.0` as `version_unknown` with no H4 pass, proven with the real detached `boot-worker.js` in a fixture thin layout (`local-h2a-upgrade-version.spec.ts`); small ones in this push — T4 (`createMcpServer` refuses a Track surface frozen empty at import), T7 (served version read at first use; unregistered focus kit refuses by name, worker result emission keeps the build outcome primary), T8c (package-name check in the runner entry walk), T8f (physical-prefix fallback prefers the registered package root), T11 (reset/snapshot caveat documented). Deferred per the hunt's conductor reading: T8 a/b/d/e/g, T9, T10 (before the first post-switch h2a release).

## P14 corrections (REVIEW-1311-p13 P13-1/3/4/5/6/7 + source-lane test fix)
- [x] Source lane — `validate-cluster-mesh (source)` staged test tree now installs `toml-eslint-parser@0.10.1` (declared dependency, imported via `registry/codex-toml.ts`): both `locked-tools.mjs` lines in `.github/workflows/ci.yml` plus the matching `scripts/ci/tool-locks.json` profile; no shipped file changes for this item.
- [x] P13-1 — `resolveH4ManagedRoot` derives `<prefix>/h2a-managed/<uid>` from the registered host root (`tryGetH2aPackageRoot()`) when the worker-path regexes miss (the boot worker now runs from cluster-mesh's dist in npm installs); auto-mode spec in `local-h2a-upgrade-version.spec.ts` (npm-prefix fixture, real `installation.json` via `publishState`, no `H2A_MANAGED_ROOT` override) proves the pass reaches the managed store instead of `managed_installation_absent`.
- [x] P13-3 — `nativeTerminalOpPath()` never memoises a miss while `registerPeerPackageResolver` is unregistered; call-before/call-after case in `local-h2a-peer-loads.spec.ts`.
- [x] P13-4 — `V2_FLAG_VERB` computed inside `parseVerb` from the live `V2_KEYS` (case in `local-h2a-timing-hunt.spec.ts`); `trackReadNames` rebuilt while empty in `shim-bridge.js`.
- [x] P13-5 — `version_unknown` is quiet in `describeBootUpgrade` (auto mode).
- [x] P13-6 — comment only: pre-registration `registryPackageManifestText` reads yield `""`; loud reads go through `registryPackageManifest`.
- [x] P13-7 — changelog sentence qualified to production paths (caller-supplied test seams excluded).

## Planned before the 24 December switch (not in this push)
- [ ] F5 — run the h2a suite through the thin consumer against the 0.48.1 candidate; port the store/MCP/manifest suites here.

## Scope check
- [x] `make scope-check ENV=test-ci-br80-source` at P13 commit time (2026-12-22): **PASS C2 (sentropic)** over the staged+unstaged P13 file set vs this file's allowed paths and WL-EX1..5 / BRCM-EX1.

## Main plan (carried by merge, record only) — Feature: Follow-ups of the shared process, artifacts 0.2.36 and the terminal event of a turn (`feat/pages-line-followups`)

## Main plan — Objective
- [ ] Bound the memory of the requests that wait beside a large upload, stop a comment from failing for a moment of load, and answer clearly when a path is already staged.
- [ ] Bring #1324 and #1322 in, so that CI runs once: the terminal event of a session turn reaches every reader, and `@sentropic/artifacts` 0.2.36 keeps file content as bytes.

## Main plan — Scope / Guardrails
- [x] Branch created from `fb6b4016f` (main after #1321); isolated clone `tmp/clones/pages-upload-limit`.
- [x] Make-only; `DOCKER_CONTEXT=kiri`; API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 `ENV=test-pages-upload-limit` last. One heavy run at a time, through the shared queue.
- [x] Commits of at most 150 changed lines; no attribution trailer; no force-push; no merge to main.
- [x] The owner approved the merge of #1323, #1324 and #1322. The conductor merges.

## Main plan — Branch Scope Boundaries (MANDATORY)
- Allowed Paths:
  - `BRANCH.md`, `packages/pages/docs/mcp.md`
  - `packages/pages/server/{body-admission.ts,router.ts,app.ts}`, `packages/pages/server/v1/artifact-routes.ts`
  - `packages/pages/tests/{body-admission,artifact-routes,comments-listings}.test.ts`, `packages/pages/tests/fixtures/upload-site.ts`
  - `apps/joint/tests/image/peak.test.ts`, `apps/joint/tests/image/fixtures/stack.ts`
  - By merge, never edited here: the files of #1324 (`api/src/services/chat/session-turn-host.ts`, `api/tests/api/session-turn-stream-end.test.ts`)
  - By merge, never edited here: the files of #1322 (`packages/artifacts/**`, both locks, `api/src/services/mcp/cluster-registry.ts` and three API tests, `packages/cluster-mesh/tests/packaging/{artifacts-tuple.spec.ts,fixtures/selected/**}`)
  - By merge, never edited here: everything of `origin/main` `50be98b27` (#1311, cluster-mesh 0.48.0)
- Forbidden Paths: every other path, including `Makefile`, `docker-compose*.yml` and `.cursor/rules/**`. Files that come by merge are never edited here.
- Conditional Paths (`BRPLF-EXn` required): `packages/pages/shell/svelte/src/reader-comments.ts`.
- **Exception process**:
  - [x] `BRPLF-EX1` (approved by the conductor): `packages/pages/shell/svelte/src/reader-comments.ts`, the page sends a refused comment request again.
    - Rationale: PostgreSQL ends a transaction of the comments that stays idle for 1 s, which a large upload can cause. The person had to post again, or saw "Comments are unavailable" after a comment that was recorded.
    - Impact: this file no longer equals the production copy (`sentropic-apps` `280d4632a`). A later synchronisation must keep this change.
    - Rollback: revert the commit.

## Main plan — Feedback Loop
- [x] `BRPLF-FL1` — `clarification`: 32 waiting requests of 0.5 MiB, made of small JSON objects, ended Pages beside the largest text (388 MB of heap, guard at 384 MB). #1321 has this defect. The line now holds 4 MiB of JSON at most, 1 MiB for one account.
  - Peak test on a loaded workstation. Without this bound, the load above ends Pages (385 MB of heap). With it, four runs pass: 960, 958, 873 and 960 MiB resident, for a limit of 1088.
- [x] `BRPLF-FL2` — `clarification`: `validate-joint` failed on main (run 51002513520) with a 503 on a comment. PostgreSQL had ended two transactions idle for more than 1 s (`25P03`). The test sent refused writes again, but not the reading that follows.
  - The final check of the comments, after the uploads, still has a single try. No time limit changes, and the 1 s limit of the transactions stays.
- [ ] `BRPLF-FL3` — `attention`: the canonical comments router answers `incomplete` for every error it does not know, not only for the database. The page also sends these again, three tries at most.
- [ ] `BRPLF-FL4` — `deferred`, outside this lot: requests of 1 MiB at most that never read stored files do not wait, and nothing bounds how many are handled at once. This was so before #1321.
  - Estimate by calculation, not measured: 10 to 12 MB of heap for one JSON of 50,000 small objects, so 30 to 35 of them held at the same instant would reach the guard at 384 MB. The closest measure is `BRPLF-FL1`: 32 of them in the line, beside the largest text, ended Pages.
- [ ] `BRPLF-FL5` — `attention`: the commit route of the upload page answered 500 for a path already staged, and now 409 `path_already_staged`. The upload page of 0.2.36 asks for another path on that code, so this change must be released with 0.2.36 or before it.
  - `artifacts_commit_upload` does not change here: 422 `verification_failed`, with the wrong reason `size/digest/MIME mismatch`. From artifacts 0.2.36 on it has `details.variant` `path_already_staged`.
- [x] `BRPLF-FL7` — `clarification`: the comment form blocks a second send while the first one runs. `CommentComposer.svelte` of `@sentropic/design-system-svelte` 0.73.0, the installed version: `submitBody` sets `internalSubmitting` before any `await` and returns at once while it is set; the text, both buttons and the keyboard shortcut are blocked.
- [x] `BRPLF-FL8` — `clarification`: a connection lost after the comment was recorded made a duplicate when the person posted again. A draft now keeps its ids until a definitive answer. Seen red on PostgreSQL first. A page reload loses these ids, and the draft with them.
- [ ] `BRPLF-FL6` — `attention`: with artifacts 0.2.34, Pages stays without an answer for 1159 ms at most during an upload at the limit (four runs on a workstation), and 1212 ms at most beside a full line (three runs). PostgreSQL ends an idle transaction of the comments after 1 s. To compare with 0.2.36.
- [x] `BRPLF-FL9` — `clarification`: three merge commits, `origin/main` `50be98b27`, #1324 `164f5ae26` and #1322 `1e817ea34`. Only `BRANCH.md` was in conflict. The locks and the packaging fixture merged by themselves and keep both versions: artifacts 0.2.36, cluster-mesh 0.48.0.
- [ ] `BRPLF-FL10` — `deferred`: Pages still installs artifacts 0.2.34 and cluster-mesh 0.45.0 from the registry, so it gains nothing from 0.2.36 yet. A later pull request takes 0.2.36 once it is published: `packages/pages/package.json`, the root lock and the version pinned by `tests/artifacts-host.test.ts`. It then measures the limits and the silence of Pages again (`BRPLF-FL6`).

## Main plan — AI Flaky tests
- [x] N-A: no AI provider in this scope.

## Main plan — Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: three reviewed pull requests, one test cycle.

## Main plan — UAT Management (in orchestration context)
- No UAT on this branch. The owner checks preprod after the joint image is deployed.

## Main plan — Plan / Todo (lot-based)
- [x] Lot 0 — Baseline & constraints
  - [x] Read the review of #1321, its four minor points, and declare scope and exceptions.

- [x] Lot 1 — The waiting line (#1323)
  - [x] A request whose client has just left never gets the place.
  - [x] The line is bounded by the JSON that it holds (`BRPLF-FL1`).
  - [x] The 413 says that text and other files are counted together.
  - [x] The tests wait for the request to be in line, instead of 50 ms.
  - [x] Peak test on the image: the line full in number, then in weight, with the load that ended Pages.
  - [x] Lot gate:
    - [x] `make test-pages SCOPE="tests/body-admission.test.ts" API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`
    - [x] `make -f apps/joint/Makefile peak-joint-image API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`

- [x] Lot 2 — Clear answers (#1323)
  - [x] 409 `path_already_staged`, seen red (500) on PostgreSQL first.
  - [x] The page sends a refused comment request again: same key, three tries at most, only for the two answers of the comments storage.
  - [x] Against PostgreSQL: one comment, whether the first try was recorded or not; an error after three tries.
  - [x] Lot gate:
    - [x] `make -f packages/pages/Makefile test-pages-db SCOPE="tests/comments-listings.test.ts tests/artifact-routes.test.ts" PAGES_TEST_APPARMOR=unconfined API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`

- [x] Lot 3 — Terminal event of a session turn (#1324)
  - [x] The end of a turn is delivered to every reader; `api/tests/api/session-turn-stream-end.test.ts` was red first.
  - [x] Merged unchanged from its reviewed head.

- [x] Lot 4 — `@sentropic/artifacts` 0.2.36 (#1322)
  - [x] Content stays bytes from the validation to the storage, with the same command hash and the same refusals.
  - [x] Merged unchanged from its reviewed head; versions, locks and the packaging fixture checked line by line against both sides.

- [ ] Lot 5 — Final validation
  - [x] `make typecheck-pages lint-pages API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`
  - [x] Full Pages suite with PostgreSQL before the three merges: 400 passed, 2 expected skips.
  - [x] After the three merges, on the workstation: root install, types of Pages, joint, artifacts and API, full Pages suite with PostgreSQL (400 passed, 2 expected skips), five API files (49 tests), `postgres-uploads` of artifacts.
  - [ ] In CI only: the whole artifacts and API suites, cluster-mesh with its packaging fixture, the joint image and its peak.
  - [ ] CI green, with the peak step of `validate-joint`.

# Feature: Read, answer and restart Claude sessions from Remote (`feat/remote-phone-answers-0530`)

## Objective
- [ ] From Remote, a person reads the conversation of a shared Claude session running on their workstation, sees what it writes and what it waits for, and opens its terminal at the present; the workstation decides what may leave.
- [ ] The phone in control answers a pending request of that conversation once, without a keystroke or a permanent permission.
- [ ] When the owner turns it on, Remote comes back by itself after a restart or an outage with only the shares still granted; it is off by default, and a local stop, a revocation or the hard expiry cancels it.

## Scope / Guardrails
- [x] Scope limited to `packages/cluster-mesh`, the structured chat specification (`BRCV-EX4`), the release versions (`BRCV-EX1`, `BRCV-EX7`) and the Remote unlock test (`BRCV-EX3`).
- [x] No migration, no route, no new runtime dependency.
- [x] Make-only workflow; `ENV=test-cm-conversation` as the last argument; heavy gates run in the CI.
- [x] Join the lots in the isolated worktree `tmp/cm-join` with `ENV=test-cm-join`.
- [x] The automatic start was developed in the isolated worktree `tmp/cm-autostart-pr` with `ENV=test-cm-autostart`.
- [x] The root workspace is reserved for user dev/UAT (`ENV=dev`); test campaigns run on dedicated environments, never on root `dev`.
- [ ] UAT qualification is commit-identical to the branch under qualification.
- [x] All new text in English; no attribution trailer; no force-push; no merge to main from this session.
- [ ] Commits of at most 150 changed lines: not met for 4 of 190 non-merge commits before this plan (largest 252), nor for the commit that replaces the inherited plan.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/**`
  - `package-lock.json` and `api/package-lock.json` for the cluster-mesh workspace version only (BRCV-EX1, BRCV-EX5, BRCV-EX7)
  - `spec/SPEC_EVOL_REMOTE_FASTLANE.md`
  - `packages/remote/tests/browser-gate/unlock.browser.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
  - `api/**`, `ui/**`, `apps/**` and `packages/remote/**`, except under `BRCV-EX1`, `BRCV-EX3` and `BRCV-EX6`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `package-lock.json`
  - `api/package-lock.json`
  - `packages/remote/package.json`
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRCV-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- [x] `BRCV-EX7` — `attention` The root and API package locks mirror the cluster-mesh workspace version for `0.53.0` under `BRCV-EX1`. Only the linked version changes. Restore the previous version in both locks to roll back. The Remote candidate pin (`BRCV-EX6`) still names `0.52.0` and does not change in this join.
- [x] `BRCV-EX5` — `attention` The root and API package locks mirror the cluster-mesh workspace version for `0.52.0` under `BRCV-EX1`. Only the linked version changes. Restore the previous version in both locks to roll back. The Remote candidate pin follows under `BRCV-EX6`.
- [x] `BRCV-EX6` — `attention`: `packages/remote/package.json` (`clusterMeshCandidate`). Reason: the Remote package pins the version of cluster-mesh, and `packages/remote/Makefile` compares the two. Impact: that version string only, no dependency change. Rollback: revert the commit.
- [x] `BRCV-EX3` — `attention` (CM-CI-3) — `packages/remote/tests/browser-gate/unlock.browser.ts`. The socket can hide the banner before the recovery POST completes. Wait for the reply and its visible confirmation within the same deadline. Test only. Revert this patch to restore the banner-only wait.
- [x] `BRCV-EX4` — `attention` Update section 7.6 of `spec/SPEC_EVOL_REMOTE_FASTLANE.md` with A1 as requested in the answer contract. The change documents Claude's one-time choices and the link limit. Revert the section with the grammar to roll back.
- [x] `BRCV-EX1` — `attention`: `package-lock.json`, `api/package-lock.json`, `packages/remote/package.json` (`clusterMeshCandidate`). Reason: the CI asks for a version bump of cluster-mesh and these files mirror that number. Impact: version strings only, no dependency change. Rollback: restore `0.48.3` in the three files.
- [x] `BRCV-EX2` — `attention` The comments leaf needs to admit the current cluster-mesh release. Raise its ceiling to `<0.54.0` in `packages/cluster-mesh/src/modules/catalog.ts` and test the new boundary in `packages/cluster-mesh/tests/modules/registry.spec.ts`. Restore the previous ceiling and test to roll back.
- [ ] `BRCV-FL1` — `attention` (review, minor): a `down` that joins a `killed` stop now keeps 1,500 ms for its private cleanup; `down` then `lifetime-exceeded` still loses the hard-expiry scan.
- [x] `BRCV-FL2` — `attention` (review, minor): corrected; an unreadable boot time disables parking for that pool of readers.
- [ ] `BRCV-FL3` — `attention` (review, minor): after a failed directory sync, a published withdrawal now signals the agent and reports `deny-unconfirmed`; a published grant is still reported as unavailable.
- [x] `BRCV-FL4` — `acknowledge`: `SEND_WAIT_NOTICES` is `true`; that the page removes resolved cards is not verified from this branch.
- [ ] `BRCV-FL5` — `attention`: still to be done: the official test suite, the trial of the whole with a real Claude session, and a real browser on the joined opening. The sentence lot passed its real-Claude check (5 of 5), and so did the mandatory live check on the follow-up lot (5 of 5), before the second terminal lot was joined.
- [x] `BRCV-FL6` — `attention`: corrected; a fresh watch republishes unchanged summaries, and after a refused list the first changed list that fits restarts the watch once.
- [ ] `BRCV-FL7` — `attention`: a second watch is counted as credit.
- [ ] `BRCV-FL8` — `attention`: mixed versions are unchanged; an older CLI or worker can leave private files without warning, and refuses the whole share list once a history agreement is recorded.
- [ ] `BRCV-FL9` — `attention` (review of the sentence lot, five minors): in two fault cases the notice can precede the sentence within one refresh; an unchanged file skips the replay binding, with no disclosure; a finished file without removal token stays until the reader removes it; with a misaligned transcript the end of a sentence is left out behind a gap.
- [ ] `BRCV-FL10` — `attention`: terminal opening limits: output is not masked, as before; a whole cursor of 2 or more needs a validated screen, otherwise the resume is refused and a fresh open is needed; a change of height alone can lose lines above until h2a refreshes its history; live resize needs the relay of stp-apps and the page; tmux sessions stay not operable.
- [x] `BRCV-FL11` — `acknowledge`: terminal reviews closed. Second review: 0 blocker, and its last major is corrected in this branch (a contiguous replacement screen is marked before its first byte). Review of the follow-up lot and of its join: PASS, 0 blocker, 0 major, 4 minors (`BRCV-FL12`). The last lot (CI and terminal corrections) has no independent review of its own.
- [ ] `BRCV-FL12` — `attention` (review, four minors): a refused catalogue that stays unchanged keeps conversations closed until a change or a reconnection; one unreadable boot time disables parking until the worker restarts; a dead sender whose process id is reused can block the confirmation of a stop; the comment above `SEND_WAIT_NOTICES` still states the former precondition.
- [ ] `BRCV-FL13` — `attention`: the branch is stacked on `integ/cluster-mesh-0520`, which is not on `main`.
- [ ] `BRCV-FL14` — `attention`: the h2a host still needs the two worker dispatches, and the user service needs the updated package.
- [ ] `BRCV-FL15` — `attention`: 0.52.0 and older readers reject a version 4 share list; upgrade the service and every reader together.
- [ ] `BRCV-FL16` — `attention` (join): every automatic start of the worker, even with its terminals still running, asks for a new agreement before a phone answer; a link loss alone does not.
- [ ] `BRCV-FL17` — `attention` (join): an agreement recorded by a 0.52.0 command while a 0.53.0 worker serves does not show the notice about answers; this mix of versions is not covered by a test.
- [ ] `BRCV-FL18` — `attention` (join): the import rule of the local service now names what the automatic start needs: three small files when the service starts, the worker code only when `remote` is stopped. To confirm in review.

## AI Flaky tests
- [x] N-A: no AI provider in the automated tests of this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- [x] Rationale: one package and one test cycle; side branches are joined into this one.

## UAT Management (in orchestration context)
- [ ] The owner opens on a phone a shared Claude session with a long history: terminal at the present, conversation, live text, older messages after the agreement, then stop sharing.
- [ ] UAT is performed on the integrated branch only.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Started from `origin/main` at `fab25f9dcd`; `origin/main` at `7c1d3b4714`, `9b22468562` and `9b5c28451d`, merged in.
  - [x] Scope validated: before `BRCV-EX1`, every file of `origin/main...HEAD` is under `packages/cluster-mesh`.
  - [x] Automatic start: base `a9bfc02975`, scope boundaries declared, no exception needed.
- [x] From `origin/main` at `9b5c28451d`, the remote screen and no work of this branch: **Lot 5i — After the trials of the small lot** (one test seen failing first for each defect)
  - [x] The lines of the past that a person asks to see let nothing in, by any way, until the output of now is there: the page says so over them, and what closes the keys ends by itself.
  - [x] Whoever takes control or types in the terminal before a conversation is known stays there: the page says that the conversation is ready, and one tap shows it.
  - [x] Nor does a text of the terminal that waited for control leave once the terminal opened again, or the terminal answer its program by itself. A message of the conversation and a stop do not wait for the lines of the terminal, and a message never answers a question of Claude.
  - [x] Who comes back to the page while the window of the passkey is still open can start over at once, and a proof that comes after all is still taken.
  - [x] A stop that never left says so, and what kept it: no control, or a text that was still leaving.
  - [x] A plan or another request that the workstation cut says that its rest is in the terminal; no name of a tool stands above a plan in place of a reason.
  - [x] The end of a line written at once, by a dictation or a paste, is in sight once the program has written it, unless a finger moved the lines.
  - [x] No sign of the French words of a long opening goes alone to the next line.

- [ ] **Lot 1 — Conversation of a Claude session**
  - [x] Find the transcript of one running Claude process and read it within bounds.
  - [x] Turn records into events; stream them within consent and the credit granted by the site.
  - [x] Screen tool results and finished text; withhold image data and URIs.
  - [x] Publish consented session summaries from the catalogue watch.
  - [ ] Lot gate:
    - [ ] `make typecheck-cluster-mesh ENV=test-cm-conversation`
    - [ ] `make lint-cluster-mesh ENV=test-cm-conversation`
    - [ ] `make test-cluster-mesh ENV=test-cm-conversation`

- [ ] **Lot 2 — Live text**
  - [x] Ship the live text plugin with the package (`assets/claude-live-text`).
  - [x] Validate, screen and bound the text read from private files; reconcile it with the transcript.
  - [x] Resume after a cut; stop the plugin work when its step ends; sweep expired files.
  - [ ] Lot gate: as Lot 1, plus the validation of the plugin by a real Claude.

- [ ] **Lot 3 — Requests of Claude**
  - [x] Project the permission, question or plan that waits, screened and without delaying the question.
  - [x] Offer the notice only on an explicit request; remove its files on displacement and close.
  - [x] Turn `SEND_WAIT_NOTICES` on (`BRCV-FL4`).
  - [ ] Lot gate: as Lot 1.

- [ ] **Lot 4 — History on consent**
  - [x] Ask the agreement on the local terminal only; record it in the share store.
  - [x] Gate every read on it; page older messages by single-use cursor, resumed where interrupted.
  - [x] Verify older pages against one continuous read across split lines, reordered tool results, withheld image data and scan deadlines.
  - [x] Open verified conversations after a slow scan and retry older pages for up to three reads per request.
  - [x] Bound unverified first-page retries to 20 reads and keep following live lines as they grow past 8 MiB.
  - [ ] Lot gate: as Lot 1.

- [ ] **Lot 5 — Stop and withdrawal**
  - [x] A withdrawal cancels pending sends before it is published and reports the unconfirmed ones.
  - [x] Stop, drain, kill and expiry retire authority and shares; one drain result for all causes.
  - [x] One share store for the local and the public entry points.
  - [x] Parked readers are closed on withdrawal, shutdown and unmeasurable pause.
  - [ ] Lot gate: as Lot 1.

- [ ] **Lot 6 — Disk and link admission**
  - [x] Fence overdue links on the boot clock before draining stop and revocation orders.
  - [x] Admit the workstation without disk writes during synchronisation.
  - [x] Sync revocations to disk; keep a silent network from quarantining the workstation.
  - [x] Ask the site before authenticating; keep the former wait on sites without the question.
  - [ ] Lot gate: as Lot 1.

- [ ] **Lot 7 — Terminal opened at the present**
  - [x] First opening sends the screen of now with the last lines above, then live output.
  - [x] Fall back to the kept output when the host has no screen to give.
  - [x] Terminal traffic no longer holds up the conversation.
  - [x] A withdrawal still stops everything, proved in two processes.
  - [ ] Lot gate: as Lot 1, plus a real browser on the joined opening.

- [ ] **Lot 8 — Sentences before the card**
  - [x] `feat/cluster-mesh-conversation` at `62867c2c13` joined into this branch.
  - [x] The retained sentence is published before the permission notice; each preview is reconciled once.
  - [x] Real-Claude check of this lot: 5 of 5.
  - [ ] Lot gate: as Lot 1.

- [ ] **Lot 9 — After the trials of the session pane (0.52.0)**
  - [x] Tests: failed dials across a site installation keep ordinary retries; a lost reply still waits.
  - [x] Tests: the duplicate link wait survives a worker stop before the site replies.
  - [x] After a clean site close, a dial failing before the greeting follows ordinary delays; a lost reply waits 47 s.
  - [x] After Escape follow Claude’s session status, preserve armed loops and ignore stale task counts.
  - [x] Reset the old summary on session change and document context timing after `/resume`.
  - [x] Guard pane files by modification time when a process number is reused.
  - [x] Mark terminal returns filled only with the host screen and the last 1,000 available history lines.
  - [x] Preserve split resets across snapshots, distinguish cleared summaries and keep live pane files across clock changes.
  - [x] Suppress carried names after `/clear` and verify distinct names on `/resume`.
  - [x] Flush pending terminal bytes before snapshots and handle registry decoder failures.
  - [x] A stale session list withholds finished session summaries as well as live ones.
  - [ ] Lot gate: as Lot 1.

- [ ] **Lot 10 — Session pane**
  - [x] Publish verified activity, progress and account details only for eligible shares.
  - [x] Check title changes and finished rows in `pane.spec.ts` and `pane-title.spec.ts`.
  - [ ] Verify the pane on a phone after reconnecting.

- [ ] **Lot 11 — Conversation masking**
  - [x] Screen previews, history, notices and labels under fresh local consent.
  - [x] Verify individual consent changes and rejected frames in `consent.spec.ts` and `masking-wire.spec.ts`.
  - [x] Mask credentials continued on the next line and name that limit in the agreement (`masking-lines.spec.ts`).
  - [ ] Review the masking notice and raw terminal warning on the workstation.

- [ ] **Lot 12 — Pairing renewal**
  - [x] Renew the pairing across sleep and outages while respecting expiry and local stops.
  - [x] Check lease changes and verification in `link-renewal.spec.ts` and `renewal-stops.spec.ts`.
  - [x] Keep the paired h2a family across version formats, so an update asks for nothing (`renewal-protocol.spec.ts`).
  - [ ] Verify renewal and recovery with the deployed site.

- [ ] **Lot 13 — Reconnection hold-off**
  - [x] Bound the wait after reboot and preserve it across unanswered admission attempts.
  - [x] Check the last millisecond before authentication in `link-holdoff.spec.ts` and `link-query-restart.spec.ts`.
  - [ ] Verify a restart after a workstation reboot.

- [ ] **Lot 14 — Refused start**
  - [x] Preserve the serving worker, grants and pending sends when another start fails.
  - [x] Check competing starts and stop confirmation in `refused-up.spec.ts` and `local-h2a-remote-up-return.spec.ts`.
  - [x] Show the reason of an unexpected stop on the status line.
  - [ ] Verify the refusal and stop messages from a second terminal.

- [ ] **Lot 15 — Control kept after a short link loss**
  - [x] Keep control suspended for 30 s after a link loss instead of releasing it after 200 ms (found by h2a on a9bfc02975).
  - [x] Accept no input before a complete fresh list.
  - [x] Release control on a withdrawn share, a stop, a kill, an ended session, an expired agreement or a lost clock qualification.
  - [x] Confirm a stop by `kill` only when the exit of that exact worker is proved.
  - [x] Word the status `enrolment-hard-expired`.
  - [x] Mistral review: `APPROVE`, no defect.
  - [x] In container, whole `tests/workstation`: 2,053 passed, 12 skipped and 1 failed; that one corrected in the test and replayed 22 of 22. Types and lint without error.
  - [x] Replay the h2a tests on the new archive. Done on 25/12: lh09 31 of 31, lh09-host 9 of 9, r50 4 of 4, the two tests seen red once green 10 times of 10.

- [x] **Lot 16 — Automatic start: supervision, pairing and shares**
  - [x] A private switch, off by default, pinned to the chosen pairing; local activation needs a confirmation and a qualified clock.
  - [x] The user service supervises the worker, and `disable remote` stops it.
  - [x] A share moves to a new terminal only after its unique conversation owner is verified twice; withdrawals stay in force.
  - [x] Old grants migrate with one command only when their site is proven, and are refused otherwise.
  - [x] Worker entry points, README, specs and fixtures with fakes.
  - [x] Lot gate:
    - [x] On the original work over `0f7611dd32`: `auto-` specs 107/107 in container, neighbouring specs 349 passed.

- [ ] **Lot 17 — Automatic start: review**
  - [x] Mistral review: `REQUEST CHANGES`.
  - [x] M4: the share list keeps its format while a withdrawal remains, and revoking every grant keeps the withdrawals.
  - [x] m4: the drain latches before cancellation.
  - [x] m5: activation keeps a second private copy of the stop paths.
  - [x] m6: the README warns that older readers may show `shares=0`.
  - [x] Second Mistral review: `REQUEST CHANGES` on M5 only (a failed latch write in the drain), corrected.
  - [x] Third Mistral review of M5 and of the stop on a slow disk: `APPROVE WITH CHANGES`, its Defect 1 (a stop during an interactive `up`) corrected.
  - [x] On its final tree (`93a59dd9e9`), in container: `auto-` 112 passed, `local-h2a-remote` 37 passed and 1 skipped, `local-control` 12 passed, last write 3 runs of 4 passed.

- [ ] **Lot 18 — Phone answers, control grace and automatic start joined (0.53.0)**
  - [x] Resolve the merge of `feat/workstation-auto-start-0530` (`93a59dd9e9`) so that both sides keep their behaviour.
  - [x] A suspended control waits behind a share check that could not finish; a refused share ends it at once (`auto-control.spec.ts`, `catalogue-list.spec.ts`).
  - [x] A session that came back by itself is read only for answers until a new agreement and a live control (`auto-answers.spec.ts`).
  - [x] `answers.off`, `down`, `kill` and `disable remote` each take back a pending answer and stop only what they say (`auto-answers.spec.ts`).
  - [x] `disable remote` no longer reports success while a worker opened by hand may still run (`auto-module.spec.ts`).
  - [x] The public link also closes a moved share on an exclusion of its former ID (`auto-move.spec.ts`).
  - [x] Three specs follow the automatic start: a kill with no share left to deny, the installed copy and the import rule of the local service (`link-durable.spec.ts`, `local-service.spec.ts`, `local-unit.spec.ts`).
  - [x] `conversation/link-stop.spec.ts` no longer waits for an exact number of events, which a resume can skip.
  - [x] README and CHANGELOG: new agreement after an automatic start, share list version 4, way back to 0.52.0.
  - [ ] Whole `tests/workstation`, types and lint in container on the joined tree.
  - [ ] Independent review of the join.

- [x] **Lot 19 — Remote review fixes (0.53.0)**
  - [x] Close open terminals on exclusion of a former ID or a conclusive refusal, including idle terminals and those without credit.
  - [x] Check the previous worker directory on repeated disable and report a failed share purge.
  - [x] Check both import quote styles, the 10 s limit on repeated unfinished checks and answers after a move to a new session ID.
  - [x] Reserve a publication and its bytes before writing a phone answer. Refuse with `not-taken` when credit runs out (`conversation/answers.spec.ts`, `conversation/credit.spec.ts`).
  - [x] Close an idle terminal on the first check after a watch restart and publish withdrawals made during the index write (`auto-move.spec.ts`).
  - [x] Confirm a cancelled handoff after worker exit, preserve purge failures and remove both stop addresses only after confirmation (`auto-module.spec.ts`).
  - [x] Send `down` and `kill` to the listener at the address even before it publishes its record. Keep PID checks for fallback signals (`auto-module.spec.ts`, `conversation/stop.spec.ts`, `refused-up.spec.ts`).
  - [x] Repeat the entire stop on disable and retry. Recover only the address, ignore dead owners, preserve later activations and keep the switch if saving the only copy fails (`auto-module.spec.ts`).
  - [x] Verify worker exit, serving closure, shares, handoffs, authority and clock removal. Refuse on storage errors and never bypass the serving lock (`auto-module.spec.ts`, `link-runtime.spec.ts`).
  - [x] Recheck exclusions after the index write and clear journal reservations on attach and restart (`auto-move.spec.ts`, `conversation/credit.spec.ts`).
  - [x] Local stop review passed 607 tests in 28 named repository specs and 24 temporary socket tests against 0.48.5, 0.51.0, 0.52.0 and the integration worktree. No skips or longer timeouts. The separate TypeScript check reported the same 105 errors as `c97eb21426`, none in the edited files.
  - [x] Verify the worker before signalling, retire stale addresses and keep a stop across startup (`local-h2a-remote-runner-lock-reclaim.spec.ts`, `refused-up.spec.ts`, `auto-module.spec.ts`).

- [ ] **Lot N-2 — UAT**
  - [ ] Phone, real Claude session: terminal at the present, with timings.
  - [ ] Conversation, live text, what Claude waits for, older messages after the agreement.
  - [ ] Stop sharing and stop the link while text is arriving: nothing leaves afterwards.
  - [ ] Non-regression: terminal control and input, return after sleep and network change.
  - [ ] After a restart with automatic start on: the shares come back, the cards have no choices, then a new agreement and control allow an answer.
  - [x] Automatic start: N-A for the web app, the Chrome plugin and the VSCode plugin, no change there.

- [x] **Lot N-1 — Docs consolidation**
  - [x] N-A: this branch adds no `spec/BRANCH_SPEC_EVOL.md`.
  - [x] README documents automatic return.
  - [x] Release note: section `0.53.0` of `packages/cluster-mesh/CHANGELOG.md`.

- [ ] **Lot N — Final validation**
  - [ ] Typecheck & Lint
  - [x] Retest UI, API and e2e: N-A, no change under `ui`, `api/src` or `e2e`.
  - [ ] Full cluster-mesh suite in the CI.
  - [x] Bump `packages/cluster-mesh` to `0.52.0` (`BRCV-EX5`).
  - [x] Bump `packages/cluster-mesh` to `0.53.0` (`BRCV-EX7`).
  - [x] CI of #1358: the phone answer reaches the trunk through its entry point; both consumer lists follow.
  - [x] CI of #1358: the packed vectors expect the longer permission records (grant, `answers`, `words`).
  - [x] Phone answers, container trial after the review: 1,034 of 1,034 in conversation, 5 of 5 in phone-answers, `answers.spec.ts` green 3 more times, types and lint without error.
  - [x] Mistral review of the phone answers: `APPROVE WITH CHANGES`, D1 (invisible characters in the answerable card) corrected, D2 closed by the container run.
  - [ ] Real trial of the automatic start in the lab.
  - [ ] Final gate step 1: create/update PR using `BRANCH.md` text as PR body (source of truth).
  - [ ] Final gate step 2: run/verify branch CI on that PR and resolve remaining blockers.
  - [ ] Final gate step 3: once UAT + CI are both `OK` and publication is approved by the owner, commit removal of `BRANCH.md`, push, and merge.

# Feature: One conductor seat per local clone (`fix/conductor-seat-per-clone`)

## Objective
- [ ] Two local clones of one repository each keep their own conductor seat: delegation and seat queries stay within the caller's clone.

## Scope / Guardrails
- Scope limited to the governance and MCP runtime of `packages/cluster-mesh` and its tests.
- No migration.
- Make-only workflow, no direct Docker commands.
- The root workspace is reserved for user dev/UAT (`ENV=dev`) and must remain stable.
- Branch development happens in the isolated worktree `tmp/cm-conductor-id`.
- Automated test campaigns run on dedicated environments, never on root `dev`.
- UAT qualification must be commit-identical to the branch under qualification.
- In every `make` command, `ENV=<env>` is passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/governance/conductor.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/governance/launch-check.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/governance/operator-seat-grant.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/governance/reconcile.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/governance/vibe-delegation.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/mcp/handlers.ts`
  - `packages/cluster-mesh/src/workstation/local/h2a/runtime/mcp/server.ts`
  - `packages/cluster-mesh/tests/workstation/fixtures/conductor-seat-store.ts`
  - `packages/cluster-mesh/tests/workstation/local-h2a-conductor-clones.spec.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- [x] BR05-EX1 allows `packages/cluster-mesh/src/workstation/local/h2a/runtime/onboarding-core.ts` to pass Git failure details to delegation. Existing callers retain the undefined return. Revert the optional callback and its use to roll back.
- [ ] `attention`: the branch is stacked on `integ/cluster-mesh-0520`, which is not on `main`.
- [x] Refuse delegation with a Git diagnostic when the target or its main worktree cannot be identified, including before the first commit.
- [ ] `attention`: the package version stays 0.52.0, carried by the base; decide the release number before publication.

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Non-systematic means at least one success on the same commit and same command.
  - Never amend tests with additive timeouts.
  - If flaky, analyze impact vs `main` and record command, failing test file and signature here.
  - Capture explicit user sign-off before merge.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: one package, one final test cycle.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only. No UI file changes in this branch.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Isolated worktree `tmp/cm-conductor-id`, base `fd4ed711ad`.
  - [x] Test environment `ENV=test-cm-conductor-id`.
  - [x] Scope boundaries declared; no `BRxx-EXn` exception needed.

- [x] **Lot 1 — Conductor seat per clone**
  - [x] Delegation ignores an ancestor with the same repository ID and another Git common directory.
  - [x] The target clone's main root determines its seat. Another repository's live seat or scope conflict blocks delegation even through a linked worktree.
  - [x] The conductor and CONTROL can target occupied subfolders and linked worktrees inside their clone. A stale terminal cannot authorize another clone.
  - [x] Seat reads and launch checks accept a verified subfolder of the main root; an ambiguous result launches nothing.
  - [x] A bare workspace ID resolves to the main root of the verified live caller over MCP.
  - [x] Revoke and reconcile refuse a subfolder or a linked worktree.
  - [x] 19 Linux cases in `local-h2a-conductor-clones.spec.ts`, on isolated stores and fixture Git histories.
  - [x] Lot gate:
    - [x] `make test-cluster-mesh SCOPE=tests/workstation/local-h2a-conductor-clones.spec.ts ENV=test-cm-conductor-id`: 19 passed.

- [ ] **Lot 2 — Remaining checks**
  - [x] Round 4 baseline on `2e0f46dd1c` with the expanded delegation tests in `local-h2a-conductor-clones.spec.ts` reproduced 11 failures and 29 passes.
  - [x] Round 4 passed 97 tests in `local-h2a-conductor-clones.spec.ts`, `local-h2a-vibe-launched.spec.ts`, `local-h2a-grant-reattach.spec.ts` and `local-h2a-provider-evidence.spec.ts` with isolated stores.
  - [ ] Other `cluster-mesh` specs, run by the CI.

- [ ] **Lot N-2 UAT**
  - [ ] Not applicable: no web app, Chrome plugin or VSCode plugin change.

- [ ] **Lot N-1 — Docs consolidation**
  - [ ] Release note: revoke and reconcile now refuse a subfolder or a linked worktree; give the main root, or no path.

- [ ] **Lot N — Final validation**
  - [ ] Typecheck & lint.
  - [ ] Package version and changelog for the release that carries this change.
  - [ ] Publication approved by the owner.
  - [ ] Final gate step 1: create/update PR using this `BRANCH.md` text as PR body.
  - [ ] Final gate step 2: run/verify branch CI on that PR and resolve remaining blockers.
  - [ ] Final gate step 3: once CI is `OK` and publication is approved by the owner, commit removal of `BRANCH.md`, push, and merge.

# Feature: Read a Claude session from Remote (`integ/cluster-mesh-0520`)

## Objective
- [ ] From Remote, a person reads the conversation of a shared Claude session running on their workstation, sees what it writes and what it waits for, and opens its terminal at the present; the workstation decides what may leave.

## Scope / Guardrails
- [x] Scope limited to `packages/cluster-mesh`, the structured chat specification (`BRCV-EX4`), the release versions (`BRCV-EX1`) and the Remote unlock test (`BRCV-EX3`).
- [x] No migration, no route, no new runtime dependency.
- [x] Make-only workflow; `ENV=test-cm-conversation` as the last argument; heavy gates run in the CI.
- [x] Join the lots in the isolated worktree `tmp/cm-join` with `ENV=test-cm-join`.
- [x] All new text in English; no attribution trailer; no force-push; no merge to main from this session.
- [ ] Commits of at most 150 changed lines: not met for 4 of 190 non-merge commits before this plan (largest 252), nor for the commit that replaces the inherited plan.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/**`
  - `package-lock.json` and `api/package-lock.json` for the cluster-mesh workspace version only (BRCV-EX1, BRCV-EX5)
  - `spec/SPEC_EVOL_REMOTE_FASTLANE.md`
  - `packages/remote/tests/browser-gate/unlock.browser.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
  - `api/**`, `ui/**`, `apps/**` and `packages/remote/**`, except under `BRCV-EX1`, `BRCV-EX3` and `BRCV-EX6`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `package-lock.json`
  - `api/package-lock.json`
  - `packages/remote/package.json`
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRCV-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- [x] `BRCV-EX5` — `attention` The root and API package locks mirror the cluster-mesh workspace version for `0.52.0` under `BRCV-EX1`. Only the linked version changes. Restore the previous version in both locks to roll back. The Remote candidate pin follows under `BRCV-EX6`.
- [x] `BRCV-EX6` — `attention`: `packages/remote/package.json` (`clusterMeshCandidate`). Reason: the Remote package pins the version of cluster-mesh, and `packages/remote/Makefile` compares the two. Impact: that version string only, no dependency change. Rollback: revert the commit.
- [x] `BRCV-EX3` — `attention` (CM-CI-3) — `packages/remote/tests/browser-gate/unlock.browser.ts`. The socket can hide the banner before the recovery POST completes. Wait for the reply and its visible confirmation within the same deadline. Test only. Revert this patch to restore the banner-only wait.
- [x] `BRCV-EX4` — `attention` Update section 7.6 of `spec/SPEC_EVOL_REMOTE_FASTLANE.md` with A1 as requested in the answer contract. The change documents Claude's one-time choices and the link limit. Revert the section with the grammar to roll back.
- [x] `BRCV-EX1` — `attention`: `package-lock.json`, `api/package-lock.json`, `packages/remote/package.json` (`clusterMeshCandidate`). Reason: the CI asks for a version bump of cluster-mesh and these files mirror that number. Impact: version strings only, no dependency change. Rollback: restore `0.48.3` in the three files.
- [x] `BRCV-EX2` — `attention` The comments leaf needs to admit the current cluster-mesh release. Raise its ceiling to `<0.53.0` in `packages/cluster-mesh/src/modules/catalog.ts` and test the new boundary in `packages/cluster-mesh/tests/modules/registry.spec.ts`. Restore the previous ceiling and test to roll back.
- [ ] `BRCV-FL1` — `attention` (review, minor): a `down` that joins a `killed` stop now keeps 1,500 ms for its private cleanup; `down` then `lifetime-exceeded` still loses the hard-expiry scan.
- [x] `BRCV-FL2` — `attention` (review, minor): corrected; an unreadable boot time disables parking for that pool of readers.
- [ ] `BRCV-FL3` — `attention` (review, minor): after a failed directory sync, a published withdrawal now signals the agent and reports `deny-unconfirmed`; a published grant is still reported as unavailable.
- [x] `BRCV-FL4` — `acknowledge`: `SEND_WAIT_NOTICES` is `true`; that the page removes resolved cards is not verified from this branch.
- [ ] `BRCV-FL5` — `attention`: still to be done: the official test suite, the trial of the whole with a real Claude session, and a real browser on the joined opening. The sentence lot passed its real-Claude check (5 of 5), and so did the mandatory live check on the follow-up lot (5 of 5), before the second terminal lot was joined.
- [x] `BRCV-FL6` — `attention`: corrected; a fresh watch republishes unchanged summaries, and after a refused list the first changed list that fits restarts the watch once.
- [ ] `BRCV-FL7` — `attention`: a second watch is counted as credit.
- [ ] `BRCV-FL8` — `attention`: mixed versions are unchanged; an older CLI or worker can leave private files without warning, and refuses the whole share list once a history agreement is recorded.
- [ ] `BRCV-FL9` — `attention` (review of the sentence lot, five minors): in two fault cases the notice can precede the sentence within one refresh; an unchanged file skips the replay binding, with no disclosure; a finished file without removal token stays until the reader removes it; with a misaligned transcript the end of a sentence is left out behind a gap.
- [ ] `BRCV-FL10` — `attention`: terminal opening limits: output is not masked, as before; a whole cursor of 2 or more needs a validated screen, otherwise the resume is refused and a fresh open is needed; a change of height alone can lose lines above until h2a refreshes its history; live resize needs the relay of stp-apps and the page; tmux sessions stay not operable.
- [x] `BRCV-FL11` — `acknowledge`: terminal reviews closed. Second review: 0 blocker, and its last major is corrected in this branch (a contiguous replacement screen is marked before its first byte). Review of the follow-up lot and of its join: PASS, 0 blocker, 0 major, 4 minors (`BRCV-FL12`). The last lot (CI and terminal corrections) has no independent review of its own.
- [ ] `BRCV-FL12` — `attention` (review, four minors): a refused catalogue that stays unchanged keeps conversations closed until a change or a reconnection; one unreadable boot time disables parking until the worker restarts; a dead sender whose process id is reused can block the confirmation of a stop; the comment above `SEND_WAIT_NOTICES` still states the former precondition.

## AI Flaky tests
- [x] N-A: no AI provider in the automated tests of this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- [x] Rationale: one package and one test cycle; side branches are joined into this one.

## UAT Management (in orchestration context)
- [ ] The owner opens on a phone a shared Claude session with a long history: terminal at the present, conversation, live text, older messages after the agreement, then stop sharing.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Started from `origin/main` at `fab25f9dcd`; `origin/main` at `7c1d3b4714`, `9b22468562` and `9b5c28451d`, merged in.
  - [x] Scope validated: before `BRCV-EX1`, every file of `origin/main...HEAD` is under `packages/cluster-mesh`.
- [x] From `origin/main` at `9b5c28451d`, the remote screen and no work of this branch: **Lot 5i — After the trials of the small lot** (one test seen failing first for each defect)
  - [x] The lines of the past that a person asks to see let nothing in, by any way, until the output of now is there: the page says so over them, and what closes the keys ends by itself.
  - [x] Whoever takes control or types in the terminal before a conversation is known stays there: the page says that the conversation is ready, and one tap shows it.
  - [x] Nor does a text of the terminal that waited for control leave once the terminal opened again, or the terminal answer its program by itself. A message of the conversation and a stop do not wait for the lines of the terminal, and a message never answers a question of Claude.
  - [x] Who comes back to the page while the window of the passkey is still open can start over at once, and a proof that comes after all is still taken.
  - [x] A stop that never left says so, and what kept it: no control, or a text that was still leaving.
  - [x] A plan or another request that the workstation cut says that its rest is in the terminal; no name of a tool stands above a plan in place of a reason.
  - [x] The end of a line written at once, by a dictation or a paste, is in sight once the program has written it, unless a finger moved the lines.
  - [x] No sign of the French words of a long opening goes alone to the next line.

- [ ] **Lot 1 — Conversation of a Claude session**
  - [x] Find the transcript of one running Claude process and read it within bounds.
  - [x] Turn records into events; stream them within consent and the credit granted by the site.
  - [x] Screen tool results and finished text; withhold image data and URIs.
  - [x] Publish consented session summaries from the catalogue watch.
  - [ ] Lot gate:
    - [ ] `make typecheck-cluster-mesh ENV=test-cm-conversation`
    - [ ] `make lint-cluster-mesh ENV=test-cm-conversation`
    - [ ] `make test-cluster-mesh ENV=test-cm-conversation`

- [ ] **Lot 2 — Live text**
  - [x] Ship the live text plugin with the package (`assets/claude-live-text`).
  - [x] Validate, screen and bound the text read from private files; reconcile it with the transcript.
  - [x] Resume after a cut; stop the plugin work when its step ends; sweep expired files.
  - [ ] Lot gate: as Lot 1, plus the validation of the plugin by a real Claude.

- [ ] **Lot 3 — Requests of Claude**
  - [x] Project the permission, question or plan that waits, screened and without delaying the question.
  - [x] Offer the notice only on an explicit request; remove its files on displacement and close.
  - [x] Turn `SEND_WAIT_NOTICES` on (`BRCV-FL4`).
  - [ ] Lot gate: as Lot 1.

- [ ] **Lot 4 — History on consent**
  - [x] Ask the agreement on the local terminal only; record it in the share store.
  - [x] Gate every read on it; page older messages by single-use cursor, resumed where interrupted.
  - [x] Verify older pages against one continuous read across split lines, reordered tool results, withheld image data and scan deadlines.
  - [x] Open verified conversations after a slow scan and retry older pages for up to three reads per request.
  - [x] Bound unverified first-page retries to 20 reads and keep following live lines as they grow past 8 MiB.
  - [ ] Lot gate: as Lot 1.

- [ ] **Lot 5 — Stop and withdrawal**
  - [x] A withdrawal cancels pending sends before it is published and reports the unconfirmed ones.
  - [x] Stop, drain, kill and expiry retire authority and shares; one drain result for all causes.
  - [x] One share store for the local and the public entry points.
  - [x] Parked readers are closed on withdrawal, shutdown and unmeasurable pause.
  - [ ] Lot gate: as Lot 1.

- [ ] **Lot 6 — Disk and link admission**
  - [x] Fence overdue links on the boot clock before draining stop and revocation orders.
  - [x] Admit the workstation without disk writes during synchronisation.
  - [x] Sync revocations to disk; keep a silent network from quarantining the workstation.
  - [x] Ask the site before authenticating; keep the former wait on sites without the question.
  - [ ] Lot gate: as Lot 1.

- [ ] **Lot 7 — Terminal opened at the present**
  - [x] First opening sends the screen of now with the last lines above, then live output.
  - [x] Fall back to the kept output when the host has no screen to give.
  - [x] Terminal traffic no longer holds up the conversation.
  - [x] A withdrawal still stops everything, proved in two processes.
  - [ ] Lot gate: as Lot 1, plus a real browser on the joined opening.

- [ ] **Lot 8 — Sentences before the card**
  - [x] `feat/cluster-mesh-conversation` at `62867c2c13` joined into this branch.
  - [x] The retained sentence is published before the permission notice; each preview is reconciled once.
  - [x] Real-Claude check of this lot: 5 of 5.
  - [ ] Lot gate: as Lot 1.

- [ ] **Lot 9 — After the trials of the session pane (0.52.0)**
  - [x] Tests: failed dials across a site installation keep ordinary retries; a lost reply still waits.
  - [x] Tests: the duplicate link wait survives a worker stop before the site replies.
  - [x] After a clean site close, a dial failing before the greeting follows ordinary delays; a lost reply waits 47 s.
  - [x] After Escape follow Claude’s session status, preserve armed loops and ignore stale task counts.
  - [x] Reset the old summary on session change and document context timing after `/resume`.
  - [x] Guard pane files by modification time when a process number is reused.
  - [x] Mark terminal returns filled only with the host screen and the last 1,000 available history lines.
  - [x] Preserve split resets across snapshots, distinguish cleared summaries and keep live pane files across clock changes.
  - [x] Suppress carried names after `/clear` and verify distinct names on `/resume`.
  - [x] Flush pending terminal bytes before snapshots and handle registry decoder failures.
  - [x] A stale session list withholds finished session summaries as well as live ones.
  - [ ] Lot gate: as Lot 1.

- [ ] **Lot 10 — Session pane**
  - [x] Publish verified activity, progress and account details only for eligible shares.
  - [x] Check title changes and finished rows in `pane.spec.ts` and `pane-title.spec.ts`.
  - [ ] Verify the pane on a phone after reconnecting.

- [ ] **Lot 11 — Conversation masking**
  - [x] Screen previews, history, notices and labels under fresh local consent.
  - [x] Verify individual consent changes and rejected frames in `consent.spec.ts` and `masking-wire.spec.ts`.
  - [x] Mask credentials continued on the next line and name that limit in the agreement (`masking-lines.spec.ts`).
  - [ ] Review the masking notice and raw terminal warning on the workstation.

- [ ] **Lot 12 — Pairing renewal**
  - [x] Renew the pairing across sleep and outages while respecting expiry and local stops.
  - [x] Check lease changes and verification in `link-renewal.spec.ts` and `renewal-stops.spec.ts`.
  - [x] Keep the paired h2a family across version formats, so an update asks for nothing (`renewal-protocol.spec.ts`).
  - [ ] Verify renewal and recovery with the deployed site.

- [ ] **Lot 13 — Reconnection hold-off**
  - [x] Bound the wait after reboot and preserve it across unanswered admission attempts.
  - [x] Check the last millisecond before authentication in `link-holdoff.spec.ts` and `link-query-restart.spec.ts`.
  - [ ] Verify a restart after a workstation reboot.

- [ ] **Lot 14 — Refused start**
  - [x] Preserve the serving worker, grants and pending sends when another start fails.
  - [x] Check competing starts and stop confirmation in `refused-up.spec.ts` and `local-h2a-remote-up-return.spec.ts`.
  - [x] Show the reason of an unexpected stop on the status line.
  - [ ] Verify the refusal and stop messages from a second terminal.

- [ ] **Lot 15 — Control kept after a short link loss**
  - [x] Keep control suspended for 30 s after a link loss instead of releasing it after 200 ms (found by h2a on a9bfc02975).
  - [x] Accept no input before a complete fresh list.
  - [x] Release control on a withdrawn share, a stop, a kill, an ended session, an expired agreement or a lost clock qualification.
  - [x] Confirm a stop by `kill` only when the exit of that exact worker is proved.
  - [x] Word the status `enrolment-hard-expired`.
  - [x] Mistral review: `APPROVE`, no defect.
  - [x] In container, whole `tests/workstation`: 2,053 passed, 12 skipped and 1 failed; that one corrected in the test and replayed 22 of 22. Types and lint without error.
  - [x] Replay the h2a tests on the new archive. Done on 25/12: lh09 31 of 31, lh09-host 9 of 9, r50 4 of 4, the two tests seen red once green 10 times of 10.

- [ ] **Lot N-2 — UAT**
  - [ ] Phone, real Claude session: terminal at the present, with timings.
  - [ ] Conversation, live text, what Claude waits for, older messages after the agreement.
  - [ ] Stop sharing and stop the link while text is arriving: nothing leaves afterwards.
  - [ ] Non-regression: terminal control and input, return after sleep and network change.

- [x] **Lot N-1 — Docs consolidation**
  - [x] N-A: this branch adds no `spec/BRANCH_SPEC_EVOL.md`.

- [ ] **Lot N — Final validation**
  - [ ] Typecheck & Lint
  - [x] Retest UI, API and e2e: N-A, no change under `ui`, `api/src` or `e2e`.
  - [ ] Full cluster-mesh suite in the CI.
  - [x] Bump `packages/cluster-mesh` to `0.52.0` (`BRCV-EX5`).
  - [x] CI of #1358: the phone answer reaches the trunk through its entry point; both consumer lists follow.
  - [x] CI of #1358: the packed vectors expect the longer permission records (grant, `answers`, `words`).
  - [ ] Final gate step 1: create/update PR using `BRANCH.md` text as PR body (source of truth).
  - [ ] Final gate step 2: run/verify branch CI on that PR and resolve remaining blockers.
  - [ ] Final gate step 3: once UAT + CI are both `OK`, commit removal of `BRANCH.md`, push, and merge.

# Feature: Relay the pane status of each session to the page (`feat/remote-pane-relay`)

## Objective
- [x] Follow pane contract v2 and the single `waiting_human` decision of 24 December. The page reads `row.summary` on `cat.snapshot.part`.

## Scope / Guardrails
- [x] Mono-branch. Keep the workstation and screen unchanged. No deployment. Production needs owner approval.
- [x] Use one test worker, local pinned images, no pulls, nice 19 and `ENV=test-remote-pane`. Stop below 42 GB free.

## Branch Scope Boundaries
- **Allowed Paths**: `BRANCH.md`, `packages/remote/src/broker/**`, `packages/remote/src/server/trunk-v1.ts`, `packages/remote/tests/pane-*.test.ts`, `packages/remote/tests/trunk-v1.test.ts`, `packages/remote/equivalence.json`
- **Forbidden Paths**: `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `.github/**`, `packages/cluster-mesh/**`, `packages/remote/src/ui/**`
- **Conditional Paths**: `packages/remote/tests/joint-manifests.test.ts` only if a render changes.

## Feedback Loop
- [x] #1357 is in main. #1348 is still a draft at d7a2fd9e66. Use only the summary part of its design with main's current observation and workspace checks. Coordinate the shared files before merging.
- [x] Reproduced a stale share still displaying a summary after its channel closed. Remember the refused revision across lists and redials. An old channel cannot hide a newer share. All 176 focused tests passed.
- [x] Reproduced a lost first summary on share replacement. A reading can precede its row but only that exact, checked share can use it. Covered a mixed list with a refused workspace. All 62 focused tests passed.
- [x] Reproduced stale live readings on a retained row before its final notice. Drop those readings at once, keeping only the fields allowed for a finished session. Covered in `pane-relay.test.ts`.
- [x] PR #1363 round 2, B1. Omit `stalled` and `stuck` so the page and catalogue use the legacy state. Neither gets priority in the 512-row test. Drop expired quota windows at receipt and omit seats or job counts over 10,000. The trunk and broker preserve `term.gap.filled`. All 59 pane, trunk and relocation tests passed.

## Plan / Todo
- [x] **Lot 1** Validate the legacy summary and each optional pane value. Exercise the wire schema in `pane-summary.test.ts`.
- [x] **Lot 2** Pass bounded summaries from an admitted workstation on channel zero. The schema, trunk and relocation suites passed 38/38.
- [x] **Lot 3** Bind summaries to one watch, share and verified workspace. Test replacement, withdrawal, grace and finished rows in `pane-relay.test.ts`.
  - [x] Keep pending readings separate from the last checked values during workspace verification.
- [x] **Lot 4** Exercise withdrawal during a credit delay and 512 rows under pressure in `pane-relay.test.ts`. All 55 focused tests passed.
  - [x] Recheck the share before delivery. Keep at most 32 parts, count exact bytes and prioritize sessions waiting for a person.
- [x] **Lot 5** Both `typecheck-remote` and `lint-remote` passed. `test-remote` counted 1,651 tests, 1,518 passed, 0 failed and 133 skipped (128 PostgreSQL, 5 renders). The relocation inventory passed.
  - [x] Check field bounds and the cluster-mesh encoder. With rendered manifests, the pane, trunk and manifest suites passed 169/169, including all six pins for Remote alone.
  - [x] All eleven optional fields have consumers in `ui/catalogue/status.ts` and `rows.ts`. The workstation checks use fixtures, including the old three-field summary.
- [x] **Round 2** Updated the `catalogue.ts` digest in `equivalence.json`. Typecheck and lint passed. The single-worker Remote run counted 1,655 tests with 1,522 passed, 0 failed and 133 skipped (87 database, 41 copy, 5 renders).

---

# Fix: Fingerprint Remote page assets (`fix/remote-page-revalidate`)

## Branch Scope Boundaries
- **Allowed Paths**: `BRANCH.md`, `packages/remote/build.mjs`, `packages/remote/tests/**`, `packages/remote/equivalence.json`
- **Forbidden Paths**: `packages/remote/src/**`, `Makefile`, `docker-compose*.yml`, `.github/**`, `.cursor/rules/**`
- **Conditional Paths**: none

## Plan / Todo
- [x] Version scripts and styles in all three built pages by the first 16 hex digits of each emitted file's SHA-256. Keep the server and headers unchanged.
- [x] Verify 14 references against served bytes, a changed bundle and a stale output. Typecheck, lint, 103 focused tests and 87 Chromium scenarios passed with zero CSP violations. A separate mobile cache check passed across `d5e4dedd48`, upgrade, rollback and upgrade.

# Feature: Restarts never ask the owner anything (`fix/remote-resume-without-gesture`)

## Objective
- [x] Start from M1a at `a428add2d5`. Preserve owner stops, quarantine and revoked keys. Resume observation after a locked heartbeat and verified list.

## Scope / Guardrails
- [x] Mono-branch. No public ports, pinned local images, one worker under `nice -n 19`, `ENV=test-remote-nogesture`, stop below 42 GiB free. No deployment or merge.

## Branch Scope Boundaries
- **Allowed Paths**: `BRANCH.md`, `apps/joint/image.mk`, `packages/remote/scripts/candidate-gate.sh`, `packages/remote/src/main.ts`, `packages/remote/src/health/**`, `packages/remote/deploy/sql/step-up-schema.sql`, `packages/remote/src/server/**`, `packages/remote/src/ports/remote.ts`, `packages/remote/src/broker/**`, `packages/remote/src/audit/**`, `packages/remote/tests/**`, `packages/remote/README.md`, `packages/remote/Makefile`, `packages/remote/equivalence.json`
- **Forbidden Paths**: `Makefile`, `docker-compose*.yml`, `.github/**`, `.cursor/rules/**`, `packages/cluster-mesh/**`, `packages/remote/src/ui/**`
- **Conditional Paths**: none

## Plan / Todo
- [x] Round 8, BRNG-EX3. Forward the joint image's explicit stop contract through `scripts/candidate-gate.sh` to the test driver. The candidate still requires site enforcement. Retire the legacy checks and forwarding together when the joint image moves off the exact `8562bd3f` digest.
- [x] Round 7. Return `workstationAcked: false` only when the site generates the order ID. Check the exact stop text with both checkbox settings on the archived page, the audit entry only when checked, zero bans and a passkey return on the same key. Verify the complete numbered response stays unchanged.
- [x] C1. Stop the site without revoking keys and audit the ignored request once per order. The archived page went from one revoked fingerprint to zero. Both HTTP calls returned 200 and the same workstation linked. PostgreSQL passed 131/131, copy 41/41, browser 14/14, mesh integrations 76/76 and both local interop stop cases.
- [x] Reproduce the legacy checkbox ban in Chromium with the d5e4dedd48 page and PostgreSQL. Verify a passkey can reopen the site and the same workstation can link.
- [x] Include the five-second retry delay and retryable flag in the 503 refresh body. Verify signed renewal after a site stop and 403 for removal and quarantine.
- [x] Verify full service on the challenged socket after reactivation and unquarantine. Refresh stale page state on the next sweep and keep channels fenced until reconfirmation or close.
- [x] Separate a site stop with no bans from removal with quarantine on the first heartbeat after lease loss. All four focused PostgreSQL cases passed, including the terminal exit reason and the retry flag.
- [x] Serve the shell and read-only session check with an existing owner cookie before a claim. Verify the stop reaches the pending server from a new Chromium phone tab, while sign-in and control stay unavailable.
- [x] A passkey release gives only the cut keys a bounded return. Both clients kept the same terminal and an absent local kill flag across the shortened link deadline. Verify idle keys, expiry and removal independently.
- [x] Pin SHA-512 for both 0.48.x release archives in the PostgreSQL gate and reuse the production client harness. A shortened link expiry reproduced a failed return on 0.48.5.
- [x] Return 503 with a five-second delay during a site stop, retain 403 for removal or quarantine and separate the pairing lifetime from the renewable socket cutoff. Signed PostgreSQL enrollment passed.
- [x] Exercise a real server replacement with an open page, lost and restored lease confirmation, owner passkeys and localized stop and removal. Both Chromium files passed 19/19.
- [x] Prefer a valid Idempotency-Key, then a valid body orderId. Replay the released order with empty and malformed headers on PostgreSQL.
- [x] BRNG-EX2. Run the joint smoke suite from the same verified Remote pin as the browser. This affects test selection only. Revert the image.mk prerequisite and source selection to roll back.
- [x] Separate the page's durable killed state from the worker's retryable refusal on a returning heartbeat. All three PostgreSQL cases passed for an external stop, quarantine and revocation.
- [x] Keep the same boot on a late claim response, including a missing row returning between queries. Verify the real winner still fences its predecessor. Pin the two changed source digests and document the stop contract.
- [x] Bind both listeners before database work. Refuse HTTP and browser admission except authenticated emergency stops until a successful claim. Nine real PostgreSQL cases passed, including a blocked boot and 30 seconds of refused logins.
- [x] Report the active stop order on pending and committed connections. Rework the three crash windows around PostgreSQL itself and verify replay, release and handover on nine database cases.
- [x] Cut paired links silently and refuse with a five-second retry before ready. Send kill only on removal and read its matching reply even behind in-flight data. Covered by 94 startup, composition and wire tests.
- [x] Reproduce V2's unwanted kill and signed metadata authority. Exercise the removal reply and next admission on real PostgreSQL.
- [x] V3 supersedes the V2 signed workstation report. Ignore workstation stop metadata and require an authenticated owner order for removal.
- [x] Use the shared control store interface for optional PostgreSQL link tracking. Confirm that no screen changed.
- [x] Bind authenticated link keys to the current broker before admission and retain stop targets across takeover until release. Pin the updated renders and check two running predecessors.
- [x] Pin the observed predecessor before claiming, retry interrupted enrolment startup, and correlate stop audit outcomes with the original order across retries.
- [x] Reproduce lost claims, revocation across brokers and missing audit outcomes. Preserve the old rollback SQL and allow eight minutes for the real lease and silence tests.
- [x] Document the order and restart protocol, verify that only first install seeds the singleton, and update the relocation inventory.
- [x] Accept stops on either broker. Confirm only after the predecessor barrier. Keep the order ID across brokers and enforce Remote bans on enrolment renewal.
- [x] Match the SQL receipts in the fake pools, exercise pending retries per order and pin the six changed SQL renders.
- [x] Check PostgreSQL time against each native lease window. Require a locked renewal after discontinuity. Narrow old page requests at the broker.
- [x] Exercise a wrong but stable UTC offset, two sequential rollouts and real audit recovery. Remove restart-only permit expectations from PostgreSQL tests.
- [x] Require a committed audit write at start and on recovery. Keep the stop listener up during a database or audit failure.
- [x] Write the order number to the database. V3 sends it to the workstation only for removal. Report 503 stop-pending until saved, and refuse a lifted order without cutting a new link.
- [x] Serialize database writes and reconcile each order by its own receipt after a timeout or retry.
- [x] Keep each pending order distinct. A stale heartbeat cannot erase a pending cut or reapply a released stop.
- [x] Record owner releases with their audit operation ID and resolve ambiguous replies by ID. Keep legacy workstation errors terminal.
- [x] Reserve the stopped banner and terminal exits for committed restrictions. Reconfirm held observations without a restart ceremony.
- [x] Ignore the technical flag on reads and clear legacy values on claim unless a human restriction remains. Keep the column for rollback.
- [x] Seed once and retry a missing or interrupted claim with a stable boot identity. Clear only obsolete restart state.
- [x] Add child-server SIGKILL witnesses around real PostgreSQL commits and the acknowledgement to the page.
- [x] Merge the M1a rollback at bb07ad9ea0. Preserve the page unchanged. Confirm the four latch causes and audit regressions.
- [x] Require durable order receipts, a writing journal and a fresh clock proof. Exercise missing state and workstation stops in migration-job-pg.test.ts.
- [x] Remove the crash, clock and post-permit latches. Verify claim, takeover, hold and automatic resume on PostgreSQL.
- [x] Keep immediate stops pending through commit. Test both crash windows, rollouts and 60 s silence.
- [x] Run typecheck, lint, unit and dedicated database tests in series. Exercise two replacements between pinned runtime images.
- [x] Prepare the draft on M1a and document the workstation dependency and rollback. Production needs owner approval.

## Feedback Loop
- [x] V3 on 24 December. The page in #1361 belongs to ds. It must retain and retry an unconfirmed order before any open and read workstationAcked only on removal. The wire contract and final ConnState are in #1364.
- [x] V2 supersedes BRNG-EX1. Keep M1a's reverted page byte-for-byte and leave the dormant legacy copy with ds.

# Feature: Resume opens, gaps and stop state after a database silence (`fix/remote-m1a-resume-ui`)

## Objective
- [x] M1a follows #1356 at `14deb12b37`. Keep a first open pending through a lost database connection, report only missing output and confirm a saved stop immediately.

## Scope / Guardrails
- [x] One branch, pinned local images, no public ports, one test process under `nice -n 19`, `ENV=test-remote-m1a`. Stop below 42 GiB free. Draft only, production needs owner approval.

## Branch Scope Boundaries
- **Allowed Paths**: `BRANCH.md`, `packages/remote/src/broker/**`, `packages/remote/src/server/**`, `packages/remote/src/main.ts`, `packages/remote/tests/**`, `packages/remote/README.md`, `packages/remote/Makefile`, `packages/remote/equivalence.json`
- **Forbidden Paths**: `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `.github/**`, `packages/cluster-mesh/**`
- **Conditional Paths**: `packages/remote/src/ui/terminal/view.ts` for loss notification only, with ds review

## Plan / Todo
- [x] A quarantine at release produced no exit in `observe-gate.test.ts`. Recheck definitive restrictions even when replay is blocked. Round 6 already moved the hold clear past the link check. Restoring the old order in disposable test storage made `control-withdrawal.test.ts` catch an early open.
- [x] Eleven recovery and workstation tests failed before correction. The five recovery closures already worked and all failed when their priority or exit notifications were removed in test storage. The pending restriction produced no exit under a PostgreSQL lock. The broker now preserves the recovery hint and closes for definitive reasons. Installing the initial clock latch still starts a hold. Passed 158 focused tests and five PostgreSQL cases including both sleep scenarios.
- [x] Both first opens during blocked PostgreSQL heartbeats lacked the retry hint. Keep one checked identity and wait for reconfirmation and the replacement list. Recheck every new link even if the previous one failed during open. The withdrawn share closed without output. The two new cases and two other PostgreSQL cases passed, as did all 186 focused broker and authorization tests.
- [x] Two PostgreSQL replays delivered every byte while sending a false loss signal. A marker at the cursor also reset the partial UTF-8 prefix. Check the gap range before moving the cursor and preserve the optional boolean `filled`. Four regressions in `observe-gate.test.ts`, `terminal-opening.test.ts` and `trunk-wire-interop.test.ts` failed first. All 166 focused cases and nine PostgreSQL cases passed.
- [x] PostgreSQL had saved stop generation 2 while the page still reported generation 1 and pending. Notify the runtime after clearing committed bindings. The two sockets in `migration-job-pg.test.ts` received the durable state before another heartbeat. Seven PostgreSQL checks passed.
- [x] Exercise both release races through the production heartbeat in `migration-job-pg.test.ts`. In a disposable test copy the earlier ordering forwarded an open before the list and the old release check left the expired session held. Both PostgreSQL cases passed on this branch.
- [x] Verified `5bbd665afc` serially with `ENV=test-remote-m1a`. Typecheck and lint passed. `test-remote` passed 1,519 with 141 skips. Of those, 136 require the database targets and five require separate rendered manifests. `test-remote-db` passed 41/41 copy tests and 101/101 PostgreSQL tests with no skips. Both migration runs verified the grants and reconciliation barrier. Harness C1 and C2 passed for the complete branch.
- [ ] Independent review remains open. This session could not select the required reviewer. The owner must approve production.

## Feedback Loop
- [x] BRM1A-EX3 for ds. The mounted page unconditionally announces loss on both the reset marker and the following open. Keep screen recovery intact and suppress just those warnings for a filled screen in `src/ui/terminal/view.ts`. Revert with the filled case in `terminal-opening.test.ts`.
- [x] BRM1A-EX1 updates the package Makefile's exact pass count with new PostgreSQL cases. Revert with those tests.
- [x] BRM1A-EX2 updates only the relocation digests for changed Remote files. Revert with the matching files.
- [x] UI wording and ordering from round 6 NB-4 remain with ds.

# Feature: Remote survives a short database outage (`fix/remote-db-outage-resilience`)

## Objective
- [x] Keep grants fenced during an outage and allow fresh control only after the same broker proves ownership again.

## Scope / Guardrails
- [x] Merged `origin/main` at `d5e4dedd48` after #1355 and retargeted draft #1356 to main. One branch, one test process, pinned local images, no public ports, `ENV=test-remote-dboutage`. Production needs owner approval.

## Branch Scope Boundaries
- **Allowed Paths**: `BRANCH.md`, `packages/remote/src/main.ts`, `packages/remote/src/server/**`, `packages/remote/src/audit/**`, `packages/remote/src/broker/**`, `packages/remote/src/health/probes.ts`, `packages/remote/src/ui/catalogue/conn-state.ts`, `packages/remote/tests/**`, `packages/remote/README.md`, `packages/remote/Makefile`, `packages/remote/deploy/sql/step-up-schema.sql`, `packages/remote/equivalence.json`
- **Forbidden Paths**: `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `.github/**`, `packages/cluster-mesh/**`
- **Conditional Paths**: `packages/remote/src/ui/terminal/view.ts` under BRDB-EX3, `packages/remote/src/ui/i18n/messages.ts` under BRDB-EX4

## Round 6 · PR #1356
- [x] Owner round 6 supersedes B6 for recovery and changes the page notification for B3. Five PostgreSQL cases failed at `78fecb7090`. A sleep or clock jump installs the recovery latch. A successor fences the old broker. Both reached `src/broker/broker.ts:1706-1720` and the generic end at `src/ui/terminal/view.ts:1401`.
- [x] Keep recovery on the same browser channel until owner approval, a locked heartbeat and the checked list. During supersession send the retry hint and synchronously retire the old channel before socket close. No new workstation codes. Updated the protocol pin under BRDB-EX2. All ten focused PostgreSQL cases passed, including the early redial with an obsolete state generation and the next signed redial from sequence 1.
- [x] Fourteen assertions exposed missing exit reasons. Report the local kill and hard deadlines before closing the socket. Preserve `opt-out` for explicit withdrawal, use `not-opted-in` for a lost share and `stale-incarnation` for a changed terminal. This updates the historical R row below. Eight held-channel cases check the complete exit and zero late output. Observation, withdrawal, broker and relocation tests passed 136/136. BRDB-EX2 covers the protocol and observation test pins.
- [x] BRDB-EX3 for ds. With the retry hint alone, the mounted page sent `resume`, credit and `term.close` before the successor unlocked. `src/ui/terminal/view.ts` now waits for the matching row on a new socket and keeps the waiting text across repeated recovery hints. Existing content clearing and write fences remain. Revert with the reconnect test and BRDB-EX2 pin. Two real sites shared PostgreSQL and test keys. The same cookie and page resumed at sequence 2 after owner recovery. BRDB-EX1 increases the database count to 92. Eight focused PostgreSQL and 48 UI and relocation tests passed.
- [x] BRDB-EX3/4 for ds. Eight of nine named exits displayed a generic end. Map all nine in `src/ui/terminal/view.ts`, with three missing translations in `src/ui/i18n/messages.ts`. The package README records the two retry codes and all exit reasons. Updated the view pin under BRDB-EX2. Typecheck and all 95 focused UI and relocation cases passed, including both languages after disconnect and a late output attempt.
- [x] B3. The production generation check already includes the superseded flag. With the two inputs deliberately inconsistent in a broker test, teardown was synchronous but a new open reached the old link. Give supersession precedence at the broker itself. Also exercised recovery first seen during live output, including credits and the cursor after the permit. Observation, authorization and relocation tests passed 59/59. BRDB-EX2 covers the test pin.
- [x] At `01ff4bcce0`, two workstation errors spelling `recovery-required` caused two extra opens without a site latch. Only a locally confirmed latch can trigger that retry. The broker tests cover both retry flags, the real latch, and zero late output on all nine definitive reasons. Broker, observation and relocation passed 63/63 under BRDB-EX2. Added a simulated 20 s host sleep with no DB stall alongside the existing 7 s sleep during a blocked renewal. Both cases and the mounted successor test passed on PostgreSQL. BRDB-EX1 increases the database count to 93.

## Round 6 verification
- [x] Ran `typecheck-remote lint-remote test-remote test-remote-db` at `91d76f15a9` with `nice -n 19`, one worker, pinned local images, pulls disabled and `ENV=test-remote-dboutage-r6`. Typecheck and lint passed. Remote ran 1,608 tests with 1,475 passed, 0 failed and 133 skipped (41 copy, 87 database and 5 rendered manifests).
- [x] The dedicated suites passed 41/41 copy tests and 93/93 PostgreSQL tests with no failures or skips. The migration and replay passed. Disk samples stayed at or above 49.86 GiB free. No test container or copy network remained. Harness C1 and C2 passed.
- [x] Under `packages/remote`, see `README.md:204-230` and `src/broker/protocol.ts:384-391` for the two retry codes and nine exit reasons. The workstation protocol is unchanged. The only UI changes for ds are `src/ui/terminal/view.ts:102-112,1403-1429,1454-1463,1505-1512` and `src/ui/i18n/messages.ts:303-305`.
- [x] `src/main.ts:607-612,696-728` and `src/broker/broker.ts:1702-1705,1725-1737,1755-1766,1788-1816` hold the delivered cursor through clock uncertainty and recovery. PostgreSQL cases 54–57 refused output, keys, approval and stop, then resumed at sequence 2 after owner recovery. Case 70 repeated the 30 s idle outage and real withdrawal.
- [x] `src/main.ts:652-660` and `src/broker/broker.ts:574,1720-1724` fence the predecessor, notify the page and retire channels synchronously. PostgreSQL cases 48 and 51 checked delayed output and the mounted terminal across two sites with real WebSockets. The page sent a single resume after verification on the successor.
- [x] `tests/observe-gate.test.ts:357-410` checks the exact definitive exits and no late output. See `src/broker/broker.ts:483-489,844,862,906,1708-1711,1727,1994,3781-3786,3851,3887,4232-4244`. `tests/workstation-cut.test.ts:139-166` checks the nine messages in both languages after disconnect.
- [ ] Independent review remains with the conductor. The h2a MCP was disconnected.

## Round 5
- [x] B4/B5. At `f7f4e10c92` a second resume could change the cursor from 1 to 99 during redial. A list disabling the share could also leave a held channel alive during verification. Preserve the delivery position and credit, refuse writes and honor a real disablement immediately. Both regressions and all 143 focused tests passed. Updated the outage notes in the package README. No round 5 UI edits.
- [x] B1/B2/B6 negative checks. Drop each of generation, authority and barrier independently after reopening. Stop at session or timebox expiry and on an unpersisted restriction. A query-only heartbeat cannot authorize a replay. All 70 focused tests passed. With PostgreSQL, an independent writer saw `55P03` while both readiness probes were green and the terminal was still waiting. Both this case and the 30 s outage with explicit page hints passed. BRDB-EX1 adds one database case and BRDB-EX2 refreshes the affected test pins.
- [x] B1/B2/B4/B5 and security NB-2. Fourteen failing checks exposed early retries or missing hints. Use the next locked heartbeat even for a hold inside a valid lease. Only a confirmed row under the lock can start replay. A replacement link still needs its first checked list. Check authority again for each open, gap and output. Never credit ignored frames. Temporary open failures carry `retryable: true, resuming: true`. The focused broker and runtime run passed 189/189 and PostgreSQL passed 18/18. BRDB-EX2 covers the affected pins.
- [x] B3/B6. Before the fix seven PostgreSQL assertions failed. Supersession closed the transport without ending the channel synchronously. Durable refusals lost their reason. Close subscriptions before leaving invalidation and report the actual restriction on the browser's `term.exit`. The workstation vocabulary stays unchanged. All 11 focused cases passed, including a real successor and delayed decoded output. BRDB-EX1 adds three cases, BRDB-EX2 updates the protocol pin.
- [x] Split-brain N2. At the 1,500 ms boundary with UTC stepped back, the expired reply skipped the retry. Use one monotonic deadline for pool checkout, renewal and the locked resume read. All 21 focused generation and relocation tests passed. Refresh the three affected BRDB-EX2 pins.
- [x] At the round 4 head, `src/broker/broker.ts:4081-4092,3789-3796,4034-4045,4140-4145,876-891` converted a timeout into a confirmed withdrawal. Expiry now suspends observation, releases control and preserves the existing page's cursor without reporting a revocation. Other pages lose the row. A checked list can restore observation or really withdraw the share. The 30 s witness passed, as did all 102 focused workspace, withdrawal and observation cases.
- [x] At `0e4841878c`, lock all application tables for 30 real seconds and confirm a blocked workspace query in PostgreSQL. Two idle tabs share the cut. The tab still shared got a reasonless `term.exit` on channel 2 before redial. The other share was withdrawn offline. The test delays the new link's first list past a renewal. BRDB-EX1 adds one case to the exact database total.

## Round 5 verification
- [x] Ran the four gates at `de66b640be` with `nice -n 19`, one worker, local pinned images, pulls disabled and `ENV=test-remote-dboutage-r5`. Typecheck and lint passed. `test-remote` ran 1,587 tests with 1,456 passed, 0 failed and 131 skipped (41 copy, 85 database, 5 rendered manifests).
- [x] `test-remote-db` passed 41/41 copy and 91/91 PostgreSQL tests with no failures or skips. The migration Job passed twice. Database tests 40–51 cover recovery and real restrictions, 68 covers the 30 s idle outage. No test containers or network remain. Free disk was 53 GiB after cleanup. Harness C1 and C2 passed.
- [x] A. Paths below are relative to `packages/remote`. At `src/broker/broker.ts:3835-3856,4143-4156`, a missed check pauses an existing session at expiry. A negative answer or missing row still withdraws it at 4136,4207. `tests/migration-job-pg.test.ts:978` compares two idle tabs during the same real 30 s PostgreSQL outage. The retained tab received sequences 1 and 2 once each. The withdrawn tab received no output.
- [x] B1. `src/broker/broker.ts:1162-1179,2046-2063,3213-3222` and `src/broker/predicates.ts:95-110` preserve the live authority checks. `tests/observe-gate.test.ts:300` drops generation, authority or barrier just before delivery.
- [x] B2. `src/server/broker-generation.ts:258-272,424-442`, `src/main.ts:695-728` and `src/broker/broker.ts:1740-1750` require a locked heartbeat for held channels. The watchdog, state refresh, audit probe and readiness routes cannot release them. See `tests/migration-job-pg.test.ts:593` and `tests/broker-generation-r4.test.ts:173`.
- [x] B3. `src/main.ts:652-660` sets `superseded` before invalidating the old boot. `src/broker/broker.ts:832,1706-1720` ends held channels synchronously. The broker stores no withheld output. `tests/migration-job-pg.test.ts:549-590` checks the flag, socket, reason and zero bytes after a successor takes over, including an already decoded record.
- [x] B4/B5. `src/broker/broker.ts:1326-1334,1773-1801,1891-1897,2062-2095,4207-4223` preserves the page cursor and unused credit, discards late frames and waits for the new link's first verified list. `tests/control-withdrawal.test.ts:811,856,882` covers keys, output, a duplicate resume, a delayed list and a disabled share. `tests/observe-gate.test.ts:213` covers a partial UTF-8 character.
- [x] B6. `src/broker/broker.ts:483-495,889-905,1714-1720,3830-3833,3866-3869` retains definitive closure. `tests/observe-gate.test.ts:275` covers session, timebox and pending restrictions. `tests/migration-job-pg.test.ts:417,507,550` covers withdrawal, owner stop, quarantine, recovery and revocation. Kills and revoked keys produce the actual reason and zero bytes.
- [x] C. `src/server/broker-generation.ts:232-269` shares one monotonic clock budget across the entire heartbeat. `src/broker/broker.ts:1700-1704,1723-1729,1754-1756,1781-1782,1987-1993` makes temporary failures retryable at both open stages. See `tests/broker-generation-r4.test.ts:147` and `tests/observe-gate.test.ts:176`.

## Round 4
- [x] Reproduce the false end at `5e41286be4`. All five focused PostgreSQL cases in `tests/migration-job-pg.test.ts` received `term.exit` on channel 2. The 5,900 ms test had required this false exit. The four new cases verify that both 1,500 ms attempts reach distinct PostgreSQL backends before the workstation writes at 5,000 ms. Only the clock is synthetic.
- [x] At the same baseline `src/broker/broker.ts:1657-1662,1857-1862,1932-1944` deletes the subscription on any failed observation. Lines 1763–1769 can advance through a gap without checking observation. Lines 1110–1144 do not check the durable audit gate. All five regression cases in `tests/observe-gate.test.ts` failed, including a second record in flight, a gap and an unsuccessful audit probe.
- [x] Keep the browser subscription, credit and last delivered cursor during a refusal. Leave the workstation binding in place to receive real exits and withdrawals. Discard in-flight output and gaps without credit. Recheck the full predicate before reopening from the cursor, including on a surviving link. The five PostgreSQL cases and 185 focused broker, runtime, workspace, withdrawal and relocation tests passed.
- [x] Check a split UTF-8 character in `tests/observe-gate.test.ts` and `tests/broker.test.ts`. Before the fix, a partial first chunk had a null sequence and reconnect sent segment zero to the page twice. Keep the predecessor sequence and consume replayed prefix bytes only on the workstation hop. All 67 focused tests passed.
- [x] BRDB-EX3, owner round 4, for ds review. At `ded520c`, `src/ui/terminal/view.ts:370-385,1403-1411` answers a retryable terminal error by sending `term.close`. Five mounted-page tests failed in `tests/workstation-cut.test.ts`. Recognize only `err { retryable: true, resuming: true }` and use the existing waiting text. All 96 focused cases passed. Revert this handler and the optional browser hint together to roll back.
- [x] At `1334e02`, restricted input and stop, a failed resize audit and a missed workspace recheck could still prompt a page close. All three regressions failed before the fix. Resume observation only. Never replay a mutation. A real workspace refusal or its existing deadline still removes the share. All nine focused PostgreSQL cases passed, including the four external restrictions applied on the first returning row with output outstanding.
- [x] At `a46791c`, the workstation could free the page's first open on a retryable refusal. The periodic sweep could also restore output with a stale waiting hint. Three tests failed before correction, then all 87 focused tests passed. BRDB-EX3 retains the existing manual capacity retry alongside automatic retry.
- [x] Repeat the four gates on `3be77d609d` under `nice -n 19` with a single test worker, pinned local images, pulls disabled and `ENV=test-remote-dboutage-r4`. Both `typecheck-remote` and `lint-remote` passed. `test-remote` ran 1,571 tests with 1,445 passed, 0 failed and 126 skipped (41 copy, 80 database, 5 rendered manifests).
- [x] `test-remote-db` passed 41/41 copy tests and 86/86 PostgreSQL tests, no failures or skips. The migration Job and replay both passed. PostgreSQL tests 39–47 cover the lease boundary, two blocked heartbeat attempts, both return paths and genuine closures. Tests 64–66 cover real 3, 5 and 10 second silences. No test containers or copy network remain. Final free disk was 55 GiB. Harness C1 and C2 passed.

## Round 4 channel audit
- [x] Paths below are relative to `packages/remote/src`. `broker/predicates.ts:90-110,191` and `broker/broker.ts:475-491,3160-3175` distinguish temporary authority, clock, barrier and audit failures from a real loss of identity, opt-in, session or authorization. A concurrent withdrawal wins.
- [x] `broker/broker.ts:1678-1726,1736-1759,1938-1944` checks observation before forwarding and publishing an open. Wait on temporary refusal or a pending workspace check. On a definitive refusal, send an error or end the waiting subscription at 1712,1717. Malformed identity at 1916-1918 and changed identity or revision at 1926-1930 remain terminal.
- [x] `broker/broker.ts:1848-1857,1997-2057` checks gaps and output before delivery or credit. Only a definitive refusal sends `term.exit` and removes at 2001-2002. Keep exits and withdrawals readable while ignoring further stream frames. Retry via sweep, audit probe, redial or confirmed heartbeat at 609,623,734,966. Reopen from delivered sequence and partial bytes. Skip the prefix already shown.
- [x] `broker/broker.ts:638,824-829,972,1007,1311,3719-3728,3784,3806` retains teardown for scope change, owner kill, logout, drain, page close, hard end and session expiry. `main.ts:654-668,695-719,810-811` disconnects superseded browsers, drops only the workstation on unconfirmed generation, applies the returning row before reopening and closes on owner kill.
- [x] `broker/broker.ts:711-712,847-848,876-891,4038,4145` closes stale workstation identities, explicit share revocations, confirmed opt-outs and catalogue or workspace removals, including during a wait. Only an explicit opt-out carries that reason.
- [x] `broker/broker.ts:1790-1797,1808-1815` retires only the old workstation binding. Opt-out on an old binding still withdraws the SID. At 1820-1824 an expired controller lease or lost control releases write rights only. At 1832-1839,1866-1879,1896-1903 a real workstation close, exit or closed message ends the active channel, even during opening.
- [x] `broker/broker.ts:3909-3932` withdraws on exclusion or missing opt-in, retries a temporary workstation error on the same browser channel even before the first open, and removes on final error only. `broker/protocol.ts:386` and `ui/terminal/view.ts:353-357,370-385,1389-1425` keep a managed retry from sending `term.close`. A real exit still ends the screen.
- [x] `broker/broker.ts:1314-1324,1547,1572,1599-1643,2139,2252,2830,2894,3040,3096,3124,3225-3245,3273-3292,3320-3403` rejects unadmitted opens, unavailable chat views, control and writes without deleting an active subscription. Retryable write failures can restart observation. No input, resize, stop or permission is replayed.
- [x] `broker/broker.ts:1659,1744,1974,2675-2677,3481,3581,3597-3624,3650-3664,3732-3747,3822-3829` releases a lease or detaches a workstation mapping only. `broker/broker.ts:2647-2656,3699-3715,3756-3761` removes abandoned pages on authorized takeover, browser loss without a retained lease, or grace cleanup. Only `broker/broker.ts:3666-3673` deletes the browser and node subscription together.

## Round 3
- [x] Run the application queries from main at `956133ccc4` on the migrated singleton in `tests/control-state-schema-pg.test.ts`. Check the old permit CAS and the survival of both quarantine and stop history through a clean drain.
- [x] Block the actual PostgreSQL renewal in `tests/migration-job-pg.test.ts`. Accept input and output at 5,899 ms and refuse both at 5,900 ms with the sockets still open. Confirm the terminal stop, structured input and permission paths before the cut and reject them afterwards. The v1 feed cannot issue a permission handle, so test the broker with the authenticated view as well as the HTTP refusal.
- [x] Keep the same browser through the cut. It reads terminal output after a signed redial but cannot type until a new request, step-up and a higher epoch.
- [x] Check the first returning row after another session writes an owner stop with all latches, quarantine, recovery or a pinned key revocation. Each blocks a fresh open and workstation admission.
- [x] At `3140a50` the retry could reopen control before the sweep after a clock jump (HTTP 200). Sleep also advances UTC and BOOTTIME together. Compare with Linux monotonic elapsed time in `server/broker-generation.ts`, check continuity on every returning row in `main.ts` and latch recovery before publishing. Nine focused tests passed including all three clock orders.
- [x] At `5f4f51e` an old heartbeat committed just before a successor claimed the lease could reopen control (HTTP 200) if the reply was still inside 1.5 s. On reconfirmation, read the running owner and full state again under a PostgreSQL share lock. Keep the original timeout through this read and release the lock after applying the row. The four takeover orders passed together with the other nine heartbeat cases.
- [x] Exercise the new lock in PostgreSQL. After 900 ms for the update and another 599 ms waiting for the read, a competing writer gets `55P03`. At 1,500 ms the socket is discarded. The successor claims and the late answer cannot reopen the old broker. All 14 focused heartbeat cases passed.
- [x] Run the four gates at `9078e0d967` under `nice -n 19` with one worker, pinned local images, pulls disabled and `ENV=test-remote-dboutage`. Typecheck and lint passed. Remote ran 1,555 tests with 1,433 passed, 0 failed and 122 skipped (41 copy, 76 database, 5 rendered manifests).
- [x] The dedicated copy suite passed 41/41 and PostgreSQL passed 82/82 including all 15 new tests. Neither suite skipped a test. The migration Job applied and replayed successfully. No test container or copy network remains. Harness C1 and C2 passed.

## Round 2
- [x] Reproduce the isolated backend stall. At `46c5cbde1c`, `server/broker-generation.ts:212,226-232,350,514-522` allows five seconds for the one socket after two seconds of waiting, past the request's 5.9 s cap. The PostgreSQL test saw 503 at six seconds, and the late-result test saw no discarded client.
- [x] Check the workstation at `server/trunk-v1.ts:880-883`. Round one already makes this refusal retryable at line 492 after #1343. Cover absent authority independently of expired authority and check retryability on generation drift.
- [x] Bound checkout and heartbeat together at 1.5 s, discard the failed connection and retry once with its own clock sample. The SQL still requires the same generation, boot and running state. Schedule two seconds from the last request so two attempts finish by five seconds, within 5.4 s even at maximum UTC uncertainty.
- [x] With two 1 s attempts, the three-second database lock ended after both attempts failed and the grant was lost. With 1.5 s attempts the key reaches the workstation. The isolated ten-second stall preserves all three keys on the same grant and the delayed PostgreSQL result never merges.
- [x] Record lease loss in the journal and audit. The PostgreSQL tests initially found null causes. They now read `no-answer` after connection refusal, `superseded` after takeover and `timeout` after ten seconds of silence. A runtime test checks `clock` when the clock is unavailable. A failed audit append carries its reason to the next durable probe.
- [x] Exercise `resume-after-unclean` after ten seconds of silence with an existing restriction. A fresh durable probe restored the writer. The latch held until the passkey succeeded. Both the broker generation and boot ID stayed unchanged.
- [x] Run the serial gates at `c82588d0db` and check the draft against main. The test containers and the copy network are gone.
- [x] Integrate `origin/main` again at `956133ccc4` after #1343 merged during verification. Preserve the new base plan and resolve the relocation hashes from the combined sources.
- [x] Repeat all four serial checks on `eaefe70621` with the new workstation tests from #1343. No failures. The dedicated test containers and copy network are gone.

## Feedback Loop
- [x] BRDB-EX4 · #1356 · remote / ds review · high. The page needs distinct English and French messages for a revoked workstation key, a pending restriction and an expired login. The existing translations cover the other reasons. Revert the three entries with the terminal mapping and its tests.
- [x] BRDB-EX3 · #1356 · remote / ds review · high · fixed and tested. Write during two blocked renewals. The page displayed a false session end or sent a close after a retryable error. Preserve the same screen and replay from the last delivery. Witnesses in `tests/migration-job-pg.test.ts` and `tests/workstation-cut.test.ts`.
- [x] Baseline references below are relative to `packages/remote/src` at #1355. The lab journal shows `audit-saturated` and repeated `audit-unavailable` while diagnostics say audit is up.
- [x] 1. `server/trunk-v1.ts:767-777,910-921` turns lookup errors into identity mismatch and revocation respectively. Line 809 returns after a duplicate, lines 812–816 and 952 set timers, and 866 is a grant count. The unconditional final refusal at 474 affects the timeout at 816 and missing authority at 827. Lines 1270–1278 also mark temporary authority loss final.
- [x] 2. `audit/broker.ts:249-252,276-279,316-327` fences even on asynchronous outcomes. `broker/operation-authorizer.ts:129-137,236-245` has a separate health flag. `main.ts:828-836,980-987` resets only on a failed authorizer flag and sink readiness via startup or mutation checks. `audit/pg-sink.ts:95-103` can itself require a successful append.
- [x] 3. `health/probes.ts:69-83,95-105,115-117` deliberately keeps the sole replica reachable. Use private `/readyz/control` for alerts and keep recovery and liveness accessible.
- [x] 4. `main.ts:1090-1098` ignores flush and marker failure and skips pending or superseded drains. `server/broker-generation.ts:37-47,71-75,578-587` leaves a running predecessor on failure. `audit/broker.ts:20` only declares the event. The CLI forces exit after 15 s at `main.ts:60,1129`. Line 1122 handles supersession. Log a fixed reason locally too, since the same outage can prevent storing the receipt.
- [x] 5. `main.ts:661-682` compares only across a heartbeat. `server/control-state-store.ts:536-539,628-644,665-671` can merge a restriction first or observe a committed permit before its local clear. Keep #1355's stable challenge on unchanged rows.
- [x] 6. `broker/broker.ts:827-883,1056-1065` calls any unconfirmed generation superseded and labels every restricted browser error killed. Pass the actual refusal and `conn.state.lastStop` to the page. Store optional display history separately from mutable `updated_at`. Deploy the additive SQL before the server.
- [x] Pure silence requires no durable latch. `main.ts:624-648` currently writes one on non-hard authority expiry. Fence locally until the conditional heartbeat (`server/broker-generation.ts:54-57`) proves the same generation, boot and running state inside its original deadline. Zero rows permanently fence the old server. The successor waits seven seconds for all earlier authority (at most 5.9 seconds) and requires owner recovery after a running predecessor. Never clear a latch on heartbeat.
- [x] BRDB-EX1. Update only the package Makefile's exact PostgreSQL test count so new cases run under the existing gate. Revert together with those cases.
- [x] BRDB-EX2. The relocation contract in `tests/relocation-equivalence.test.ts:128-141` flagged nine changed files. Refresh just their pins in `equivalence.json` alongside the code and test changes.
- [x] A transient heartbeat failure can strand a page opened before the watchdog fires. Republish on reconfirmation. Reject malformed authentication before lookup as `invalid-record`. Both regressions reproduced, then passed in the serial suite.
- [x] An audit probe won by `/startupz` also needs to notify live pages. Reproduced with a timed-out input receipt. All 60 focused runtime, trunk and relocation tests passed after the fix.
- [x] Two further negative checks caught a takeover reported as a temporary disconnect. Send `broker-superseded` on the last `conn.state` only after a definitive lease loss. Preserve the terminal error vocabulary.

## Recovery evidence
- `tests/migration-job-pg.test.ts:275-355` blocks only the heartbeat PID before it takes a row lock and independently holds delivery of a committed response past the retry.
- `tests/migration-job-pg.test.ts:357-470` refuses new PostgreSQL connections, races a real second broker against a blocked heartbeat, exercises recovery after a full outage, revokes audit INSERT and clean marker UPDATE, and blocks enrolment reads. The tests use the HTTP and WebSocket routes, signed workstation authentication and a test identity provider for the passkey proof.
- `tests/migration-job-pg.test.ts:471-524` holds locks on all application tables. A 3 s lock can delay one still-authorized key. After longer losses the workstation must acquire a new epoch and no input crosses into it. The 10 s case attempts keys at 2, 6 and 9 seconds and checks readiness and liveness while locked.
- `tests/main-startup.test.ts:889-1000` covers NB-1 to NB-4 with both stores. A refresh or permit reload that discovers a new restriction fences the current ceremony. A heartbeat that sees our committed permit before its response leaves the ceremony valid. A revocation alone, a failed heartbeat followed by a changed row, and a replacement during the ceremony all deny stale recovery.
- `src/broker/protocol.ts:194-204,221-229` defines optional `conn.state.lastStop` as `{ reason: "owner-kill" | "recovery", at: <epoch ms> }`. Store only the last recorded owner kill or detection of required recovery. Quarantine alone and connectivity loss do not create history. No timestamp is inferred from older rows without this metadata.

## Plan / Todo
- [x] Test failed entry, activation and sweep in `trunk-v1.test.ts` and preserve definitive denials on real answers. Five failures before the change, all 23 trunk tests passing afterwards.
- [x] Add PostgreSQL entry and controlled input cases for 3, 5 and 10 second locks in `migration-job-pg.test.ts`.
- [x] Exercise refused connections, competing claim and passkey recovery in `migration-job-pg.test.ts`.
- [x] Fence stale authority and verify renewal, clock and hard expiry in `broker-generation-r4.test.ts` and `main-startup.test.ts`. All 37 focused lease and runtime cases passed.
- [x] Probe a saturated writer with a durable receipt and cover concurrent failures in `audit-saturation.test.ts`. Passed all 36 focused audit and authorization cases.
- [x] Verify discovery, permit ordering and unchanged challenges in `main-startup.test.ts`. Three regressions reproduced before the fix, all 27 runtime cases now pass.
- [x] Report control readiness and stop reasons. Check wire parsing in `conn-state-ui.test.ts` and PostgreSQL replay in `control-state-schema-pg.test.ts`. Preserve the workstation epoch across test reconnects.
- [x] Record conditional clean drain outcomes in `main-startup.test.ts`. Check the database receipt after UPDATE is revoked. All 68 focused tests passed, including a kill over an earlier recovery latch.
- [x] Run typecheck, lint, Remote and database gates serially. Check the full diff with the harness and prepare the draft for the requested base.

## Round 2 verification
- Typecheck and lint passed. The package suite passed 1,433 of 1,540 tests with zero failures. It skipped 41 copy cases, 61 database cases and five cases requiring rendered manifests. The dedicated two-server copy suite passed 41/41 and the PostgreSQL suite passed 67/67. Neither skipped any cases. The migration Job script ran twice against the same database.
- Used local pinned images and `nice -n 19 make -f packages/remote/Makefile typecheck-remote lint-remote test-remote test-remote-db` with `ENV=test-remote-dboutage` last. The `REMOTE_SUITE` override keeps the same test glob and sets `--test-concurrency=1`. Both database suites already use one worker.
- The harness passed C1 and C2. Independent peer review is outstanding because the h2a connection is unavailable. No production changes or merge.

---

# Fix: Take control back from a page that is gone (`fix/remote-retake-control`)

## Objective
- [ ] A page closes while it holds control. The same person opens Remote again and takes control at once, instead of reading "another connection has control" with no way out.

## Rule
- An acquire that meets a lease on the same terminal takes it over at once when all hold: the page of the holder is gone (its browser has no socket and the lease is in grace), and the holder is the same user, in the same tenant and mesh, as the requester.
- The acquire passes every check it passes today (base, opt-in, session, grant or passkey, audit, deadlines): none removed, none added. The takeover happens only when the acquire is authorized, never at a mere request: a refused or abandoned request leaves the old lease as it is.
- Order, close then acquire: the broker forgets the old epoch, closes the old channel (and the one a resume left behind), and sends the new acquire in the same turn, on the same ordered link. The workstation ends the old lease as it reads the close, before it reads the acquire, and grants only a terminal without a controller: there are never two. Nothing waits. A native host that still holds the old lease answers `refused-held`; nothing asks again by itself. No input of the old epoch is replayed or moved. The old page, if it comes back, is told that it lost control and does not get it back by itself.
- One acquire at a time on a terminal, until the workstation answers it: an answer names no request. Without an answer in 30 s, that request alone ends with `refused-held`; the link and its other sessions stay, and a late grant is given back. A page that leaves before the answer closes its channel, and the workstation decides for the next request.
- A record of control is read only where it can be the answer: a refusal while an acquire is asked, with no epoch or the current one; a loss with the epoch it ends; a generation and incarnation, when named, the ones of the channel. A record that ends a channel names its session, also on a channel the site has retired; a record on a channel that the site no longer knows names nothing.
- When a session leaves the list or the workstation withdraws it on a channel, the broker drops only that session's pages, leases, requests, tickets and passkey steps. Its channels close after 5 s unless the workstation has already closed them. The connection grant continues to cover other sessions. A fresh passkey is required for the withdrawn session after it returns. A change of key or owner for the same node in the same tenant and mesh, an emergency stop or explicit workstation withdrawal invalidates all grants. The table below gives the event order.
- The workstation refuses one operation with `err not-controller` and keeps its channel: the control ends there, the terminal stays. A failed check or write while a request waits answers that page, and asks nothing of the workstation. A request is refused at once while the workstation is away, or while a page that comes back waits for its answer; a request already asked ends when the workstation goes away. A stop, a resize or an input acts only under the lease it was asked under.
- Nothing changes between two open pages, for another user, or when the workstation link is cut while the pages are open.
- One audit event names the takeover: `control-taken-over`.

## Withdrawal and removal: one state machine
One per session of a workstation, held on its node (`#withdraw` in `packages/remote/src/broker/broker.ts`). A **mark** says what withdrew the session: `channel`, the workstation on one of its channels; `list`, the list shown, which left it out.

| Event \ State | **Shared** (no mark) | **Withdrawn** (mark `channel`) | **Left out** (mark `list`) |
|---|---|---|---|
| **W**: `term.closed {opt-out}` or `err {excluded}` on an open, opening, parked or retired channel | Every page of this session gets one opt-out exit. Drop this session's rights as at R. Delay closes 5 s except for a refused open or a channel already closed. → Withdrawn | No second exit or drop. → Withdrawn | Its rights went at R. Keep the stronger mark. → Withdrawn |
| **R**: list removal, omission or confirmed workspace refusal | Pages exit without a cause. Drop this session's rights immediately, including tickets and held requests, even with no channel. Delay closes 5 s. Each newly known loss counts once per SID. One wire list may remove A now and B on its verdict. Neither advances the global fence or touches C. → Left out | No second drop. → Withdrawn | No second drop, including a delta after refusal. → Left out |
| **N**: fresh upsert or completed snapshot naming the session | Same authorized row stays shared. A new identity must pass the checks. | A later positive list permits verification. Until it succeeds the session stays unavailable. → Shared on success | Same as Withdrawn. → Shared on success |
| **C**: successful check without a new listing of this SID | Keep lease and grant. End any workspace grace. → Shared | Keep the channel mark. → Withdrawn | A retained raw row is shown again. It still needs a new passkey. → Shared |
| **D**: offline and same-identity redial, before the first list | Show offline. Queue authorized opens. Reopen on admission and sync surviving epochs. First omission is R. → Shared | Deny opens during both phases. Other terminals resume. → Withdrawn | Deny opens during both phases. Other terminals resume. → Left out |
| **O**: a page opens or resumes | Forward only if the row is verified, operable and authorized. No new view during workspace grace. → Shared | Return `not-available` on that channel. No forward. A listed row is inoperable and excluded. → Withdrawn | Return `not-available` on that channel. No forward. → Left out |
| **S** — snapshot in progress, then W before its end | Use the prior list until W. W wins over that snapshot. → Withdrawn | No unmask at end. → Withdrawn | W promotes the mark. No unmask at end. → Withdrawn |
| **T** — watch stops and restarts | Keep the last checked state. Apply an already credited removal as R. → Shared absent R | Keep the mark. → Withdrawn | Keep the mark. → Left out |
| **V** — verification pending | Keep the last checked row only while the same share and workspace remain operable. A raw omission or refusal of that row is R immediately, even during a newer pending check. A newer verified row supersedes an old answer. | Deny access. A fresh N permits checking, with no access until success. | Deny access until the check succeeds. |
| **G** — verifier timeout or unavailable database, including a timeout while offline | Keep the previous verified row and existing terminal control for at most 10 s from the first miss. No new control, approval or preview. Repeated misses keep the original deadline. Other verified workspaces have independent checks and deadlines. → Shared in grace | No new rights. → Withdrawn | No new rights. → Left out |
| **X** — 10 s without a fresh verdict | Apply R even offline. → Left out | No second drop. → Withdrawn | No second drop. → Left out |
| **E** — catalogue error on channel 1 | Clear displayed rows, deny opens, keep any deadline and wait for a fresh snapshot. | Same failure handling. Keep the mark until N. | Same failure handling. Keep the mark until N. |
| **F** — key or owner change for the node, emergency stop or explicit whole-workstation withdrawal | Advance the global fence once. Invalidate all grants, requests, tickets and leases. | Same global invalidation, including the other sessions. | Same global invalidation, including the other sessions. |

- A refusal includes a missing membership or malformed identity record. It applies immediately to the still-verified row, even after the 2 s query deadline or link loss. A successful check of a newer list supersedes a late refusal or timeout. Rows without a verified predecessor never enter grace. Credit failure after publication puts the link offline after applying R. A W received on a retained binding after a new listing is authoritative for its SID because it carries no revision.
- `tests/control-withdrawal.test.ts` exercises both forms of N, both wire forms of R, W, D and O with verification enabled. Each case probes both open and resume on fresh channels, counts per-session revocations, checks the global fence and tests input on B. The workspace stories cover C, refusal and a legal removal after refusal. Separate cases check held proofs, tickets, delayed closes, an unopened SID, multiple losses, identity replacement, explicit global revocation and emergency stop.
- Not part of it: `revokeShare(sid)` of the server API (`h2a remote off` known to the site, with no node), unchanged.

## Scope / Guardrails
- [x] From `origin/main` at `e2b5bfb286`; isolated worktree `tmp/remote-retake-control`.
- [x] Make targets use `ENV=test-remote-retake` or `ENV=test-remote-retake-r6` last. No host port is used. Heavy gates run in CI.
- [x] Server only through round 6. The merge allows one page change under `BR1343-EX2`. The workstation, routes, database and durations stay unchanged.
- [x] Commits of at most 150 changed lines; no attribution trailer; no force-push; no merge to main.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `BRANCH.md`
  - `packages/remote/**`
- **Forbidden Paths**: every other path, including the root `Makefile`, `docker-compose*.yml`, `.github/**`, `apps/**`, `packages/cluster-mesh/**` and `packages/remote/src/ui/**` except the file under `BR1343-EX2`.
- **Conditional Paths**: `spec/SPEC_EVOL_REMOTE_FASTLANE.md` under `BR1343-EX1` and `packages/remote/src/ui/terminal/view.ts` under `BR1343-EX2` only.
- **Exception process**: `BR1343-EXn`, reported to the conductor with rationale, impact and rollback before use.
  - `BR1343-EX1`, asked by the conductor on 23 December 2026, who reports the agreement of sentropic: sections 5.4 and 7.5 of `spec/SPEC_EVOL_REMOTE_FASTLANE.md` stop stating the opposite of the rule. Reason: the specification has to describe the takeover before it is merged. Impact: none on the program. Rollback: revert the commit.
  - `BR1343-EX1` extended by the 24 December round 6 mandate, m2. Align only the RM-S acceptance sentence in §10.2 with §5.4. Documentation only. Revert that sentence to roll back.
  - `BR1343-EX2`, owner GO on 24 December, for ds review. Let the terminal recognize the loss that ends an input sync so the first press can ask for control. Keep key and output gates intact. Revert the merge fix and its digest together to roll back.

## Feedback Loop
- [ ] `BRTC-FL1` — `attention`: the phone-size trial measured 60.9 s before a reloaded page could take control. The grace of the server is 30 s. The rest is in the page: after `refused-held` it keeps its passkey step open and its button grey for up to 60 s (`packages/remote/src/ui/step-up/port.ts`). Nothing is sent to a refused page when control becomes free, so it has to ask again. Both belong to the pages, outside this branch.
- [x] `BRTC-FL2` — `attention`: the workstation answers a refused or ended control with the channel and the session only, without the generation and incarnation of the terminal. The broker ignored those answers; it now reads them, as cluster-mesh 0.48.3 writes them (`tests/control-workstation.test.ts`). The records themselves belong to `packages/cluster-mesh`.
- [x] `BRTC-FL3` — `attention`: if the workstation link is also cut after the page is gone, the workstation keeps its own lease for 30 s after the cut and no channel is left to release it on: the request stays `refused-held` until then. Once both graces are over, one press takes control, against cluster-mesh as it runs (`tests/control-workstation.test.ts`).
- [ ] `BRTC-FL4` — `attention`: the broker sends no ping to the pages. A page that disappears without closing its connection still counts as open, and the takeover does not apply to it. Open, owner ds (the page answers the ping), in a lot of its own on the server.
- [x] `BRTC-FL5` — `attention`: `spec/SPEC_EVOL_REMOTE_FASTLANE.md` stated the former rule in sections 5.4 and 7.5. Amended under `BR1343-EX1`.
- [x] `BRTC-FL6` — `attention`: section 5.4, point (2), of the specification described a release and a wait of 30 s before the new acquire. It now describes the close then the acquire in one turn, and the old lease kept up to the authorized close, under `BR1343-EX1`, as the conductor asked (`REVIEW-1343-r3` m4).
- [x] `BRTC-FL7` — `attention`: `term.closed { reason: opt-out }` on an open channel released and closed at once, and its page read a plain exit before the one with the cause. It now ends the channel and the lease without a frame back, with one exit that keeps the cause. `tests/r3-acceptance.test.ts` (SAT-19, pinned) checks that; its digest is updated.
- [ ] `BRTC-FL8` — `attention`: a frame the site sends while the workstation retires the same channel still crosses it, and the workstation cuts the link for a channel it no longer has. The site part is done: a session that leaves the list closes its channels 5 s later, unless the workstation did, tested in both orders with another terminal open. When 257 closes wait on one link at once, the oldest goes at once and can still cross (`REVIEW-1343-r3` m1). Open, owner sentropic: a close that ignores a retired channel, in `packages/cluster-mesh`.
- [ ] `BRTC-FL9` — `attention`: the page part is outside this scope: `taken-back` must not end the terminal (`ui/terminal/view.ts:896-902`), and the offline marker sent when the workstation leaves a question unanswered is the one of a cut link. Open, owner ds.
- [ ] `BRTC-FL10` — `attention`: a request that the workstation never answers ends for its page after 30 s, but the terminal takes no other request until an answer or a cut, as the rule wants, with no bound. Another terminal keeps its control and its input meanwhile (`tests/control-records.test.ts`). A bounded way out needs a fresh channel on an explicit press. Open, owner sentropic.
- [ ] `BRTC-FL11` — `attention`: after a late pong, the site closes the link; if that close is lost, the workstation redials only 47 s after its last pong, past the grace of 30 s, and the page has lost its lease by then. Both closes are tested against cluster-mesh as it runs, with its redial and the input after (`tests/control-workstation.test.ts`); the replay is not. The redial is in `packages/cluster-mesh` (`trunk-client.ts`). Open, owner sentropic.
- [x] `BRTC-FL12` — reversed in r5 by the conductor: a session that leaves a list takes only its own grant, lease, requests and channels (a failed read on a slow disk makes a live session leave the list about every 8 minutes; the owner closes sessions often). Done in `7cbef30736`. Round 6 applies the same rule to W under FL13.
- [x] `BRTC-FL13` — conductor decision, round 6. W drops only the named session's rights, even when it precedes R by 0.4–1.2 s. An explicit workstation revocation uses global invalidation. The wire has no distinct whole-workstation signal. A list dropping all sessions revokes each of them.
- [ ] `BRTC-FL14` — `minor`: a node id that changes with the same enrolment reads as another workstation in the same scope: a grant of before covers it, as any workstation added to the scope (not changed here). Two owners of one tenant with one node id each take every grant when the other dials. A session that leaves a list is left on every connection, not only those of its owner: a page of another owner, with a session of the same `sid`, asks a passkey again on it (availability only; a `sid` is minted by its workstation). Owner: sentropic.

## AI Flaky tests
- [x] N-A: no AI provider in this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: one defect, one test cycle.

## UAT Management (in orchestration context)
- The owner takes control on his phone, closes the page, opens Remote again and takes control.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Show the defect: the new tests fail on the broker of `origin/main`.
- [ ] **Lot 1 — The takeover**
  - [x] The last checks of an acquire in one place, without change.
  - [x] The answers of the workstation that name only the channel are read.
  - [x] The takeover, its order, its bounded wait and its audit event.
  - [x] The refusals: two open pages, another user, a workstation cut, a refused or abandoned request, two requests at once.
  - [x] Review `REVIEW-1343` (B1, B2, M1 to M5, m1 to m3) and lab `RESULTS` 14 and 15: close then acquire, one acquire at a time, records read only as answers, retirement without a frame back, withdrawal on every channel, a pending input that ends no grace, a drain that answers the waiting request, a workstation told away after one unanswered ping.
  - [x] The same requests against the workstation as cluster-mesh 0.48.3 runs it (`tests/fixtures/broker/mesh-workstation.ts`).
  - [x] The terminal stays (server need 1): a page in control that comes back after a short cut keeps its terminal, and one press gives control back (`tests/control-lost.test.ts`, `tests/control-workstation.test.ts`).
  - [x] Review `REVIEW-1343-r2`: the two B, the six M and the m, and the partial B2 and M1, each with a test seen failing first (`tests/control-page.test.ts` drives the real page).
  - [x] Partial M4 and M5 of `REVIEW-1343-r2`: the code is done (FL7, FL8, retired channels), and the tests count the frames from before the close of the page, read a refusal with the epoch of the channel during a request, and an identity named in part.
  - [x] Review `REVIEW-1343-r3`: B1, M1 to M4, m1 to m4 and the four partial items, each with a test seen failing on the broker before its fix (table below).
  - [x] Round 5, FL12 reversed: a session that leaves the list takes only what is its own (section « Round 5 » below).
  - [x] Round 6. Resolve the round 4 findings and partial cases, narrow W and bound workspace grace. See the Round 6 results below.
  - [x] Round 6. Apply an overlapping refusal while the same checked row is still current. Preserve a newer verified row.
  - [x] Round 6. Check already verified workspaces independently so an unanswered lookup cannot postpone another refusal or keep an unchecked session usable.
  - [x] Round 6. Verify that B gets a usable new challenge after a changed share on A, retains its own pending proof through W then R, and loses control on F in every state.
  - [x] Round 6. Apply a delayed refusal after timeout or failed credit and start the same 10 s deadline if a pending check times out offline. The three regressions failed at `e3eb90b488`. Withdrawal and workspace catalogue tests then passed 88/88.
  - [ ] Lot gate:
    - [x] `make -f packages/remote/Makefile typecheck-remote ENV=test-remote-retake`
    - [x] `make -f packages/remote/Makefile lint-remote ENV=test-remote-retake`
    - [x] `make -f packages/remote/Makefile test-remote SCOPE="<files>" ENV=test-remote-retake`
    - [x] `make -f packages/remote/Makefile test-remote ENV=test-remote-retake`: 1241 tests, 1144 pass, 97 skipped (databases and renders), 0 fail, at `3c00e766a2`; 1244 tests, 1147 pass, 97 skipped, 0 fail, at `7cbef30736` (round 5).
    - [x] `make -f packages/remote/Makefile test-remote-db ENV=test-remote-retake`: 41 of 41, then 57 of 57, at `3c00e766a2`; again at `7cbef30736` (round 5).
    - [ ] The unchanged interoperability gate, in the CI.
- [ ] **Lot 2 — Review and acceptance**
  - [ ] Security review by another model family.
  - [ ] Phone screen in preprod, real workstation: take control, close the page, open it again, take control.
- [x] **Lot 5g — The small lot after the card** (one test seen failing first for each)
  - [x] A terminal shows once the output of now is there, never the lines of the past before it; an opening that lasts says how far it is and shows its lines to who asks.
  - [x] A text that waited for control answers no question that came meanwhile, nor does its return: it stays in its field, and the page says so there.
  - [x] The line of a tool call and what it asks for write out what an eye cannot see, as the card of a request does.
  - [x] What the card of a request opened closes by itself once the person has answered there, did nothing else there, and nothing is asked any more.
  - [x] A page whose link was cut tries again within four seconds while the person looks at it.
  - [x] Control is offered as soon as the terminal is back; a request made at once is not lost, and the page says when the site still keeps the control from before the cut.
  - [x] When the open session leaves the list, the list says which one, and whether it can be opened again.
  - [x] No empty place stays above the first message once the last older page came.
- [x] **Lot 5h — After the review of the small lot** (one test seen failing first for each defect)
  - [x] Nothing typed in the terminal leaves while an opening shows nothing yet, whoever has control, unless the person asks to see it.
  - [x] An opening whose last record never ends shows what came once nothing more comes, and says that its end can be missing.
  - [x] A text of the terminal answers no question that the screen does not show yet, and stays while the conversation is told again.
  - [x] A long opening is heard once, its share stays between 0 and 100, and the focus has a place at a cut and at its end; without the place of the output of now the page says so.
  - [x] A name and a line of a call are cut between two letters, never inside one that is written out.
  - [x] A request that bears the name of the one before is another question, and a gesture says that it stays when another one takes its place.
  - [x] A terminal that lost all of its output shows, empty, and says so.
  - [x] The keys stay in their place when the screen of an opening shows; read at 412 × 740.
  - [x] The title of a terminal has the focus while its screen is blank; the keyboard comes back with the screen, except from who went elsewhere.
- [x] **Lot 5i — After the trials of the small lot** (one test seen failing first for each defect)
  - [x] The lines of the past that a person asks to see let nothing in, by any way, until the output of now is there: the page says so over them, and what closes the keys ends by itself.
  - [x] Whoever takes control or types in the terminal before a conversation is known stays there: the page says that the conversation is ready, and one tap shows it.
  - [x] Nor does a text of the terminal that waited for control leave once the terminal opened again, or the terminal answer its program by itself. A message of the conversation and a stop do not wait for the lines of the terminal, and a message never answers a question of Claude.
  - [x] Who comes back to the page while the window of the passkey is still open can start over at once, and a proof that comes after all is still taken.
  - [x] A stop that never left says so, and what kept it: no control, or a text that was still leaving.
  - [x] A plan or another request that the workstation cut says that its rest is in the terminal; no name of a tool stands above a plan in place of a reason.
  - [x] The end of a line written at once, by a dictation or a paste, is in sight once the program has written it, unless a finger moved the lines.
  - [x] No sign of the French words of a long opening goes alone to the next line.

## `REVIEW-1343-r3`: finding, commit, test
Each test was run on the broker before its fix and failed there, then passed with it (targeted runs of `tests/control-withdrawal.test.ts`, `tests/control-records.test.ts`, `tests/control-requests.test.ts`).

| Finding | Commit | Test |
|---|---|---|
| B1: a list-only withdrawal left a grant and a held acquire valid. Also R2 B1, partial | `e7c0ddc394` | `a session that leaves the list takes every grant even with no channel of it…`, never opened and forgotten among 256 channels (`f6cc346a82`) |
| M1: an opt-out then a removal revoked twice | `e7c0ddc394` | table, withdrawn × removal and withdrawn × omission, with a grant taken again in between (`9c632a84cc`) |
| M2: one removal released another removed session; a failed release could end in an error. Also R1 M4, partial | `e7c0ddc394` | `sessions that leave one list end first…`, frames counted from before the list, a third terminal, the release written or not (`f6cc346a82`) |
| M3: a new link unmasked a withdrawn row. Also R1 B2, partial | `e7c0ddc394` | table, withdrawn × redial: an open while away and none at admission, the other terminal resumes (`9c632a84cc`) |
| M4: a challenge given again lost its share revision; absence matched any share. Also R1 M1, partial | `41cefc4649` | `a challenge, also one given again after a failed passkey, holds only for the share it was given under`, both ways |
| m1: churn evicted a close that waited | `7a44ecb9a9` | `a close that waits goes in time, whatever number of channels end meanwhile`, also with every close waiting |
| m2: a list removal read as a confirmed opt-out | `e7c0ddc394` | table, shared × removal and shared × omission: an exit with no cause (`9c632a84cc`) |
| m3: a delayed refusal reached a channel opened again under the same number | `42daead7de` | `an input of a channel closed and opened again under the same number is not refused on the new one`, at both waits |
| m4: the specification described the former handshake | `4a2d29b25c` | N-A: text, `BRTC-FL6` |
| Found here: since B1, a failed check of a workspace kept its session withdrawn until the workstation named it | `95a649658a` | `withdrawal table: a check of its workspace that passes again…` |
| Behaviour decision, withdrawn rows: no test read both flags on a page | `0fa37bf3fd` | table, the withdrawn cells whose row is still listed |
| Behaviour decision, list removal: no test bounded the close in time; R2 M4: its viewer had no grant to lose | `3c00e766a2` | the M2 test at 4.999 s then 5 s; `after a close of the site…` checks the grant of the owner |

## Round 5: FL12 reversed, state
- Done in `7cbef30736`:
  - R takes only what is the session's own: its pages and channels (as before), its leases and held requests with them, its passkey steps (the ceremonies of that session) and its tickets. Each connection keeps the sessions that a list left since its last passkey on them (`left` of a browser); its grant covers them no more, and only a passkey on one of them lifts it. Every check of a grant on a channel reads it: the acquire, the challenge path, the last checks of a request, the input and the other operations. Past 4096 such sessions on one connection, its grant goes whole.
  - At the round 5 head, every grant still went on a withdrawal on a channel (superseded by round 6, `BRTC-FL13`), an emergency stop (`killAll`) and `revokeShare`. New: a dial with the node id of a known node under another key or owner, in the same mesh and tenant, with or without the old link, calls `invalidateAuthorizations('workstation-replaced')`; before, it took nothing.
- Security check: no case found where the grant kept for B lets a page act on B after B lost its rights. B loses them by leaving its list (its own drop, the same path), by a withdrawal, a kill or another identity (every grant), or by a change of its share, which every operation checks on its exact identity as before. A passkey proof names its challenge (`targetId`), so a proof given for a session that left serves no later step.
- Tests, each new or changed one seen failing on the broker of `b6c6e1ab7a` first:
  - `tests/control-withdrawal.test.ts` on the old broker: 23 tests, 10 pass, 13 fail, each for the old rule (an invalidation, the grant or lease of the other session gone, the release of the third terminal sent at once, the held request on the other session ended), and `another key: every grant goes` (nothing went on another identity). With the fix: 23 of 23.
  - The B1 and M2 tests stay, under the new rule: B1, the session that left asks its own passkey when listed again, also never opened or forgotten among 256 channels; M2, the session still listed keeps its lease and grant, nothing goes back at once, and both removed channels close at 5 s.
  - Targeted, `tests/control-*.test.ts`, `tests/r3-acceptance.test.ts`, `tests/broker.test.ts`: 330 tests, 308 pass, 22 skipped (databases), 0 fail. `typecheck-remote` and `lint-remote`: exit 0.
  - Full `test-remote` at `7cbef30736`: 1244 tests, 1147 pass, 97 skipped (databases and renders), 0 fail. `test-remote-db`: 41 of 41, then 57 of 57, exit 0; no container or volume left.
- Open at the round 5 head were the FL13 decision, FL14, the CI gates and Lot 2.

## Round 6

- [x] Pushed and tested code at `c33d4b294b7756005a1dae4e68affe5736b78464` on `origin/fix/remote-retake-control` for [PR #1343](https://github.com/rhanka/sentropic/pull/1343/commits). The final commit adds only this report.
- [x] All five partial findings in `REVIEW-1343-r4` are mapped below. Unless named otherwise, the tests are in `packages/remote/tests/control-withdrawal.test.ts`.

| Finding | Commit | Regression test |
|---|---|---|
| B1, R3 B1 and R2 B1 | `d310efc0bf`, `019e3220ba` | Failed credit and stopped watch both preserve a confirmed removal. Open and resume fail offline and before the first list on redial. After credit failure B resynchronizes and accepts input. Also covers omission after a channel 1 error. |
| B2 and R1 M1 | `e9d02788c4`, `e3eb90b488` | `control-requests.test.ts` changes revision, generation, incarnation or operability during consume intent, proof and consumed audit. A gets one refusal and no grant. A change before consumption leaves the proof unspent. B requires a fresh challenge and successfully uses it. |
| M1 and R1 B2 | `bbe0881349`, `019e3220ba` | Snapshot part → W → end, pending verification, omission and genuine relisting. A later W still names the SID. |
| M2 and R1 M4 | `dbb91c3358` | The first loss notification fails. Neither removed channel closes at 4,999 ms. Both close at 5,000 ms and C can type. |
| M3, resolved in round 5 | `7cbef30736`, `e3eb90b488` | B keeps its passkey challenge between polls and during proof when A receives W then R. |
| M4 and R1 B2 | `13ae7e1482` | After 4,096 other departures, A stays masked through redial until a later upsert. |
| m1 | `44adbb2742` | Both pages get one opt-out exit even on a refused open. `broker.test.ts` and `control-workstation.test.ts` also check the exact response. |
| m2 | `c5f2c21a6d` | The RM-S line in §10.2 must contain `same user, tenant and mesh can take control from a departed holder`. Text check failed before and passed after. `control-takeover.test.ts` covers both the exception and the live holder. |
| m3 | `7ee73dd646` | One list removes A immediately and B on refusal. C gains control between them and keeps it. A legal delta after refusal causes no second drop. |
| FL13 and global revocation | `b34664b619`, `e3eb90b488` | Exclusion and opt-out precede R by 400 and 1,200 ms. Only A loses its rights. A new key or owner, emergency stop and explicit withdrawal each advance the fence once and release B in every state. |
| State table | `e93711ebfa`, `956fc51779`, `019e3220ba`, `e3eb90b488` | Every state covers W, R, N, C, D, O, S, T, V, G, X, E and F. Tests check both wire forms, pending tickets and proofs, the fence, delayed closes and surviving input. |
| Workspace refusal and grace | `577c0e7119`, `efd82325af`, `f7415ab1f7`, `e36ea043dd` | `workspace-verifier.test.ts` distinguishes a query error from missing or malformed evidence. A miss retains only checked rows and existing control. Repeated misses never extend 10 s. No new grant, approval or preview. |
| Overlapping checks | `e24780d609`, `01b736a44f`, `1c58814355` | Continuous lists, slow workspaces, catalogue failure and newer verified rows preserve independent deadlines and immediate refusals. |
| Late answers and offline checks | `c33d4b294b` | Refusal after timeout or credit failure drops the retained row immediately. A newer success prevails. A check that times out offline withdraws at 10 s. |

**Verification**

- [x] Replayed `control-requests.test.ts`, `control-withdrawal.test.ts` and `workspace-verifier.test.ts` against the broker and verifier from `bb505da842` in container scratch. Of 261 tests, 217 passed and 44 failed, including all three B2 waits. At `e3eb90b488` the same 261 passed.
- [x] Added four timing cases at `e3eb90b488`. Three reproduced an incorrect retained lease and one protected a newer success. After the fix, `control-withdrawal.test.ts` and `workspace-catalogue.test.ts` passed 88/88.
- [x] `typecheck-remote`, `lint-remote`, `make scope-check` and `harness verify --category static` passed.
- [x] Ran `make -j1 -f packages/remote/Makefile test-remote test-remote-db ENV=test-remote-retake-r6` with the existing pinned images, pulls disabled, one test worker and a dedicated migration directory.
- [x] `test-remote` reported 1,297 tests, 1,200 passed, 0 failed and 97 skipped. Of these, 92 require databases and five require the separate manifest renders.
- [x] `test-remote-db` passed 41/41 copy tests and 57/57 database tests with zero skipped. Migration and replay both passed. Exit status was 0.
- [x] The final run sampled a minimum of 48.24 GiB free on `/`. No test container or network remained.

**Open work**

- [ ] Conductor — CI and interoperability, independent security review and merge decision. The h2a MCP was disconnected, so the builder could not dispatch independent reviewers.
- [ ] Owner and conductor — preprod phone trial with the real workstation and a separate production decision.
- [ ] ds — remeasure the phone delay and retry behavior (FL1), detect half-open sockets (FL4) and distinguish offline indications (FL9).
- [ ] sentropic — handle crossing or overflow closes at the workstation (FL8), bound recovery after a missing reply (FL10), check late-pong replay (FL11) and resolve node and SID scope ambiguities (FL14).

## Merge with main 9b5c28451d

- [x] Reproduced all three failures at `32aa73ee3a` in the two files below. Of 14 tests, 11 passed and 3 failed.
- [x] **(b) `control-page.test.ts:41` — first press lost.** On a new connection, `term.opened` starts the page's wait for epoch 7. With the former connection still holding the lease, #1343 reports the loss after either `err not-controller` or `term.in.synced`. Main's page clears `syncing` on loss but clears `settling` only on a forwarded `term.in.synced`. Neither path forwards one. The page accepts the press but never sends the second acquire. An already known loss can still precede sync, so only a final answer can end the wait.
- [x] **(a) `workstation-cut.test.ts:205` — page cut.** Main expected an immediate loss at open, a refusal and a 30 s wait. #1343 deliberately waits for the workstation's answer before offering “Take control again”. With the old channel still on this link, the same user can then take over on the first authorized press within grace.
- [x] **(a) `workstation-cut.test.ts:238` — workstation cut during sync.** The replacement link repeats the unfinished sync. Its open alone cannot establish loss either. Once it answers, the old channel is gone, so the broker must refuse the first request during grace. The page must show that answer and allow a fresh press.
- [x] Two additional probes reproduced (b) on `err not-controller`. If the lease ended before resume, the page received an early loss and no final answer. If only the workstation reconnected and the lease survived, its refusal caused a release with no indication that sync had ended. Both left the next press waiting.
- [x] Neither sequence implicates withdrawal, authorization, grant decisions or workspace grace. The present-output gate from #1351 stays in force. No input can leave during the wait or be replayed after it.
- [x] Moving the two presses after the answer exposed (b) in both cases too. The first left the workstation at `release`, the second left the page at “Requesting control…”.
- [x] The broker marks the final loss with `syncEnded` on the browser hop only. The terminal waits for that marker or `term.in.synced` for the same epoch. Only an explicit control request can leave. The tests cover early loss, a marker from the workstation, the wrong epoch, refusal and success, and keys typed during the wait.
- [x] Ran the four gates in order under `nice -n 19` with `ENV=test-remote-retake`, one worker and existing pinned images with pulls disabled. Typecheck and lint passed. Full `test-remote` ran 1,384 tests with 1,287 passed, 0 failed and 97 skipped (92 database and 5 render tests).
- [x] `test-remote-db` passed 41/41 copy tests and 57/57 database tests, with no skips. Migration and replay both passed. No container or network from the run remained.
- [x] **(a) `phone.browser.ts:450` — phone cut.** [CI at `04932e55ab`](https://github.com/rhanka/sentropic/actions/runs/51646452914/job/159643236617) passed 71/72. Only the phone disconnected. The workstation answered input sync on the same link, so #1343 lets the same person take over during grace. The new connection needs its own passkey. The test tapped “Take control again” and waited for a refusal without confirming that passkey. The workstation grants by default.
- [x] The phone test now confirms the passkey on the first tap and checks both workstation answers. A grant lets only the next deliberate key through. A real `refused-held` during grace still shows `control.refused-kept`, keeps the keys closed and offers another try.
- [x] Phone follow-up on `kiri` with local images, pulls disabled, `nice -n 19` and one worker. Typecheck and lint passed. `control-page`, `workstation-cut`, `terminal-control`, `control-takeover` and `terminal-opening` passed 67/67. `test-remote-login` passed 73/73 with the added case. Neither run skipped a test. No change to `src/ui`.
- [ ] ds review of `packages/remote/src/ui/terminal/view.ts` under `BR1343-EX2`. Independent review remains with the conductor because h2a MCP was disconnected.

# Feature: Remote page: stop order, absent workstation, no key revocation (`feat/remote-screen-ds-lock`, PR #1361)

## Objective
- [ ] A stop order survives a server that dies before it writes it, and the page tells what to do when the workstation is gone.

## Scope / Guardrails
- [x] Page and its tests only, `ENV=test-remote-ds5`, two test processes at most. No push from the lane.

## Branch Scope Boundaries
- [x] **Allowed Paths**: `BRANCH.md`, `packages/remote/src/ui/**`, `packages/remote/tests/**`, `packages/remote/README.md`, `packages/remote/equivalence.json`
- [x] **Forbidden Paths**: `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `.github/**`, `packages/remote/src/broker/**`, `packages/remote/src/server/**`

## Plan / Todo
- [x] Hide the key revocation: after it, only a new installation opens the site again.
- [x] Say nothing of a control that a cut ended, but that the last message can be uncertain.
- [x] Say nothing of the workstation around a stop of the site: it stays paired, and comes back after the lift.
- [x] Wait two minutes for a workstation that is gone, then say what to run on it.
- [x] Give the commands of a restarted workstation in their order, only when its reference is known.
- [x] Number the stop order, keep it, and send it again before any opening until the site has written it.
- [x] Play the page against a server that dies just after « Stop all », following the contract of #1364.
- [x] Types, unit tests and browser tests, at 360 px too.
- [ ] Lab: replay the page with the server of #1364.

# Feature: Remote page: the conversation first (`feat/remote-screen-ds-reader`, PR #1354)

## Objective
- [x] A person reads and answers the agent of a session as the approved screen 18 shows it, and loses neither their place nor their text.

## Scope / Guardrails
- [x] Page and its tests only, `ENV=test-remote-ds5`, two test processes at most. No push from the lane.

## Branch Scope Boundaries
- [x] **Allowed Paths**: `BRANCH.md`, `packages/remote/src/ui/**`, `packages/remote/tests/**`, `packages/remote/README.md`, `packages/remote/equivalence.json`
- [x] **Forbidden Paths**: `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `.github/**`, `packages/remote/src/broker/**`, `packages/remote/src/server/**`

## Plan / Todo
- [x] Match the versioned chat stylesheet by path so the fallback composer test still disables native sizing.
- [x] Integrate #1361 at `fe75d019e9`. A matching open restores the online listing without clearing the reader draft or lifting the input check.
- [x] Merge `main`, then the branch of #1361: what it removed stays removed.
- [x] Keep the text of the field when the terminal opened again while this text waited for control.
- [x] Open the keys again after a loss only on the word of the workstation, and leave a way out when it does not come.
- [x] Keep the line of who reads when a newer reading tells it in another answer.
- [x] Screen 18, the sign of a session: one drawing for the list and for the head.
- [x] Screen 18, the field: « Message à Claude », in one row, with an arrow or a square.
- [x] Screen 18, the head on a phone: the way back, the name, what the session does, and two tabs.
- [x] Screen 18, the conversation of a phone: no button that it does not need, and every way out that it needs.
- [x] Screen 18, its browser test at 360 px, with the sides and the heights of the drawing.
- [x] Types, unit tests and browser tests, at 360 px too.
~~~

</details>
