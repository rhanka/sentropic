# fix(cluster-mesh): restore lost Codex hooks and Vibe update help texts in modal detectors

## Objective
- [x] Restore the two user-facing help texts that the cluster-mesh modal detectors lost compared with the old h2a code (h2a request « 0 nouveau code spécifique h2a. Tout est cluster mesh »): `cli-hooks-review-required` must again include the Codex option « 3. Continue without trusting (hooks won't run) » and « (persistence not verified) », and the Vibe `cli-update-modal-blocking` hint must again include the runnable command `vibe update`, the env var `VIBE_ENABLE_UPDATE_CHECKS=false`, and `enable_update_checks = false`. Source of truth: `/home/antoinefa/src/h2a/tmp/h-cond/REVIEW-1229-r4-helium.md` section (2) table and the old h2a code `packages/h2a-runtime/src/onboarding-core.ts:375` and `:431-432` (h2a origin/main). Detector codes and reasons stay unchanged (no contract change).

## Scope / Guardrails
- [ ] Scope limited to `packages/cluster-mesh/**`, `BRANCH.md`, and lockfiles (`package-lock.json`, `api/package-lock.json` via `make lock-root` / `make lock-api`, and the packaging fixture refresh).
- [ ] Make-only workflow, Docker-first, zero Python, no direct npm on host.
- [ ] `ENV=test-cm-modal-hints` as the LAST argument in every make command; never `ENV=dev`; never `make clean-all`.
- [ ] Selective `git add` (never `git add .`), `make commit MSG="..."` single line, no trailers, ≤150 lines per commit, `make scope-check` before every commit.
- [ ] KNOWN TRAP: `make refresh-lazy-package-lock` must not rewrite `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json` `@sentropic/contracts` "resolved" to `file:../sentropic-contracts-0.3.2.tgz` — it must stay `https://registry.npmjs.org/@sentropic/contracts/-/contracts-0.3.2.tgz` exactly as on origin/main.
- [ ] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/**`
  - `package-lock.json` (lockfile churn excepted from the 150-line ceiling)
  - `api/package-lock.json` (lockfile churn excepted)
  - Merge-brought from `origin/main` (BRCM-EX1 + BRCM-EX2 + BRCM-EX3 + BRCM-EX4, origin/main syncs 21/12): `.github/workflows/**`, `scripts/ci/**`, `scripts/check-ci-ai-filters.sh`, `scripts/check-ci-version-filters.sh`, `scripts/test-api-image-canonical.sh`, `scripts/test-artifact-content-image.sh`, `scripts/remote-scope-count.mjs`, `scripts/remote-scope-count.test.mjs`, `scripts/remote-scope-exceptions.json`, `scripts/remote-scope-manifest.json`, `packages/remote/**`, `packages/contracts/**`, `packages/connector-host/**`, `packages/skills/**`, `Makefile` (BRCM-EX4 only — main's own publish-target additions from PR #1305, merge-brought, not branch-authored)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`
- **Exception process**:
  - [x] **BRCM-EX1** (origin/main sync, 21/12 ~12:55) — main merged PR #1297 (ci/pressure-phase0) plus #1294/#1301/#1282 integrations after this branch was cut from `59117a53c`, making PR #1306 CONFLICTING. Merged `origin/main` (`4b822b538`) into the branch; the only content conflict was `BRANCH.md` (resolved keeping this branch's plan). The merge brings in main's own files outside the declared scope: `.github/workflows/ci.yml`, `.github/workflows/ci-ai-daily.yml`, `scripts/ci/**`, `scripts/check-ci-ai-filters.sh`, `scripts/check-ci-version-filters.sh`, `scripts/test-api-image-canonical.sh`, `scripts/test-artifact-content-image.sh`, `packages/remote/**`. Main did not touch any file this branch changed. Impact: merge commit only. Rollback: revert the merge commit.
  - [x] **BRCM-EX2** (origin/main sync, 21/12 ~13:35) — PR #1300 (feat/cluster-mesh-remote-cm2, cluster-mesh **0.37.0**, +13906 lines in cluster-mesh alone) merged on main while the first CI run was in flight, making the PR CONFLICTING again. Merged `origin/main` (`e38adbf3c`). Conflicts resolved in the version-ripple files only: took main's 0.37.0 content, then re-bumped to **0.37.1**. `modal-detectors.ts` and `modal-detectors-hints.spec.ts` did NOT conflict — PR #1300 did not touch them. CHANGELOG: main's 0.37.0 entry kept, our entry re-numbered above it. Lockfiles regenerated; the contracts-URL trap fired and was fixed back to the registry URL. Impact: merge commit + version re-bump. Rollback: revert the merge commit.
  - [x] **BRCM-EX3** (origin/main sync, 21/12 ~14:20) — PR #1209 (feat/pages-pr02-namespace, cluster-mesh **0.41.0**) merged on main while the second CI run was in flight, making the PR CONFLICTING a third time. Merged `origin/main` (`6ba2fde57`). Same conflict set as BRCM-EX2 (version-ripple files only); resolved by taking main's 0.41.0 content then re-bumping to **0.41.1** (next free patch above main's 0.41.0; no open PR uses it — verified against all open PRs). `modal-detectors.ts` and `modal-detectors-hints.spec.ts` did NOT conflict again; hint restorations verified intact post-merge. CHANGELOG: main's 0.41.0 entry kept, our entry re-numbered to 0.41.1 above it with the full version history. Note: PR #1209 also bumped `@sentropic/contracts` to 0.3.3 in the fixture — the refresh trap fired on the 0.3.3 entry this time (both `resolved` AND `integrity` rewritten to the local pack); both restored byte-identical to origin/main. Lockfiles regenerated; fixture lock diff vs origin/main is exactly the 3 version-ripple lines. Impact: merge commit + version re-bump. Rollback: revert the merge commit.
  - [x] **BRCM-EX4** (origin/main sync, 21/12 ~15:00) — PR #1305 (feat/lib-publish-blocked: publish connector-host and skills to npm) merged on main while the third CI run was pending, making the PR CONFLICTING a fourth time. Merged `origin/main` (`6c964c91f`). Only `BRANCH.md` conflicted (resolved keeping this branch's plan). Main's cluster-mesh version is unchanged at `0.41.0` and PR #1305 did not touch any cluster-mesh file — our **0.41.1** bump remains the next free patch, no re-bump needed. The merge brings in main's own files: `Makefile` (+79 lines: publish-connector-host / publish-skills targets — a normally-forbidden path, merge-brought from main, not branch-authored), `.github/workflows/ci.yml`, `packages/connector-host/**`, `packages/skills/**`, `scripts/ci/publishable-manifests.mjs`, `scripts/ci/ci-expected-results.test.mjs`, root/api lockfiles. Reason: PR must stay MERGEABLE; the alternative (leaving the PR CONFLICTING) blocks CI entirely. Impact: merge commit only; zero branch-authored change outside the declared scope. Rollback: revert the merge commit (but then the PR stays CONFLICTING).

## Feedback Loop
- None so far.

## AI Flaky tests
- [x] None expected from this branch. All new tests are deterministic (string assertions on detector hints, no runtime randomness, no AI path).
- [ ] **Pre-existing environmental flake (not caused by this branch)**: `tests/storage/sqlite-lanes.spec.ts > preserves the shared journal replay corpus` timed out at 5000ms on the first full run in this sandboxed container. Proven pre-existing: reproduced on base commit `59117a53c` with all branch changes reverted (same 1 failed / 7 passed). Proven non-systematic: the re-run of the full suite on the SAME commit passed with `sqlite-lanes.spec.ts` green in 685ms (338 files / 3396 tests passed, 0 failed). The spec imports only `src/storage/sqlite/**` and `./*-corpus.js`; zero connection to the changed files. Command: `make test-cluster-mesh ENV=test-cm-modal-hints`. Signature: `Error: Test timed out in 5000ms` at `sqlite-lanes.spec.ts:40`. Meets the flaky acceptance rule (at least one success on the same commit and same command); still requires explicit owner sign-off before merge.
- [ ] **Environmental timeout flakiness on the post-BRCM-EX3 tree (local sandbox only)**: after the third origin/main merge (PR #1209), full-suite local runs show intermittent `Test timed out in 5000ms` failures across a NON-DETERMINISTIC set of I/O-heavy specs (run A: 8 files incl. workspace-store-view, identity/custody-*, sqlite-k5b2; run B: 7 files incl. workspace-store, custody-uow, qualification-q0, sqlite-admission, sqlite-lanes, sqlite-transaction-port — mostly different specs each run). Evidence this is environmental resource contention, not a regression: (1) the post-BRCM-EX2 tree passed the full suite cleanly (353 files / 3505 tests, 0 failed); (2) the failing set changes between runs on the identical tree; (3) individual re-runs of "failing" specs pass in isolation (workspace-store-view.spec.ts: failed twice, then 16/16 passed on the same tree); (4) with `modal-detectors.ts` reverted to origin/main's version the same spec still failed then passed — the failures occur with or without our changes; (5) all failing specs import only `src/storage/**`, `src/workspace-store/**`, `src/identity/**` — zero connection to the changed files; (6) the host runs 47+ containers and the suite is SQLite-I/O-heavy, exceeding the 5000ms default timeout under contention. Also observed: two full-suite attempts aborted with `docker: Error response from daemon: guest did not connect within 10 s` (container start failure, transient). The authoritative gate is CI on GitHub runners (run 50813861194 was green on the BRCM-EX2 head: 66 success / 65 skipped / 0 failed). Requires owner sign-off per the flaky acceptance rule if CI also shows these.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** — single builder, single PR, single test cycle.
- Rationale: one small orthogonal fix on one package.

## UAT Management (in orchestration context)
- [x] Mono-branch: no UI surface; UAT is the package test suite plus CI. Cross-review on the PR.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify branch `fix/cluster-mesh-modal-help-texts` (`git branch --show-current`).
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `plan/BRANCH_TEMPLATE.md`, the h2a review (REVIEW-1229-r4-helium.md §2) and the old h2a hints (`onboarding-core.ts:375`, `:431-432` on h2a origin/main).
  - [x] Version allocation: originally main `0.36.0` → **0.36.1**; re-bumped to **0.37.1** after PR #1300 (0.37.0) merged (BRCM-EX2); re-bumped to **0.41.1** after PR #1209 (0.41.0) merged (BRCM-EX3) — next free patch above main's 0.41.0, no open PR uses it; npm published is 0.33.0.
  - [x] Environment: `ENV=test-cm-modal-hints`, `ENV` last in every make command.

- [x] **Lot 1 — RED tests** (commit 45dc30b1b)
  - [x] Add failing tests in `packages/cluster-mesh/tests/workstation/modal-detectors-hints.spec.ts` for the terminal modal detectors asserting `toContain("Continue without trusting")`, `toContain("persistence not verified")`, `toContain("vibe update")`, `toContain("VIBE_ENABLE_UPDATE_CHECKS=false")`, `toContain("enable_update_checks = false")`.
  - [x] Run scoped tests, confirm RED (3 failed).

- [x] **Lot 2 — GREEN fix** (commit 0ab3a8a20)
  - [x] Restore the two hints in `packages/cluster-mesh/src/workstation/terminal/modal-detectors.ts` exactly as the old h2a texts (codes and reasons unchanged). Note: the "does not answer this modal" notice is attributed to `cluster-mesh` (not `h2a`) since this text ships in the generic package (owner rule « 0 nouveau code spécifique h2a »).
  - [x] Run scoped tests, confirm GREEN (3 passed).

- [x] **Lot 3 — Version bump + release mechanics** (commits 18d9e4786, a486f8390)
  - [x] Bump `packages/cluster-mesh/package.json` to `0.41.1` (patch, bugfix; version history 0.36.1 → 0.37.1 → 0.41.1 across three origin/main syncs — see BRCM-EX1/2/3) + CHANGELOG entry.
  - [x] Version ripple: `src/memory/host-entry.ts` publisher packageVersion, `tests/workstation/package-surface.spec.ts` version assertion, `tests/packaging/fixtures/selected/package.json` + `package-lock.json` tgz filename/version lines.
  - [x] Regenerate lockfiles: `make lock-root`, `make lock-api`, `make -f packages/cluster-mesh/packaging.mk refresh-lazy-package-lock` (required building sibling dists first: contracts, mcp-platform, artifacts, auth-ui, llm-mesh, llm-gateway, comments). KNOWN TRAP fired and fixed: the refresh rewrote `@sentropic/contracts` "resolved" to `file:../sentropic-contracts-0.3.2.tgz`; restored to `https://registry.npmjs.org/@sentropic/contracts/-/contracts-0.3.2.tgz` exactly as on origin/main (precedent a88c23fa4).

- [x] **Lot 4 — Final validation and PR**
  - [x] `make typecheck-cluster-mesh` exit 0, `make lint-cluster-mesh` exit 0, `make build-cluster-mesh` exit 0 under `ENV=test-cm-modal-hints`.
  - [x] `make test-cluster-mesh` full suite green on re-run: 338 files / 3396 tests passed, 0 failed (first run had one pre-existing environmental flake, see AI Flaky tests).
  - [x] `make scope-check` PASS C2 before each commit; atomic commits ≤150 lines (45dc30b1b, 0ab3a8a20, 18d9e4786, a486f8390).
  - [ ] Push branch, open PR to main titled "fix(cluster-mesh): restore lost Codex hooks and Vibe update help texts in modal detectors" with a body linking the h2a request. Do NOT merge.
  - [ ] Report PR number, head, version, CI state.
  - [ ] Cleanup: `make down ENV=test-cm-modal-hints`, `make clean-node-modules ENV=test-cm-modal-hints`.
