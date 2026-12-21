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
  - Merge-brought from `origin/main` (BRCM-EX1 + BRCM-EX2, origin/main syncs 21/12): `.github/workflows/**`, `scripts/ci/**`, `scripts/check-ci-ai-filters.sh`, `scripts/check-ci-version-filters.sh`, `scripts/test-api-image-canonical.sh`, `scripts/test-artifact-content-image.sh`, `scripts/remote-scope-count.mjs`, `scripts/remote-scope-count.test.mjs`, `scripts/remote-scope-exceptions.json`, `scripts/remote-scope-manifest.json`, `packages/remote/**`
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
  - [x] **BRCM-EX2** (origin/main sync, 21/12 ~13:35) — PR #1300 (feat/cluster-mesh-remote-cm2, cluster-mesh **0.37.0**, +13906 lines in cluster-mesh alone) merged on main while the first CI run was in flight, making the PR CONFLICTING again. Merged `origin/main` (`e38adbf3c`). Conflicts resolved in the version-ripple files only (package.json, host-entry.ts, package-surface.spec.ts, fixture package.json + package-lock.json, CHANGELOG.md, root/api lockfiles, BRANCH.md): took main's 0.37.0 content for all of them, then re-bumped to **0.37.1** (next free patch above main's 0.37.0; 0.39.0 #1293 and 0.40.0 #1304 are taken by open PRs). `modal-detectors.ts` and `modal-detectors-hints.spec.ts` did NOT conflict — PR #1300 did not touch them; our hint restorations verified intact post-merge. CHANGELOG: main's 0.37.0 entry kept, our entry re-numbered to 0.37.1 above it. Lockfiles regenerated (`make lock-root`, `make lock-api`, packaging fixture refresh); the contracts-URL trap fired again on the refresh and was fixed back to the registry URL (verified byte-identical to origin/main). The merge also brings in PR #1300's new cluster-mesh files (workstation/auth/**, consent/**, link, run-proof, runner, etc.) — all main's changes under `packages/cluster-mesh/**` which is already an allowed path. Impact: merge commit + version re-bump; no branch-authored change outside the declared scope. Rollback: revert the merge commit.

## Feedback Loop
- None so far.

## AI Flaky tests
- [x] None expected from this branch. All new tests are deterministic (string assertions on detector hints, no runtime randomness, no AI path).
- [ ] **Pre-existing environmental flake (not caused by this branch)**: `tests/storage/sqlite-lanes.spec.ts > preserves the shared journal replay corpus` timed out at 5000ms on the first full run in this sandboxed container. Proven pre-existing: reproduced on base commit `59117a53c` with all branch changes reverted (same 1 failed / 7 passed). Proven non-systematic: the re-run of the full suite on the SAME commit passed with `sqlite-lanes.spec.ts` green in 685ms (338 files / 3396 tests passed, 0 failed). The spec imports only `src/storage/sqlite/**` and `./*-corpus.js`; zero connection to the changed files. Command: `make test-cluster-mesh ENV=test-cm-modal-hints`. Signature: `Error: Test timed out in 5000ms` at `sqlite-lanes.spec.ts:40`. Meets the flaky acceptance rule (at least one success on the same commit and same command); still requires explicit owner sign-off before merge.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** — single builder, single PR, single test cycle.
- Rationale: one small orthogonal fix on one package.

## UAT Management (in orchestration context)
- [x] Mono-branch: no UI surface; UAT is the package test suite plus CI. Cross-review on the PR.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify branch `fix/cluster-mesh-modal-help-texts` (`git branch --show-current`).
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `plan/BRANCH_TEMPLATE.md`, the h2a review (REVIEW-1229-r4-helium.md §2) and the old h2a hints (`onboarding-core.ts:375`, `:431-432` on h2a origin/main).
  - [x] Version allocation: originally main `0.36.0` → **0.36.1**; after PR #1300 (0.37.0) merged on main mid-flight, re-bumped to **0.37.1** (next free patch above main's 0.37.0; 0.39.0 #1293, 0.40.0 #1304 taken by open PRs; npm published is 0.33.0). See BRCM-EX2.
  - [x] Environment: `ENV=test-cm-modal-hints`, `ENV` last in every make command.

- [x] **Lot 1 — RED tests** (commit 45dc30b1b)
  - [x] Add failing tests in `packages/cluster-mesh/tests/workstation/modal-detectors-hints.spec.ts` for the terminal modal detectors asserting `toContain("Continue without trusting")`, `toContain("persistence not verified")`, `toContain("vibe update")`, `toContain("VIBE_ENABLE_UPDATE_CHECKS=false")`, `toContain("enable_update_checks = false")`.
  - [x] Run scoped tests, confirm RED (3 failed).

- [x] **Lot 2 — GREEN fix** (commit 0ab3a8a20)
  - [x] Restore the two hints in `packages/cluster-mesh/src/workstation/terminal/modal-detectors.ts` exactly as the old h2a texts (codes and reasons unchanged). Note: the "does not answer this modal" notice is attributed to `cluster-mesh` (not `h2a`) since this text ships in the generic package (owner rule « 0 nouveau code spécifique h2a »).
  - [x] Run scoped tests, confirm GREEN (3 passed).

- [x] **Lot 3 — Version bump + release mechanics** (commits 18d9e4786, a486f8390)
  - [x] Bump `packages/cluster-mesh/package.json` to `0.37.1` (patch, bugfix; originally 0.36.1, re-bumped after the PR #1300 merge — see BRCM-EX2) + CHANGELOG entry.
  - [x] Version ripple: `src/memory/host-entry.ts` publisher packageVersion, `tests/workstation/package-surface.spec.ts` version assertion, `tests/packaging/fixtures/selected/package.json` + `package-lock.json` tgz filename/version lines.
  - [x] Regenerate lockfiles: `make lock-root`, `make lock-api`, `make -f packages/cluster-mesh/packaging.mk refresh-lazy-package-lock` (required building sibling dists first: contracts, mcp-platform, artifacts, auth-ui, llm-mesh, llm-gateway, comments). KNOWN TRAP fired and fixed: the refresh rewrote `@sentropic/contracts` "resolved" to `file:../sentropic-contracts-0.3.2.tgz`; restored to `https://registry.npmjs.org/@sentropic/contracts/-/contracts-0.3.2.tgz` exactly as on origin/main (precedent a88c23fa4).

- [x] **Lot 4 — Final validation and PR**
  - [x] `make typecheck-cluster-mesh` exit 0, `make lint-cluster-mesh` exit 0, `make build-cluster-mesh` exit 0 under `ENV=test-cm-modal-hints`.
  - [x] `make test-cluster-mesh` full suite green on re-run: 338 files / 3396 tests passed, 0 failed (first run had one pre-existing environmental flake, see AI Flaky tests).
  - [x] `make scope-check` PASS C2 before each commit; atomic commits ≤150 lines (45dc30b1b, 0ab3a8a20, 18d9e4786, a486f8390).
  - [ ] Push branch, open PR to main titled "fix(cluster-mesh): restore lost Codex hooks and Vibe update help texts in modal detectors" with a body linking the h2a request. Do NOT merge.
  - [ ] Report PR number, head, version, CI state.
  - [ ] Cleanup: `make down ENV=test-cm-modal-hints`, `make clean-node-modules ENV=test-cm-modal-hints`.
