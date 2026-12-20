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
  - `packages/cluster-mesh/CHANGELOG.md`
  - `packages/cluster-mesh/src/trunk/catalogue.ts`
  - `packages/cluster-mesh/src/trunk/records.ts`
  - `packages/cluster-mesh/src/workstation/**`
  - `packages/cluster-mesh/tests/workstation/**`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRCM1-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.

## Feedback Loop
- `BRCM1-EX0` — `acknowledge`: Target version is `0.33.0` (not `0.32.0`, reserved by `#1293`).
- `BRCM1-EX1` — `acknowledge`: `packages/cluster-mesh/package.json` keeps `engines.node` as `>=24.15.0 <25.0.0 || >=25.9.0` because existing tests `tests/session-archive/surface.spec.ts` and `tests/storage/sqlite-generations.spec.ts` enforce the `node:sqlite` `3.51.3` floor; `./workstation/*`, `./trunk`, and `./node-enrolment/wire` use only Node 22+ built-ins (no `node:sqlite`) and all 8 built subpaths imported cleanly on Node `v22.22.1`. (`LLM_MESH_NODE_IMAGE=node:22-bookworm-slim make test-cluster-mesh` hit npm 10 `EBADPLATFORM` on `@esbuild/aix-ppc64@0.28.2` inside `locked-tools.mjs`, unrelated to `cluster-mesh`.) `h2a` has no `.npmrc` or `engine-strict`, so Node 22 installs with only an `EBADENGINE` warning.
- `BRCM1-EX2` — `acknowledge`: Subpath import-graph boundary guard runs inside `packages/cluster-mesh/tests/workstation/subpath-imports.spec.ts` so it executes automatically in `validate-cluster-mesh` `source` lane without touching `.github/workflows/ci.yml` (avoiding `global` CI fan-out on saturated runners).
- `BRCM1-EX3` — `acknowledge`: Pure verbatim moves from `h2a` `origin/main` (`62a2e3924`) (`terminal-modes.ts`, `reset-relay.ts`, `session-links.ts`, `screen-shadow.ts`, `terminal-reply-filter.ts`, `cli-question.ts`) are isolated in dedicated `refactor:` commits separate from net-new `feat:` commits so move counts and net-new counts remain auditable.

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
