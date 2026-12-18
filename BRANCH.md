# fix(chat-core): support plain Node agent loops without Svelte

## Objective
- [x] Keep stp on the existing agent ports and runtime with no UI installation or DOM shim.

## ARCH
- [x] Keep ChatRuntime, AgentRuntime, session turns, tool dispatch, budget and compaction hooks, and steering at the root.
- [x] Replace the local tools writable in place. Preserve synchronous subscription, invalidation, ordered updates and unsubscribe. Keep one store and all existing consumer imports.
- [x] Node-pure paths are the root and these runtime suffixes — checkpoints (including checkpointState, classifier, index), context (including context-entry, module), hosts/types, state/{chat-context,chatProjection,chatSessionHydration,sessionList}, stores/localTools, utils/{chat-run-projection,chat-steer,chat-tool-scope,localToolStreamSync}.
- [x] Browser-bound paths are the runtime barrel, client/*, comments and documents including their subpaths, conversation, hosts/createWebHost, state/{agentsViewMarkers,chatAttachments,chatDraft,chatLoopController,chatSessionRuntime,conversationRuntime} and utils/model-selection. They expose DOM or chat-ui contracts, sometimes only in types.

## Scope / Guardrails
- [x] Work in the dedicated tmp/clones/chat-core-node clone using Make with ports 9271/5471/1271 and ENV=test-chatcore-node last.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/chat-core/**`
  - `packages/remote/deploy/**`
  - `packages/remote/equivalence.json`
  - `packages/remote/tests/manifests.test.ts`
  - `packages/remote/tests/migration-job-pg.test.ts`
  - `package-lock.json`
  - `ui/package-lock.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `packages/chat-ui/**`
  - `ui/src/**`
- **Exception process**:
  - [x] Record reason, impact and rollback in Feedback Loop before any exception.

## Feedback Loop
- [x] BR1223-EX1 — Hydrogen review of the integrated Remote tenant requires deployment and regression fixes. Only Remote deployment, inventory and tests change. Revert the review commits to roll back.
- [x] Account for the eight DB files added after relocation in the Remote inventory.
- [x] Validate dump and restore counts against the migrated PostgreSQL tables and document proof prerequisites.
- [x] Keep startup and readiness independent of password rotation and verify the read-only PostgreSQL image.
- [x] Align the Remote platform contract with the backup peer and both Secrets. Bound restore pod resources and disable its API token.
- [x] Align the release assertion in tests/runtime/chat-core-host.spec.ts with the 0.3.4 patch.
- [x] No consumer migration or fallback required.

## AI Flaky tests
- [x] No live model requests or flaky exemptions.

## Orchestration Mode (AI-selected)
- [x] Mono-branch for one package fix.

## UAT Management (in orchestration context)
- [x] Validate the compiled package and existing Svelte consumers on the integrated branch.

## Plan / Todo (lot-based)
- [x] **Lot 0** — Verify branch, classify exports and check registry version (0.3.3).
- [x] **Lot 1** — Reproduce the dependency in tests/node-imports.mjs under plain Node and wire it into tests/node-imports.test.ts.
- [x] **Lot 2** — Replace the writable and test the Svelte contract in tests/runtime/local-tools-store.test.ts.
- [x] **Lot 3** — Document the entry points, bump the patch version and refresh workspace lock metadata.
- [ ] **Lot 4** — Typecheck and test chat-core, chat-ui and ui. Check the packaged Node consumer and run chat E2E if consumer code changes.
- [ ] **Lot 5** — Check CI and reviews, then hand off to the conductor for merge.
