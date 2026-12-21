# Feature: Export deep-imported library subpaths and remove reverse dependencies

## Objective
Expose the missing public exports in `@sentropic/chat-core` (`0.4.0`), `@sentropic/cluster-mesh` (`0.40.0`), and `@sentropic/llm-gateway` (`0.27.0`), verify each new subpath from packed tarballs, and remove the two library-test reverse dependencies onto `ui/src` and `apps/sandbox-node/src` so the legacy app can consume published npm versions from `sentropic-apps` (spec: `INVENTORY.md` §2, §6 PR 2 and PR 4).

## Scope / Guardrails
- Scope limited to `packages/chat-core/**`, `packages/cluster-mesh/**`, `packages/llm-gateway/**`, `packages/chat-ui/tests/fixtures/**`, and `BRANCH.md`.
- No changes to `api/`, `ui/`, or `apps/sandbox-node/src/contract.ts`.
- Make-only workflow, Docker-first, `ENV=test-lib-exports` as last argument; never `ENV=dev`.
- Atomic commits <=150 lines via `make commit MSG="..."` with selective `git add`.
- No AI attribution trailers; zero Python.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/chat-core/package.json`
  - `packages/chat-core/src/index.ts`
  - `packages/chat-core/tests/node-imports.mjs`
  - `packages/chat-core/tests/packed-exports.test.ts`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/src/storage/index.ts`
  - `packages/cluster-mesh/src/memory/host-entry.ts`
  - `packages/cluster-mesh/src/modules/catalog.ts`
  - `packages/cluster-mesh/tests/modules/registry.spec.ts`
  - `packages/cluster-mesh/tests/fixtures/train.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - `packages/cluster-mesh/tests/packaging/lib-exports.spec.ts`
  - `packages/cluster-mesh/tests/lib-exports.test.ts`
  - `packages/cluster-mesh/tests/compile/contract.spec.ts`
  - `packages/cluster-mesh/tests/compile/fixtures/execution-node-contract.ts`
  - `packages/llm-gateway/package.json`
  - `packages/llm-gateway/tests/packed-exports.test.ts`
  - `packages/chat-ui/tests/fixtures/production-widget-snippets.ts`
  - `packages/chat-core/tests/runtime/chat-core-host.spec.ts`
  - `packages/chat-server/package.json` (via `BRLX-EX1`)
  - `packages/chat-ui/package.json` (via `BRLX-EX1`)
  - `packages/chat-ui/tests/chat-conversation.spec.ts` (via `BRLX-EX1`)
  - `packages/chat-ui/tests/documents-module.spec.ts` (via `BRLX-EX1`)
  - `packages/cowork-bridge/package.json` (via `BRLX-EX1`)
  - `packages/cowork-desktop/package.json` (via `BRLX-EX1`)
  - `package-lock.json` (via `BRLX-EX1`)
  - `api/package-lock.json` (via `BRLX-EX1`)
  - `api/tests/unit/gateway-package-version.test.ts` (via `BRLX-EX2`)
  - `ui/package-lock.json` (via `BRLX-EX1`)
  - `.github/workflows/ci.yml` (line 1386 only, via `BRLX-EX1`)
  - `packages/chat-ui/tests/fixtures/chat-widget-snippets.svelte`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `api/**`
  - `ui/**`
  - `apps/sandbox-node/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.

## Feedback Loop
- `attention` (`BRLX-NOTE1`, 2026-12-20): `@sentropic/cluster-mesh` bumped `0.35.0 -> 0.40.0` per conductor instruction because open PRs hold `0.36.0–0.39.0` (#1298 = `0.36.0`, #1300 = `0.37.0`). Internal pins in `src/memory/host-entry.ts`, `src/modules/catalog.ts` (`comments` range `<0.41.0`), `tests/modules/registry.spec.ts`, and `tests/packaging/fixtures/selected/package{,-lock}.json` updated to match `0.40.0` following commit `9d1c97edb8`.
- `attention` (`BRLX-NOTE2`, 2026-12-20): `packages/cluster-mesh/tests/compile/contract.spec.ts` uses a local snapshot fixture (`tests/compile/fixtures/execution-node-contract.ts`) mirroring the frozen S1-T0 contract declarations asserted by the test rather than moving `apps/sandbox-node/src/contract.ts`. Temporary drift is bounded until PR 3 packages the contract.
- `attention` (`BRLX-NOTE3`, 2026-12-20): `packages/llm-gateway/package.json` already exports `./auth` pointing to `./dist/caller-auth/service-auth.js`; `./caller-auth/service-auth` is added as an explicit alias alongside `./auth`. `packages/cluster-mesh/package.json` already exports `./engram-live` pointing to `./dist/live/index.js`; `./live` is added as an explicit alias alongside `./engram-live`.
- `attention` (`BRLX-NOTE4`, 2026-12-20): `harness` CLI is not installed on PATH in this clone; branch and scope verified manually via `git branch --show-current` and `git diff --name-only`.
- `acknowledge` (`BRLX-EX1`, 2026-12-20): Minor bump of `@sentropic/chat-core` to `0.4.0` causes `npm ci` (`install-internal-packages`) and `qualify-chat-pair` to fail with `ERESOLVE` because `chat-server`, `chat-ui`, `cowork-bridge`, and `cowork-desktop` declare `"@sentropic/chat-core": "^0.3.0"`. Exception widens those ranges to `"^0.3.0 || ^0.4.0"` with patch bumps (`0.4.2`, `1.3.1`, `0.2.1`, `0.2.3`) to satisfy `publishable-manifests.mjs` exact-artifact guard, updates matching version assertions and `.github/workflows/ci.yml:1386` (`sentropic-chat-ui-1.3.1.tgz`), and syncs workspace entries in `package-lock.json`, `api/package-lock.json`, and `ui/package-lock.json`. Rollback: revert the compatibility commit and lockfile sync commit.
- `acknowledge` (`BRLX-EX2`, 2026-12-20): `api/tests/unit/gateway-package-version.test.ts:20` asserts the exact workspace version of `@sentropic/llm-gateway` (`'0.26.4'`); updated to `'0.27.0'` (test assertion only, no `api/src` change). Rollback: revert commit.

## AI Flaky tests
- None expected; no AI tests touched in this branch.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single clone, independent small package changes, single test/CI cycle)
- [ ] **Multi-branch**
- Rationale: All five items are small, orthogonal library changes in one PR (`feat/lib-export-surface`).

## UAT Management (in orchestration context)
- Not applicable (no UI runtime changes; library exports and test fixtures only).

## Plan / Todo (lot-based)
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
  - [ ] Push `feat/lib-export-surface`, open PR with `BRANCH.md` body, verify CI fully green.
