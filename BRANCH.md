# Feature: Cluster-Mesh Workstation Core (PR-S-CM1)

## Objective
Add the `@sentropic/cluster-mesh@0.33.0` workstation subpaths, reconcile SG-8 `catRow` wire compatibility with conformance vectors, move pure terminal/modal modules from `h2a` with `HeadlessCtor` injection, declare `process-pilot` FOUNDATION Point 3 ports, and add the subpath import-graph boundary guard.

## Scope / Guardrails
- Scope limited to `packages/cluster-mesh/**` and `BRANCH.md`.
- One migration max in `api/drizzle/*.sql` (none required).
- Make-only workflow, no direct Docker commands, `DOCKER_CONTEXT=kiri`.
- Branch work in isolated clone `/home/antoinefa/src/sentropic/tmp/clones/rcm1` on `feat/cluster-mesh-workstation-core`.
- Automated test runs bounded (`--maxWorkers=1`, `NODE_OPTIONS=--max-old-space-size=2048`, `nice -n 19`, `ENV=test-rcm1`, `API_PORT=9661 UI_PORT=5961 MAILDEV_UI_PORT=1661`).
- In every `make` command, `ENV=test-rcm1` must be passed as the last argument.
- Never rewrite history, force-push, add AI attribution trailers, or run `make clean-all` / `ENV=dev`.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/README.md`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `packages/cluster-mesh/src/trunk/catalogue.ts`
  - `packages/cluster-mesh/src/trunk/records.ts`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/src/workstation/**`
  - `packages/cluster-mesh/tests/workstation/**`
  - `packages/cluster-mesh/tests/modules/registry.spec.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/**`
  - `packages/cluster-mesh/tests/remote/trunk-operational-inventory.spec.ts`
  - `packages/cluster-mesh/tests/remote/trunk-ownership-closure.spec.ts`
  - `scripts/ci/package-qualification-dag.test.mjs`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`
  - `package-lock.json`
- **Exception process**:
  - Declare exception ID `BRCM1-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - [x] BRCM1-EX5 — Allow conditional path `package-lock.json`: refreshed via `make lock-root` (`packages/cluster-mesh` `0.31.5` -> `0.33.0`, 1-line diff) to satisfy the CI release-train lock-sync check in `changes`. Impact: root lockfile matches `packages/cluster-mesh/package.json` with zero dependency-graph changes. Rollback: revert the lockfile sync commit alongside the version bump.
  - [x] BRCM1-EX6 — Allow conditional path `.github/workflows/ci.yml` (plus `scripts/ci/package-qualification-dag.test.mjs`): add a Node 22 import + test step on `validate-cluster-mesh` `matrix.lane == 'source'`, importing `./workstation/*`, `./trunk`, and `./node-enrolment/wire` from the packed candidate tarball and running their test suites on Node 22 via `scripts/ci/locked-tools.mjs`. Impact: piggybacks on the existing 7-leg matrix (no extra runner slot, no `Makefile` change); triggers `global` CI fan-out once. Rollback: revert the CI step commit.

## Feedback Loop
- `BRCM1-EX0` — `acknowledge`: Target version is `0.33.0` (not `0.32.0`, reserved by `#1293`).
- `BRCM1-EX1` — `acknowledge`: `packages/cluster-mesh/package.json` keeps `engines.node` as `>=24.15.0 <25.0.0 || >=25.9.0` because existing tests `tests/session-archive/surface.spec.ts` and `tests/storage/sqlite-generations.spec.ts` enforce the `node:sqlite` `3.51.3` floor; `./workstation/*`, `./trunk`, and `./node-enrolment/wire` use only Node 22+ built-ins (no `node:sqlite`) and all 8 built subpaths imported cleanly on Node `v22.22.1`. (`LLM_MESH_NODE_IMAGE=node:22-bookworm-slim make test-cluster-mesh` hit npm 10 `EBADPLATFORM` on `@esbuild/aix-ppc64@0.28.2` inside `locked-tools.mjs`, unrelated to `cluster-mesh`.) `h2a` has no `.npmrc` or `engine-strict`, so Node 22 installs with only an `EBADENGINE` warning.
- `BRCM1-EX2` — `acknowledge`: Subpath import-graph boundary guard runs inside `packages/cluster-mesh/tests/workstation/subpath-imports.spec.ts` so it executes automatically in `validate-cluster-mesh` `source` lane without adding a separate CI workflow.
- `BRCM1-EX3` — `acknowledge`: Pure verbatim moves from `h2a` `origin/main` (`62a2e3924`) (`terminal-modes.ts`, `reset-relay.ts`, `session-links.ts`, `screen-shadow.ts`, `terminal-reply-filter.ts`, `cli-question.ts`) are isolated in dedicated `refactor:` commits separate from net-new `feat:` commits so move counts and net-new counts remain auditable.
- `BRCM1-EX4` — `acknowledge`: Four already-pushed net-new commits exceed the 150-prod-line cap (`ad3fd5ca5` +221 L, `6620b0908` +320 L, `a95f66c50` +333 L, `52c3ea11b` +262 L). Rationale: atomic one-module commits already pushed; history rewrite and force-push are forbidden. Impact: wider per-commit review granularity on those four commits only; every new commit stays under 150 lines. Rollback: revert per commit (`git revert <sha>`).
- `90%-target-accounting` — `acknowledge`: Measured `workstation` file-state at `25a3202675b4b72b60d0b5c6cccbd528ba6f0423`: `27` files, `3,806` prod L (`+11` `@experimental` JSDoc comment lines vs `3,795` L at `3f117e68d`). Prior PR-S-CM1 breakdown at `4b7b23b75`: **88.1%** net-new excl. G0 / **84.4%** incl. G0 (`1,446` net-new prod L vs `h2a` M1 Cut B `195` / `267` L); total prod add `3,845` L = **95.2%** excl. G0 / **93.5%** incl. G0; cumulative broad (pre-`PR-H1` deletions) = **59.1%** excl. G0 / **59.0%** incl. G0. Proof method: cumulative file-state lines at pinned SHAs per milestone; the 90% is an indicative target (owner 20/12: « 90% n est qu une idee de cible. C eat indicatif »). Reproducible command: `node /home/antoinefa/src/h2a/tmp/h-cond/remote-v6/recut/tools/count.mjs <repo> <sha> <pathspec>` at `sentropic` base `c97c93565ed2142b9d2eda50e4d63c400fe51260`, head `25a3202675b4b72b60d0b5c6cccbd528ba6f0423`, and `h2a` `origin/main` `8d3b4b1ca20e9b34ca30f2ab3bfebe42c9c8891c` (unchanged from `62a2e39241b7482d6364c2a85f2a08a3b24aed43` for counted code paths).
- `enrolment-client-first-rewrite` — `acknowledge`: `./workstation/enrolment-client` in `0.33.0` is a **first rewrite** (not a verbatim move): its token store is not keyed per issuer/cluster and its PKCE helper lacks loopback receipt, refresh grant, and ID-token validation. `PR-S-CM2` replaces it by verbatim moves of the harness `auth-token` / `oauth-pkce` / `refresh-lock` stack keyed per issuer/cluster. Consumers (including `h2a`) must NOT use these exports yet.
- `publish-order` — `acknowledge`: `@sentropic/cluster-mesh@0.33.0` MUST be published to npm **before** `h2a` `PR-H1` bumps its `@sentropic/cluster-mesh` dependency pin and deletes the moved modules.

## AI Flaky tests
- None accepted.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single builder clone on `feat/cluster-mesh-workstation-core`)
- [ ] **Multi-branch**
- Rationale: Single cohesive package PR (`@sentropic/cluster-mesh@0.33.0`) with strict atomic commits and bounded local tests.

## UAT Management (in orchestration context)
- Not a UI/web-app PR; qualification is unit/conformance/import-graph/typecheck/build/Node-22 smoke.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read `AGENTS.md`, `rules/MASTER.md`, `rules/workflow.md`, `carbon-output.md`, `REVIEW-helium.md`, and `SUPPORT-PASS-recut.md`.
  - [x] Confirm clone `/home/antoinefa/src/sentropic/tmp/clones/rcm1` on branch `feat/cluster-mesh-workstation-core` at `c97c93565`.
  - [x] Confirm ports `API_PORT=9661 UI_PORT=5961 MAILDEV_UI_PORT=1661 ENV=test-rcm1` and `DOCKER_CONTEXT=kiri`.
  - [x] Create `BRANCH.md` from `plan/BRANCH_TEMPLATE.md` with scope boundaries and `BRCM1-EX0..EX3`.

- [x] **Lot 1 — SG-8 trunk wire reconciliation & conformance**
  - [x] Add optional V6 wire fields (`lastHeartbeat`, `operable`, `excluded`, `generation`, `incarnation`, `shareRevision`, `workspaceId`) to `catRow` in `src/trunk/records.ts` and `TrunkCatalogueSourceRow` in `src/trunk/catalogue.ts`.
  - [x] Add `tests/workstation/sg8-conformance.spec.ts` verifying JCS catalogue rows/snapshots/deltas, credit grants, `TERM_OUT`/`TERM_IN`, and `enrolmentFingerprint` parity.

- [x] **Lot 2 — Consent (default-on & CLI options) and catalogue privacy**
  - [x] Implement `src/workstation/consent/{env.ts, enroll-cli.ts, index.ts}` with `resolveRemoteControlEnabled` and canonical `cluster enroll` option schema.
  - [x] Implement `src/workstation/catalogue-privacy/{types.ts, privacy.ts, index.ts}` (V9 private-by-default filter, share allowlist/revocation/exclusions/serving-state core, `workspaceId` wire projection).
  - [x] Add `tests/workstation/consent.spec.ts` and `tests/workstation/catalogue-privacy.spec.ts`.

- [x] **Lot 3 — Client profile & enrolment client**
  - [x] Implement `src/workstation/profile/{schema.ts, fetcher.ts, store.ts, index.ts}` (HTTPS-only pinned SHA-256 pre-parse fetcher, no redirect, 16 KiB cap, origin match, revision immutability, atomic `0600` store).
  - [x] Implement `src/workstation/enrolment-client/{pkce.ts, token-store.ts, refresh-lock.ts, node-key.ts, ceremony.ts, status-gate.ts, index.ts}` reusing `./node-enrolment/wire`.
  - [x] Add `tests/workstation/profile.spec.ts` and `tests/workstation/enrolment-client.spec.ts`.

- [x] **Lot 4 — Pure terminal & modal detector moves (`h2a` -> `cluster-mesh`)**
  - [x] Move `terminal-modes.ts`, `reset-relay.ts`, `session-links.ts` verbatim from `h2a` `origin/main` (`62a2e3924`).
  - [x] Move `screen-shadow.ts` with injected `HeadlessCtor` (no `@xterm/headless` import).
  - [x] Move `terminal-reply-filter.ts` verbatim from `h2a` `origin/main` (`62a2e3924`).
  - [x] Extract pure `modal-detectors.ts` from `h2a` `onboarding-core.ts` (zero `node:child_process`, `node:fs`, `node:os`, `node:async_hooks`).
  - [x] Move `cli-question.ts` using `./modal-detectors.js`, structural interfaces, and injected `HeadlessCtor`.
  - [x] Add `control-reclaim.ts` and `index.ts` re-exporting moved helpers for zero-duplication re-pointing in `h2a`.
  - [x] Add `tests/workstation/terminal.spec.ts` covering `screen-shadow`, `cli-question`, `terminal-reply-filter`, and `control-reclaim`.

- [x] **Lot 5 — Process-pilot ports, import-graph guard, exports & version `0.33.0`**
  - [x] Add `src/workstation/process-pilot/index.ts` (FOUNDATION Point 3 port declarations).
  - [x] Add `tests/workstation/subpath-imports.spec.ts` enforcing browser-safe vs Node-only and banned dependency rules across `./workstation/*`, `./trunk`, and client `./node-enrolment`.
  - [x] Add subpath exports and bump `packages/cluster-mesh/package.json` `0.31.5 -> 0.33.0`, update `CHANGELOG.md`, and add `tests/workstation/package-surface.spec.ts`.

- [ ] **Lot 6 — Final validation & PR**
  - [x] Run `make scope-check`.
  - [x] Run `make typecheck-cluster-mesh ENV=test-rcm1` and `make build-cluster-mesh ENV=test-rcm1`.
  - [x] Run `tests/workstation`, `tests/remote/trunk-records.spec.ts`, `tests/remote/catalogue.spec.ts`, `tests/session-archive/surface.spec.ts`, and `tests/storage/sqlite-generations.spec.ts` bounded (`NODE_OPTIONS=--max-old-space-size=2048`, `nice -n 19`, `--maxWorkers=1`).
  - [x] Verify Node 22 import compatibility on `./workstation/*`, `./trunk`, and `./node-enrolment/wire` (all 8 built subpaths imported on Node `v22.22.1`).
  - [x] Run `count.mjs` at pinned SHAs and include both figures (with and without G0) in PR body.
  - [ ] Push branch, open ready PR (not draft), monitor CI to green, close findings.
  - [ ] Run `make clean-node-modules ENV=test-rcm1` and `make down ENV=test-rcm1`.

- [ ] **Lot 7 — Mistral review fix round**
  - [x] Record `BRCM1-EX4` for the 4 already-pushed commits exceeding 150 prod lines (`ad3fd5ca5`, `6620b0908`, `a95f66c50`, `52c3ea11b`) without history rewrite.
  - [x] State the 90% accounting plainly (88.1% excl. G0 / 84.4% incl. G0; 90% reached after PR-S-CM2 excl. G0) and publish order (`0.33.0` before `h2a` PR-H1 pin bump).
  - [x] Sync root `package-lock.json` to `0.33.0` via `make lock-root` (`BRCM1-EX5`).
  - [x] Add real `h2a` `toWireRow` JSON fixture with provenance SHA to `tests/workstation/sg8-conformance.spec.ts`.
  - [x] Add Node 22 import smoke step on `validate-cluster-mesh` `matrix.lane == 'source'` (`BRCM1-EX6`) and update `scripts/ci/package-qualification-dag.test.mjs`.
  - [x] Run bounded local tests (`sg8-conformance`, `test-ci-package-qualification-dag`, `test-ci-expected-results`, `test-ci-unit-graph`, `test-ci-consumer-contracts`, `test-ci-compatibility`, `test-publishable-manifests`, `test-ci-dag`, `test-ci-static`, `make scope-check`).
  - [x] Fix `validate-cluster-mesh` CI findings (`host-entry.ts` `0.33.0`, `catalog.ts` `<0.34.0`, `fixtures/selected` `0.33.0`, `catalogue-privacy` -> `trunk/index.js` + pinned trunk consumers & latent `ENTRY_POINTS` double-prefix fix).
  - [ ] Push atomic commits (<150 lines each), update PR #1296 body, and monitor CI to green.

- [ ] **Lot 8 — Fix round 2 (Mistral re-review at `3f117e68d`)**
  - [x] Rename `H2aHarnessHooksPort` to `HarnessHooksPort` and mark every `process-pilot` export `@experimental` (declarations without consumer).
  - [x] Add `enrolment-client` first-rewrite / do-not-consume notice to `packages/cluster-mesh/README.md` and `BRANCH.md`.
  - [x] Update `BRANCH.md` count line with current head SHA, factual figures only, and cumulative milestone proof method.
  - [x] Run `workstation`, `trunk`, and `node-enrolment/wire` test suites on Node 22 in CI (`.github/workflows/ci.yml`) and switch `sg8-conformance.spec.ts` to `node-enrolment/wire`.
  - [ ] Verify locally, push once, update PR #1296 body, and monitor CI to green.
