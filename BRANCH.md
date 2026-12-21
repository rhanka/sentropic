# Feature: CI pressure reduction Phase 0 — computed affected set (Q2)

## Objective
Replace the hand-written `changes` path lists in `.github/workflows/ci.yml` with a computed affected set: workspace dependency graph (root `package.json` workspaces + each workspace `package.json` dependencies/dev/peer/optional), reverse transitive propagation, `package-lock.json` base..head diff mapped back to workspaces, shared tooling (Makefile, `.github/workflows/**`, `scripts/ci/**`, `docker-compose*.yml`, root configs) => run all, any computation error => run all. Node/TS only, zero Python. Unit-tested script under `scripts/ci/` with fixtures including a 4-level chain and a newly added workspace. Owner decision 19/12, Track 01MA8VM2627DKA09YTE5T9TDR3.

## Scope / Guardrails
- Scope limited to `scripts/ci/ci-affected-set*.mjs` (graph, lockfile diff, selection/CLI, fixtures, tests), `.github/workflows/ci.yml` (Q2 wiring only), `BRANCH.md`.
- Q1 (image build/scan/restore off ordinary PRs, Dockerfile guard only), Q3 (merge_group correctness), Q4 (heavy suites on merge_group + daily AI) are sequenced after PR #1295 (`ci/merge-queue-trigger`) merges to main; until then this branch delivers the independent Q2 graph script and its tests.
- Q5 is OUT of this PR (separate lane).
- Make-only workflow, no direct Docker/npm/npx; `ENV` last; never `ENV=dev`; never `make clean-all`; zero Python.
- Atomic commits under 150 lines, `git add <files>` then `make commit MSG="..."` as separate calls, no attribution trailer.
- All new text in English.
- Ports if services are started: API_PORT=9671 UI_PORT=5971 MAILDEV_UI_PORT=1671 ENV=test-ci-p0.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `scripts/ci/ci-affected-set-graph.mjs`
  - `scripts/ci/ci-affected-set-lockfile.mjs`
  - `scripts/ci/ci-affected-set.mjs`
  - `scripts/ci/ci-affected-set-fixtures.mjs`
  - `scripts/ci/ci-affected-set-graph.test.mjs`
  - `scripts/ci/ci-affected-set-lockfile.test.mjs`
  - `scripts/ci/ci-affected-set.test.mjs`
  - `scripts/ci/ci-affected-set-lanes.mjs`
  - `scripts/ci/ci-affected-set-lanes.test.mjs`
  - `scripts/ci/ci-affected-set-guards.mjs`
  - `scripts/ci/ci-affected-set-git.test.mjs`
  - `scripts/ci/ci-affected-set-wiring.test.mjs`
  - `scripts/ci/publishable-ci-wiring.test.mjs`
  - `scripts/ci/ci-merge-queue.test.mjs`
  - `scripts/ci/ci-merge-train.test.mjs`
  - `scripts/ci/ci-performance-report.test.mjs`
  - `scripts/ci/publishable-manifests.mjs`
  - `scripts/ci/publishable-manifests.test.mjs`
  - `packages/remote/src/server/trunk-v1.ts`
  - `packages/remote/tests/trunk-v1.test.ts`
  - `scripts/ci/ci-static.mk`
  - `scripts/ci/consumer-contracts.mjs`
  - `scripts/ci/consumer-contracts.test.mjs`
  - `scripts/ci/ci-expected-results.mjs`
  - `scripts/ci/ci-expected-results.test.mjs`
  - `scripts/ci/resolve-api-image.test.mjs`
  - `scripts/ci/resolve-e2e-image.test.mjs`
  - `scripts/check-ci-version-filters.sh`
  - `scripts/check-ci-ai-filters.sh`
  - `scripts/test-api-image-canonical.sh`
  - `scripts/test-artifact-content-image.sh`
  - `.github/workflows/ci.yml`
  - `.github/workflows/ci-ai-daily.yml`
  - `.github/workflows/remote-candidate.yml` (deletion, merge-brought from origin/main PR #1301, BRCP0-EX4)
  - `packages/remote/Makefile` (merge-brought from origin/main PR #1301, BRCP0-EX4)
  - `packages/remote/deploy/README.md` (merge-brought from origin/main PR #1301, BRCP0-EX4)
  - `packages/remote/scripts/publish-candidate.sh` (deletion, merge-brought from origin/main PR #1301, BRCP0-EX4)
  - `packages/remote/tests/repository/ci-workflow.repo-test.ts` (merge-brought from origin/main PR #1301, BRCP0-EX4)
  - `scripts/ci/ci-dag.test.mjs` (merge-brought from origin/main PR #1301, BRCP0-EX4)
  - `scripts/ci/image-receipt.mjs` (merge-brought from origin/main PR #1301, BRCP0-EX4)
  - `scripts/ci/public-image.mjs` (merge-brought from origin/main PR #1301, BRCP0-EX4)
  - `scripts/ci/publish-remote-image.mjs` (merge-brought from origin/main PR #1301, BRCP0-EX4)
  - `scripts/ci/publish-remote-image.test.mjs` (merge-brought from origin/main PR #1301, BRCP0-EX4)
  - `scripts/ci/release-receipt.mjs` (merge-brought from origin/main PR #1301, BRCP0-EX4)
  - `scripts/ci/release-receipt.test.mjs` (merge-brought from origin/main PR #1301, BRCP0-EX4)
  - `api/src/app.ts` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `api/src/routes/remote-workspace-verify.ts` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `api/src/services/cluster-mesh/workspace-authority.ts` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `api/tests/unit/remote-workspace-authority.test.ts` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `api/tests/unit/remote-workspace-verify-route.test.ts` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `packages/remote/equivalence.json` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `packages/remote/scripts/candidate-gate.sh` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `packages/remote/src/broker/broker.ts` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `packages/remote/src/catalogue/read-model.ts` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `packages/remote/src/config/startup.ts` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `packages/remote/src/main.ts` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `packages/remote/src/server/remote.ts` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `packages/remote/src/server/workspace-verifier.ts` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `packages/remote/src/ui/catalogue/view.ts` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `packages/remote/tests/browser-gate/gate-server.ts` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `packages/remote/tests/browser-gate/workstation.ts` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `packages/remote/tests/fixtures/live/peers.ts` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `packages/remote/tests/fixtures/live/runtime.ts` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `packages/remote/tests/interop-gate/expected-failures.json` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `packages/remote/tests/interop-verdict.test.ts` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `packages/remote/tests/workspace-catalogue.test.ts` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `scripts/ci/ci-expected-results.mjs` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `scripts/ci/consumer-contracts.test.mjs` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `scripts/ci/publishable-ci-wiring.test.mjs` (merge-brought from origin/main PR #1294, BRCP0-EX4)
  - `scripts/ci/tested-tree.test.mjs` (merge-brought from origin/main PR #1294, BRCP0-EX4)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**` (other than ci.yml and ci-ai-daily.yml)
  - `scripts/ci/**` (other files)
- **Exception process**:
  - [x] BRCP0-EX1 — `.github/workflows/**` and `scripts/ci/**`. Rationale: owner decision 19/12 (Track 01MA8VM2627DKA09YTE5T9TDR3) mandates replacing the hand-written `changes` path lists with a computed affected set implemented as a unit-tested Node script under `scripts/ci/` and wired into `.github/workflows/ci.yml`; both paths are conditional by default and cannot be avoided for this decision. Impact: ci.yml `changes` job gains a computed-selection step; `scripts/ci/` gains the `ci-affected-set*` modules (graph, lockfile diff, selection/CLI, lanes, guards, fixtures, test suites); no other workflow or script changes. Rollback: revert the PR.
  - [x] BRCP0-EX2 — `scripts/check-ci-version-filters.sh`, `scripts/check-ci-ai-filters.sh`, `scripts/test-api-image-canonical.sh` and `scripts/test-artifact-content-image.sh`. Rationale: these `scripts/` (root) guards parsed the retired hand-written dorny filter blocks out of ci.yml; with the computed affected set (BRCP0-EX1) they must replay the computed selection instead, and they live outside the `scripts/ci/**` exception. Impact: all four delegate to `scripts/ci/ci-affected-set-guards.mjs` (`--check-version-filters`, `--check-ai-filters`, `--check-script-triggers`) and keep their names, exit codes and Makefile interface unchanged; the AI path inventory stays in check-ci-ai-filters.sh. Extended 20/12 after CI run 50648335921 caught the two canonical-image scripts still parsing the retired blocks (api-image-guards failure). Rollback: revert the PR.
  - [x] BRCP0-EX3 — `packages/remote/src/server/trunk-v1.ts` and `packages/remote/tests/trunk-v1.test.ts`. Rationale: CI run 50687052705 failed `validate-remote` (`broker-hard-expiry-notice`) on a real timing race when `sweep()` starts async `revalidate()` just before `v1ExpiresAtMs` and the lookup finishes past the deadline before the timebox timer fires, emitting `err public-key-revoked` instead of `enrol.lifecycle hard-expired`. Impact: 4-line boundary guard in `revalidate()`'s `finish()` callback calling `enforceHardExpiry()` when `hardExpired || clock.now() >= config.v1ExpiresAtMs`, plus one unit test; `@sentropic/remote` is private so no version bump is needed. Rollback: revert the commit.
  - [x] BRCP0-EX4 — merge-brought paths from origin/main PR #1301 (`ci/publish-remote-image`, merge `c49cfd784`) and PR #1282 (`feat/gitlive-sloc`, merge `de1610ddb`): `.github/workflows/remote-candidate.yml` (deletion), `packages/remote/Makefile`, `packages/remote/deploy/README.md`, `packages/remote/scripts/publish-candidate.sh` (deletion), `packages/remote/tests/repository/ci-workflow.repo-test.ts`, `scripts/ci/ci-dag.test.mjs`, `scripts/ci/image-receipt.mjs`, `scripts/ci/public-image.mjs`, `scripts/ci/publish-remote-image.mjs`, `scripts/ci/publish-remote-image.test.mjs`, `scripts/ci/release-receipt.mjs`, `scripts/ci/release-receipt.test.mjs`. Rationale: Helium review M2 (FIX ROUND 5, binding) requires merging origin/main with a REAL resolution, never a parentage-only "ours" merge; these paths enter the branch exclusively through that merge commit and are main's own content, not Phase 0 edits. Impact: the branch carries main's remote image publishing jobs and receipt extensions unchanged; the only conflict resolutions are BRANCH.md (Phase 0 document kept) and `scripts/ci/ci-static.mk` (union of both test lists, `ci-merge-queue.test.mjs` stays deleted per the Round 4 owner order).  Extended 21/12 to cover the second origin/main merge (PR #1294 `feat/remote-workspace-catalogue`, merge `003531ac4`): api/src/app.ts, api/src/routes/remote-workspace-verify.ts, api/src/services/cluster-mesh/workspace-authority.ts, api/tests/unit/remote-workspace-*.test.ts, packages/remote/** (broker, catalogue, config, server, ui, tests incl. interop-gate/expected-failures.json), scripts/ci/ci-expected-results.mjs, scripts/ci/consumer-contracts.mjs (+test), scripts/ci/publishable-ci-wiring.test.mjs, scripts/ci/tested-tree.test.mjs. The consumer-contracts.mjs conflict was resolved keeping BOTH sides: #1294's `vars` parameter pass-through to selectConsumers AND this branch's merge-train heavyDeferred gating. Rollback: revert the merge commits.

## Feedback Loop
- [x] Dependency: PR #1295 (`ci/merge-queue-trigger`) MERGED to main on 20/12 (merge commit `c07303894`). origin/main merged into this branch (merge commit, never rebase/force); the Phase 0 BRANCH.md is kept, as in merge `766c4b4cb`. Lot 3 (ci.yml merge_group wiring of the computed affected set) can now build on the merged merge_group trigger.
- [x] Dependency: PR #1296 (`feat/cluster-mesh-workstation-core`) MERGED to main on 20/12 (merge commit `8606d4929`). origin/main merged into this branch (merge commit, never rebase/force); the Phase 0 BRANCH.md is kept. The merge brings the `validate-cluster-mesh` Node 22 import/test step (BRCM1-EX6), the `package-qualification-dag.test.mjs` update and the `package-lock.json` cluster-mesh 0.33.0 sync — all auto-merged cleanly into ci.yml without touching the computed-selection wiring; only BRANCH.md conflicted (both branches rewrote it) and was resolved by keeping the Phase 0 document. PR #1285 (consumer-contracts classifyFileArea) is still OPEN and NOT merged.
- [x] Dependency: PR #1285 (`feat/remote-enrollment-lifecycle`, consumer-contracts classifyFileArea) MERGED to main on 20/12 (merge commit `d5efeac48`). origin/main merged into this branch (merge commit, never rebase/force); the Phase 0 BRANCH.md is kept and #1285's rules are kept. `scripts/ci/consumer-contracts.mjs` auto-merged cleanly: #1285's classifyFileArea / private zero-edge package owning-validation rules coexist with our Q4 `MERGE_QUEUE_LANES` pull_request deferral. `scripts/ci/consumer-contracts.test.mjs` conflicted (both sides appended tests at the same location) and was resolved by keeping BOTH test blocks (our Q4 deferral test + their dedup and zero-edge tests).

## AI Flaky tests
- [x] None expected. CI-only change; the new test is a pure Node unit suite (node:test) over fixture workspaces.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: single branch, single capability (computed affected set), no sub-workstreams.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- No UI changes: no UAT. Qualification is the PR's own CI run plus the new unit suite.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `plan/BRANCH_TEMPLATE.md`.
  - [x] Confirm branch `ci/pressure-phase0` from origin/main; work in this clone.
  - [x] Read binding spec: dossier.json, MEASURE.md, q2/ANSWER-fr.md.
  - [x] Confirm command style: `make ... <vars> ENV=<env>` with `ENV` last.
  - [x] Confirm scope and guardrails; declare BRCP0-EX1.
  - [x] Check dependency PR #1295 status (OPEN, green, unmerged).

- [x] **Lot 1 — Computed affected-set script (Q2 core)**
  - [x] Workspace graph from root `package.json` workspaces + each workspace `package.json` (dependencies, devDependencies, peerDependencies, optionalDependencies); reverse transitive propagation from changed workspaces to consumers (`ci-affected-set-graph.mjs`).
  - [x] `package-lock.json` base..head diff: walks the lockfile's own dependency graph upwards from each changed entry to the workspaces consuming it (link entries canonicalized); root `overrides`/root `devDependencies` change => run all (`ci-affected-set-lockfile.mjs`).
  - [x] Shared tooling paths (Makefile, `.github/workflows/**`, `scripts/ci/**`, `docker-compose*.yml`, root configs) => run all; known non-workspace areas (apps/*, e2e, deploy, tools, scripts) reported as area tags; unknown paths => run all.
  - [x] Any computation error (missing base, unknown package, unreadable manifest, unparseable lock diff) => run all (fail closed).
  - [x] Newly added workspace discovered via `workspaces` glob alone, no ci.yml edit; its consumers are retested.
  - [x] Node/TS only, zero Python; no network; reads only files given as arguments.
  - [x] Lot gate: `node --test scripts/ci/ci-affected-set-*.test.mjs` green locally (nice -n 19, NODE_OPTIONS=--max-old-space-size=2048): 23/23 pass.
  - [x] Real-repo validation: 300 origin/main commits replayed — 242 narrow selections, 58 run-all (all legitimate shared-tooling/root-manifest changes), 0 computation errors, 0 unmapped lock entries; package-only changes always select themselves plus transitive consumers.

- [x] **Lot 2 — Unit tests with fixtures**
  - [x] Fixture: 4-level dependency chain (A <- B <- C <- D); change in A selects A, B, C, D (`ci-affected-set-graph.test.mjs`).
  - [x] Fixture: newly added workspace (present in head, absent in base) discovered via workspaces glob; consumers selected.
  - [x] Fixture: lockfile-only diff touching one workspace's `node_modules` entry selects that workspace and its consumers, not unrelated validators (`ci-affected-set-lockfile.test.mjs`).
  - [x] Fixture: transitive lockfile entry (declared in no manifest) attributed through the lockfile graph.
  - [x] Fixture: root `overrides` change => run all; workspaces-only root manifest change => not run all.
  - [x] Fixture: shared tooling path change => run all; known area tags; unknown path => run all.
  - [x] Fixture: computation error (missing base ref, unparseable JSON, unmapped lock entry) => run all.
  - [x] Fixture: unrelated docs-only change selects nothing (empty affected set, no global).
  - [x] Lot gate: full suite green under the same node invocation CI will use (23/23).

- [x] **Lot 2b — CI repair: consumer-contracts / ci-gate (run 50583062739)**
  - [x] Root cause: the PR touches `scripts/ci/**` (classified `toolchain` => `root-lock-toolchain` => selection `full`), which mandates the integration lanes; the head commit's `global` change-filter did not list the new `ci-affected-set*` scripts, so the live run selected only `manifest_guard` and the verifier failed closed on 9 unselected required consumers; ci-gate then failed closed on consumer-contracts.
  - [x] Fix: list the seven `scripts/ci/ci-affected-set*` files in the ci.yml `global` change-filter and update the `publishable-ci-wiring.test.mjs` expectation; verified locally by replaying the verifier with the failed run's context (reproduces the 9 problems) and with `global=true` (passes).
  - [x] Local gates: affected-set 23/23, publishable-manifests incl. wiring 162/162, consumer-contracts 25/25; `make scope-check` clean.
  - [ ] Q1 correction kept: no image build/scan/restore job removed or weakened; image jobs keep their current triggers.

- [x] **Lot 3 — ci.yml wiring (after PR #1295 merges)**
  - [x] Merge origin/main into this branch (merge commit) once #1295 is merged. Done 20/12: origin/main (`c07303894`, PR #1295 merged) merged in; Phase 0 BRANCH.md kept.
  - [x] `changes` job: run `scripts/ci/ci-affected-set.mjs` with base/head SHAs (pull_request and merge_group aware, reusing #1295 expressions); emit the same output keys the workflow consumes (`global`, `api`, `ui`, per-package lanes, `matched_filters`). Done: the dorny step keeps only the retained publish guards under the new id `publish_filters`; the computed step keeps the id `filter` (zero downstream renames, no fail-open risk in ci-gate's expected manifest) and passes dorny outputs through via `--passthrough-json`; `matched_filters` reads `steps.publish_filters.outputs.changes`.
  - [x] Keep required check names (`changes`, `enforce-package-bump`, `validate-publishable-manifests`, `ci-gate`, `scan / scan-commits`) reporting on pull_request AND merge_group.
  - [x] ci-gate stays fail closed: a skipped job counts as success only when the computed affected set excludes it explicitly (existing `evaluateExpected` selected/required semantics preserved).
  - [x] Static regression test asserting the fail-closed property and required-check presence on both events: `scripts/ci/ci-affected-set-wiring.test.mjs` (5 tests) asserts the required check names on pull_request AND merge_group, the evaluateExpected skip/missing semantics, the end-to-end gate verdict on the real workflow under both events (empty affected set excludes lane-gated jobs explicitly; a skipped test-e2e under full selection fails the gate), that every LANE_WORKSPACES key is emitted by the changes outputs from the computed `filter` step, and that the retired dorny step declares no computed lane. Wired into `make test-ci-static` (ci-static.mk) with all five affected-set suites.

- [x] **Lot 3b — Q4 heavy suites off pull_request (owner decision 19/12, dossier q-e2e-lourds)**
  - [x] ci.yml: `test-e2e`, `e2e-vscode`, `smoke-idp-screens` and `test-api-ai` get the `github.event_name != 'pull_request' &&` prefix — they leave ordinary PR runs and keep guarding merge_group and main pushes when app code is affected. The expected manifest is event-aware (`CI_SELECTION_CONTEXT.event` → `workflowExpected`), so on pull_request these jobs are explicitly excluded (selected: false) and ci-gate stays green; on merge_group they stay required.
  - [x] `scripts/ci/consumer-contracts.mjs`: `verifyDispatch` defers the named `MERGE_QUEUE_LANES` (test-e2e, e2e-vscode, smoke-idp-screens) on pull_request only — the workflow deselects them by event there; merge_group and push runs of the same verifier still require them at full strength. New test asserts the deferral on pull_request and the full-strength requirement on merge_group/push, including fail-closed omission rejection on every event.
  - [x] New `.github/workflows/ci-ai-daily.yml`: scheduled daily (cron 23 5 * * *) + workflow_dispatch, runs the 3 test-api-ai shards on main with the registry-pulled toolbox (pull-only GHCR login, fail closed on registry miss), the deterministic provider receipt and artifact retention — the Q4 daily control for AI-dependent tests.
  - [x] Test updates: ci-expected-results.test.mjs (PR selects API gates, merge_group/push select the heavy gates; missing-member proofs use test-api-unit-integration, still selected on PRs), publishable-ci-wiring.test.mjs (unknown-kind fail-closed names a still-required lane on pull_request and test-e2e on merge_group), ci-affected-set-wiring.test.mjs (end-to-end gate proof is event-aware: test-ui on pull_request, test-e2e on merge_group), resolve-api-image/resolve-e2e-image tests (replay the computed selection via lanesForFiles instead of the retired dorny blocks — broken since Lot 3, fixed here).
  - [x] Safety verified: the tested-tree shortcut only ever applies to main pushes (`assessTestedTree` requires event push + ref refs/heads/main) and requires every dropped row to have conclusion success in the PR run — a Q4-skipped heavy suite yields coverage-gap → complete run on the main push; publish-api-image/publish-ui-image gates are main-push only and unchanged. Q1 correction kept: no image build/scan/restore job removed or weakened.
  - [x] Measured effect (ci-capacity-policy): pull_request per-run DAG demand drops 95 → 83 slots; dossier Q4 net saving 4 089 min/week.

- [x] **Lot 4 — Final validation**
  - [x] Run the new unit suite through the repo's make target pattern (nice -n 19, <=2 workers, NODE_OPTIONS=--max-old-space-size=2048, ENV=test-ci-p0). Done 20/12: all 51 scripts/ci/*.test.mjs suites run locally — 689/690 pass; the single failure (api-unit-shards-cli.test.mjs) requires UNIT_VITEST_TOOL_DIR from the CI Docker image and fails identically on the clean base (pre-existing environment limitation, not a regression). publishable-manifests default SCOPE 163/163; both guard scripts PASS; ci-capacity-policy PASS (pull_request demand 95 → 83 slots after Q4); make scope-check PASS before every commit.
  - [x] `make scope-check` before every commit.
  - [ ] Open ONE wide ready PR (not draft) with BRANCH.md as body; drive to merge-ready; do NOT merge; do NOT change repository settings. PR #1297 already open; this branch updates it.

- [x] **FIX ROUND 3 — conductor merge train (20/12, binding; conductor architecture call within the owner's decisions)**
  - [x] Context: the GitHub merge queue DOES NOT EXIST on this repo (user-owned repo: the ruleset merge_queue rule was refused 422), so `merge_group` never fires. As committed at 99e0c07a1 the heavy suites moved off pull_request would never run before merge. Owner: « File de fusion : peux tu gerer a ton niveau ? » / « Oui, lance le train » — the conductor runs a serial merge train and adds the `merge-train` label when the train reaches a PR.
  - [x] ci.yml: `on.pull_request.types: [opened, synchronize, reopened, labeled]` — `labeled` re-triggers the run when the conductor adds the label. `merge_group` stays declared for a future org move.
  - [x] ci.yml `changes` job: new `merge_train` output from a dedicated step (`contains(github.event.pull_request.labels.*.name, 'merge-train')` on pull_request only, empty on every other event) and injected into `CI_SELECTION_CONTEXT.changes.merge_train` so the expected manifest evaluates exactly what the jobs see.
  - [x] ci.yml heavy suites (`test-e2e`, `e2e-vscode`, `smoke-idp-screens`, `test-api-ai`): condition becomes `(github.event_name != 'pull_request' || needs.changes.outputs.merge_train == 'true') && ...` — they run on a PR only under the `merge-train` label; without the label the PR runs the light computed selection only. merge_group and push paths unchanged. Q1 correction kept: no image build/scan/restore job removed or weakened.
  - [x] ci-gate: with the label present the heavy suites are selected and the expected-results verdict requires them green (a skip or missing member fails the gate); without the label a new step reports clearly (step summary + `::notice`, never silently, never failing) that the heavy suites are pending the conductor's merge train. Required check names unchanged.
  - [x] `scripts/ci/consumer-contracts.mjs`: the `MERGE_QUEUE_LANES` pull_request deferral now applies only when `changes.merge_train != 'true'`; a labeled PR requires the heavy lanes at full strength, merge_group/push unchanged.
  - [x] `scripts/ci/ci-expected-results.mjs --capacity-policy`: `merge_train` pinned 'false' in the base scenario and a new `pull_request_merge_train` scenario measured separately.
  - [x] New `scripts/ci/ci-merge-train.test.mjs` (wired into `make test-ci-static`): label present → heavy selected + gate requires them (skip/missing fails); label absent → light only + gate notice present and non-failing; merge_group unchanged whatever the label output; fail-closed unknown areas still select the full set. Existing suites updated: ci-expected-results.test.mjs, consumer-contracts.test.mjs, publishable-ci-wiring.test.mjs, ci-affected-set-wiring.test.mjs.
  - [x] Local verification 20/12 (nice -n 19, ENV=test-ci-p0): test-ci-static 65/65, test-ci-expected-results 30/30, test-ci-consumer-contracts 28/28, test-publishable-manifests 163/163, test-ghcr-config-identity 86/86, test-ci-run-metrics 37/37, test-ci-tested-tree 11/11, test-ci-dag 10/10, test-ci-unit-graph 7/7, test-ci-performance-report 8/8, check-ci-version-filters PASS, check-ci-ai-filters PASS, ci-capacity-policy PASS.
  - [x] Measured effect (ci-capacity-policy): light pull_request per-run DAG demand 83 slots (95 before Phase 0); merge-train labeled pull_request 94 slots; push 95. The daily AI-dependent run stays in `.github/workflows/ci-ai-daily.yml` (unchanged).

- [x] **Merge origin/main 20/12 (PR #1222 pages-pr03-m1-relocation, c5d109b61)**
  - [x] ci.yml conflict resolved keeping the computed affected set (main still had the retired hand-written dorny lane filters); the Phase 0 BRANCH.md is kept.
  - [x] Ported main's new `pages` lane into the computed set: `LANE_WORKSPACES.pages = 'packages/pages'` (ci-affected-set-lanes.mjs), `pages` changes output, the `validate-pages` job (gates on `pages`/`global`), and `validate-pages` in the ci-gate and ci-capacity-receipts needs. `scripts/ci/consumer-boundaries.json` already carried the pages component from main.
  - [x] Main's `scheduler`/`workers` outputs reference undefined dorny filters and are consumed by no job: not ported (inert on main).
  - [x] Re-verified locally after the merge: test-ci-static 65/65, test-ci-expected-results 30/30, test-ci-consumer-contracts 28/28, test-publishable-manifests 163/163, test-ghcr-config-identity 86/86, test-ci-run-metrics 37/37, test-ci-tested-tree 11/11, test-ci-dag 10/10, test-ci-unit-graph 7/7, both guard scripts PASS, ci-capacity-policy PASS (light PR 84, merge-train PR 95, push 96 slots — +1 vs before the merge from the new validate-pages job).
  - [ ] Known pre-existing flake (outside this branch's scope): `packages/cluster-mesh` comments Postgres tests (`comments-long-history.spec.ts`, `comments-export.spec.ts`) intermittently exceed the default 5000 ms vitest timeout under load — reproduced locally on a tree identical to origin/main for `packages/cluster-mesh/**`. First CI execution of the lane since the tests were added (main pushes skipped the lane). Belongs to the cluster-mesh package owner.

- [x] **FIX ROUND 4 — remove PR #1295 merge queue and fix validate-remote expiry race (20/12)**
  - [x] Remove everything PR #1295 (`c07303894`) added for the GitHub merge queue: `merge_group` trigger/expressions in `.github/workflows/ci.yml`, `scripts/ci/ci-merge-queue.test.mjs`, and its wiring in `ci-static.mk`, `publishable-manifests*`, `ci-expected-results.test.mjs`, `ci-performance-report.test.mjs`, `publishable-ci-wiring.test.mjs`, `consumer-contracts*`, `ci-affected-set-wiring.test.mjs`, `ci-merge-train.test.mjs`, and `ci-ai-daily.yml`.
  - [x] Fix `validate-remote` `broker-hard-expiry-notice` race in `packages/remote/src/server/trunk-v1.ts` with regression test in `packages/remote/tests/trunk-v1.test.ts` (BRCP0-EX3).
  - [x] Local verification green: test-ci-static 56/56, test-ci-expected-results 30/30, test-ci-consumer-contracts 28/28, test-publishable-manifests 162/162, test-ci-performance-report 8/8, test-ci-dag 10/10, test-ci-unit-graph 7/7, test-ci-tested-tree 11/11, test-ghcr-config-identity 86/86, check-ci-version-filters PASS, check-ci-ai-filters PASS, ci-capacity-policy PASS, typecheck-remote PASS, test-remote 525/525 (40 skipped requiring DB).
  - [x] Push once and confirm CI fully green. Done 21/12: head 22f0bb38b, run 50704084308 attempt 2 SUCCESS (attempt 1 hit a pre-existing cluster-mesh-migration Postgres isolation flake in test-api-unit-integration endpoints shard 7 — N-A-from-empty requires empty cluster mesh control tables — unrelated to this branch; re-run of the failed jobs passed). PR #1297 MERGEABLE/CLEAN, 99 SUCCESS + 38 SKIPPED (deferred heavy suites + publish jobs on the light unlabeled PR path), no-co-author-trailer workflow SUCCESS.

- [x] **FIX ROUND 5 — Helium review CHANGES REQUESTED at b10fb6d74 (20/12, binding)**
  - [x] B1: restore SHA pinning on all `actions/checkout` and `docker/setup-buildx-action` steps in `.github/workflows/ci.yml` (parentage-only merges `f21b35f951`/`353408c4c` had reverted 125 pins to mutable tags); match origin/main exactly (`actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6`, `docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069 # v4`). The one pre-existing unpinned buildx on main (`decision-offline` job) is pinned too — strictly safer.
  - [x] B2: a workspace that maps to no validation lane and whose own transitive consumers reach no lane-mapped workspace selects `global` (fail safe). Covers the 13 `packages/mcp-connector-*` (validation: null, zero consumers) and the uninventoried `packages/mcp-connector-github`; `mcp-connector-google`/`ubo-contracts` keep the narrow api selection through their consumer. Check is per workspace over `report.consumers`, so an unrelated mapped change in the same PR cannot mask it. Regression test in `ci-affected-set-lanes.test.mjs`.
  - [x] B3: `LANE_EDGES['apps/llm-gateway'] = ['api', 'llm_gateway']` — gateway host changes now run `validate-llm-gateway` (test-llm-gateway-process). Regression test asserts both lanes.
  - [x] B4: `.md` ignoring anchored to documentation locations (docs/, plan/, rules/, spec/, track/, .track/, tmp/, .tmp/, agent-rules dotfile trees, root-level) plus documentation basenames (README.md, CHANGELOG.md...) OUTSIDE code directories (src/, skills/, tests/, fixtures/, e2e/). Runtime/test Markdown (SKILL.md bundles, e2e fixtures, golden READMEs under tests/) is never ignored. Regression tests in `ci-affected-set-graph.test.mjs`.
  - [x] M1: `git diff --name-only --no-renames` in `computeReport` — a rename reports both old and new paths, so moving a file out of a workspace still selects it and its dependants. Regression test in `ci-affected-set-git.test.mjs` (real git fixture rename).
  - [x] M2: merge origin/main (`c49cfd784`, PR #1301 publish-remote-image + #1282) with a REAL resolution: BRANCH.md kept (Phase 0 document), `ci-static.mk` union (our affected-set suites + main's `publish-remote-image.test.mjs`; `ci-merge-queue.test.mjs` stays deleted per the Round 4 owner order), ci.yml auto-merge verified to keep the computed selection, the merge-train gating and main's publish-remote-image job. No parentage-only "ours" merge.
  - [x] Minor: `affected_set_error` now surfaces a fail-closed report's reason instead of an empty string; the `!base` CLI path builds fail-closed outputs directly instead of computing a HEAD..HEAD diff to overwrite it.
  - [x] Review item 6 (split `b10fb6d74` trunk-v1.ts fix into its own PR): not done — history rewrite is forbidden on this branch and the fix is already pushed as BRCP0-EX3 with rationale/impact/rollback documented; coupled rollback accepted and recorded here. The optional preAuth+admit() test gap is noted for the remote package owner.
  - [x] Local verification: all scripts/ci suites green (288 tests across 19 suites), both guard scripts PASS.
  - [ ] Push once and confirm CI fully green.
