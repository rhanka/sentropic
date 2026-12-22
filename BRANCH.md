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
- **Allowed Paths**: `BRANCH.md`, `packages/cluster-mesh/src/feedbacks/**`, `packages/cluster-mesh/src/loaders/feedbacks/**`, `packages/cluster-mesh/src/compose/feedbacks.ts`, `packages/cluster-mesh/assets/storage/postgres/feedbacks/**`, `packages/cluster-mesh/tests/feedbacks-*.spec.ts`, `packages/cluster-mesh/package.json` (exports only), `packages/cluster-mesh/tests/packaging/**` and topology tests that list the subpaths
- **Forbidden Paths**: every other path, including `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, lockfiles, `.track/**`
- **Conditional Paths**: `packages/cluster-mesh/src/modules/contracts.ts` and `packages/cluster-mesh/src/modules/catalog.ts` (module registration) — see exception below

## Feedbacks — Feedback Loop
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
