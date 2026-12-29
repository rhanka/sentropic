# Feature: Remove the former name everywhere (rename to Engram)

## Objective
- [x] Rename every remaining occurrence of the former name to Engram in contents, file names and folder names, with no alias and no compatibility layer.
- [x] Keep the @sentropic/engram 0.36.0 domain and digest contract out of the tree until a new Engram release renames its domains; prepare it as a separate patch.

## Scope / Guardrails
- [x] Scope limited to the Allowed Paths below, in worktree `tmp/conductor-perf` on branches `chore/engram-name` and `chore/engram-name-2`.
- [x] No migration in `api/drizzle/*.sql`.
- [x] Make-only workflow, no direct Docker commands.
- [x] Root workspace `~/src/sentropic` reserved for user dev/UAT (`ENV=dev`) and left untouched except the report under `.tmp/engram-name/`.
- [x] Branch development in isolated worktree `tmp/conductor-perf`.
- [x] Automated test campaigns on `ENV=test-engram-name`, never on `ENV=dev`.
- [x] In every `make` command, `ENV=test-engram-name` passed as the last argument.
- [x] All new text in English.
- [x] No commit, no push, no publication, no history rewrite in this lot.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `.engram/**`
  - [x] `.engramignore`
  - [x] `.gitignore`
  - [x] `.dockerignore`
  - [x] `PLAN.md`
  - [x] `track/TRACK.md`
  - [x] `package-lock.json`
  - [x] `api/package-lock.json`
  - [x] `BRANCH.md`
  - [x] `docs/comments-annotations/evidence/storage-alignment.md`
  - [x] `docs/governance/kit/**`
  - [x] `docs/governance/study.md`
  - [x] `docs/governance/*` (lot 5)
  - [x] `docs/governance/validation/**` (lot 5)
  - [x] `docs/baselines/app-cm-w0/**` (lot 5)
  - [x] `docs/comments-annotations/evidence/**` (lot 5)
  - [x] `docs/specs/decisions/cluster-mesh-r8/synthesis-r7.md` (lot 5)
  - [x] `packages/artifacts/probe/HARDENING_QUALIFICATION.md` (lot 5)
  - [x] `scripts/ci/tool-locks.json` (lot 5)
  - [x] `scripts/ci/publishable-ci-wiring.test.mjs` (lot 5 pin)
  - [x] `scripts/ci/ci-lockfile-installs.test.mjs` (lot 5 pin)
  - [x] `tools/engram-e11/**` (lot 5)
  - [x] `tools/memory-mcp-l5/**` (lot 5)
  - [x] `packages/cluster-mesh/**`
  - [x] `packages/cited-source-viewer/**`
  - [x] `packages/remote/package.json`
  - [x] `plan/**`
  - [x] `scripts/ci/ci-affected-set-graph.mjs`
  - [x] `spec/**`
  - [x] `tools/engram-e11/inputs/review-r3.md`
  - [x] `tools/memory-mcp-l5/tests/fixture-provenance.test.mjs`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `.track/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `.github/workflows/**`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop.

## Feedback Loop
- [x] BR01-EX1: `plan/34-BRANCH_feat-engram-fusion.md` renamed from its former name (file name only, content renamed like every plan file); impact: internal plan pointer only; rollback: rename back.
- [x] BR02-EX1: `Makefile` peer-tool specs and the `lock-engram-038-catalog` and `lock-engram-038-direct` recipes (formerly the two `lock-engram-036` ones); reason: the 0.38.0 pin moves `CLUSTER_MESH_PEER_TOOLS` and the qualification `PEERS` tuple; impact: cold-workspace installs resolve `@sentropic/engram@0.38.0` from the renewed tool locks; rollback: restore the 0.36.0 strings and recipe name.
- [x] BR02-EX2: `.github/workflows/ci.yml` qualification `PEERS` tuples and `scripts/ci/publishable-ci-wiring.test.mjs` / `scripts/ci/ci-lockfile-installs.test.mjs` expectations; reason: the peer tuples must by construction equal the Makefile tuple and the pinned Engram version; impact: CI wiring guards follow the pin; rollback: restore the 0.36.0 tuples and expectations.

## AI Flaky tests
- [x] No model call in this branch.
- [x] Never amend tests with additive timeouts.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [x] Rationale: one mechanical rename over one tree, single final test cycle.

## UAT Management (in orchestration context)
- [x] **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- [x] No UI surface changes beyond comments in the cited-source viewer; no UAT checkpoint.

## Plan / Todo (lot-based)
- [ ] **Lot 0 — Baseline and constraints**
  - [x] Read `rules/MASTER.md` and the owner order (phase 1).
  - [x] Confirm worktree `tmp/conductor-perf` on branches `chore/engram-name` and `chore/engram-name-2`.
  - [x] Inventory every tracked occurrence, file name and folder name.
  - [x] List `.track/**` mentions and leave them untouched.
  - [x] List collisions (target paths, pairs of old and new name, duplicate phrases) and settle each one.
  - [x] Determine from @sentropic/engram 0.36.0 files that its memory domain names are unchanged.
  - [x] Confirm scope and guardrails.
- [ ] **Lot 1 — Generated folder and root configuration rename**
  - [x] `git mv` the generated folder to `.engram/` and its ignore file to `.engramignore`.
  - [x] Rename contents of the non-cache generated files.
  - [x] Rename the root ignore files and the CI affected-set exclusion.
- [ ] **Lot 2 — Cluster-mesh rename and release 0.55.9**
  - [x] Rename comments and the vendored contracts file in the h2a memory runtime.
  - [x] Bump `packages/cluster-mesh/package.json` from 0.55.8 to 0.55.9.
  - [x] Add the one-line `## 0.55.9` changelog entry.
  - [x] Update every place that repeats 0.55.8 and the lockfile version lines.
- [ ] **Lot 3 — Cited-source-viewer rename and release 0.2.2**
  - [x] Rename contents in sources, tests, README and manifest description.
  - [x] Retarget the purity patterns from the former name to Engram.
  - [x] Bump `packages/cited-source-viewer/package.json` from 0.2.1 to 0.2.2 with changelog entry.
  - [x] Update the root lockfile version line.
- [ ] **Lot 4 — Documents, plans and specs rename**
  - [x] Rename `PLAN.md`, `track/TRACK.md`, plan files and spec files.
  - [x] Rename governance kit sources, the governance study and the storage alignment evidence.
  - [x] Rename the engram-e11 review input and the memory-mcp-l5 provenance test string.
- [ ] **Lot 5 — Contract group and sealed records (second pull request)**
  - [x] Prepare `contract-group.patch` with regenerated digests for the domain/digest contract files.
  - [x] Apply it, convert the sealed records and link each former digest to the new one in `spec/evidence/engram-rename/DIGEST-MAP.md`.
  - [x] Declaration hash updated in the three named places (point 2)
  - [x] Five shortened former digests replaced (point 6)
  - [x] Twelve rows and paragraph added to `spec/evidence/engram-rename/DIGEST-MAP.md` (point 7)
  - [x] Last two sentences added to `C6-FREEZE.md` (point 7)
  - [x] Three supersession texts corrected in `tools/engram-e11` (point 7)
  - [x] Owner authorization parenthesis added in `p3-handoff.md` and `p3-validation.md`
  - [x] History-rewrite commit-id note added to `spec/evidence/engram-rename/DIGEST-MAP.md`
  - [x] Raise @sentropic/engram to 0.38.0 (peer `>=0.38.0 <0.39.0`, pin `0.38.0`) in `package.json`, the catalog range, tests, Makefile specs and CI peer tuples; trial 0.38.0 contract hashes verified unchanged.
  - [x] Regenerate the root lock, the API mirror and the tool locks from the published 0.38.0 archive.
  - [ ] Renew the h2a-client lock from the first h2a release built on Engram 0.38.0 (separate change).
- [ ] **Lot 6 — Final validation**
  - [ ] `make typecheck-cluster-mesh ENV=test-engram-name`
  - [ ] `make lint-cluster-mesh ENV=test-engram-name`
  - [ ] `make test-cluster-mesh ENV=test-engram-name`
  - [ ] `make typecheck-cited-source-viewer ENV=test-engram-name`
  - [ ] `make test-cited-source-viewer ENV=test-engram-name`
  - [ ] Final proof: search contents and file names for the former name, each remaining line with its reason.
