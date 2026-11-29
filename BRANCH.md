# Feature: 6A-S0a-P1 — Call context through the transport

## Objective

- [x] Deliver each MCP tool call's cancellation signal, metadata and optional HTTP headers to the native wire runner.

## Scope / Guardrails

- [x] Row 15 uses 22 of 150 added nonblank, non-comment lines of non-test code. The three source files account for 21 and the package version for one.
- [x] Work in `tmp/sj-row15` on `feat/sj-row15-call-context` from parent `d6b9fb24d26504fae574523302a46c4fd05e7fbf`.
- [x] Keep carrier verification at the host and keep the six memory tool descriptors and their claims intact.
- [x] Use `ENV=test-mcp-platform` for package gates and `ENV=test-typecheck` for typechecking, with `ENV` last.
- [x] Use verification sets **V-S** (workspace and locked-tool inputs) and **V-S-P1** (platform, broker and P1 qualification inputs) under plan:316, plan:319 and plan:633. V-S-P1 permits regeneration of `packages/mcp-platform/etc/mcp-platform.api.md` and `packages/mcp-platform/etc/mcp-platform-memory.api.md`. Persistent report changes count toward the row limit.

## Branch Scope Boundaries (MANDATORY)

- [x] **Allowed Paths (implementation scope)** — the changed-paths ledger covers 10 paths since the parent at builder handoff. The conductor's pending digest update brings the row to 11 of 12 paths (plan:248).
  - [x] `packages/mcp-platform/src/transport/bridge-kernel.ts`
  - [x] `packages/mcp-platform/src/transport/bridge.ts`
  - [x] `packages/mcp-platform/tests/memory-call-context-and-v2-claims.spec.ts`
  - [x] `packages/mcp-platform/package.json`
  - [x] `package-lock.json`
  - [x] `BRANCH.md`
  - [x] `packages/mcp-platform/src/tool-configuration.ts` (F1)
  - [ ] `packages/mcp-platform/tests/tool-configuration.test.ts` (F1, conductor updates both golden digests)
  - [x] `packages/mcp-platform/etc/mcp-wire.api.md` (F3)
  - [x] `packages/mcp-platform/README.md` (F3)
  - [x] `packages/mcp-platform/tests/fixtures/native-wire-server.mjs` (F4)
- [x] **Forbidden Paths (must not change in this branch)**
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**
  - [x] `api/drizzle/*.sql`
  - [x] `.github/workflows/**`

## Feedback Loop

- [x] The conductor approved scope amendment **BR15-EX1** under plan:30 and plan:255 for the five paths marked F1, F3 and F4 above. The cross-family review of PR #1088 found version-bound receipts, a hand-maintained public wire signature and an exact-key fixture tied to the old runner input. Rolling back row 15 restores the earlier wire contract and version together. Review record `.h2a/reviews/pr1088-opus.md`.

## AI Flaky tests

- [x] The transport test runs each SDK exchange in process with deterministic inputs.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch** for row 15. The conductor owns verification and integration.

## UAT Management (in orchestration context)

- [x] The scoped SDK test exercised stdio and Streamable HTTP on `3037215076`. The amended fixture and HTTP assertion await the conductor's rerun.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline and constraints**
  - [x] Read the row, its source deltas, the transport implementations and the package publication rules.
- [x] **Lot 1 — Call context**
  - [x] Add the row 15 RED case to `packages/mcp-platform/tests/memory-call-context-and-v2-claims.spec.ts`.
  - [x] Record RED against the original source at `7cac8f7a87`. The runner lacked the metadata and mandate header, and the local scoped test exited 2 (`.tmp/rv/sj-row15-red.txt`).
  - [x] Forward per-call metadata and headers alongside the original signal through the kernel and native runner.
  - [x] Bump the platform package and root lock entry to 0.4.3 under the R-P1 patch rule (plan:212) and align the tool-configuration version.
  - [x] Document the raw carriers and host verification. Pin their direct readability and non-enumerability in the HTTP case and restrict the native fixture's runner context.
- [ ] **Lot 2 — Final validation**
  - [x] Record gate evidence for reviewed head `3037215076` from the local conductor log `.tmp/rv/sj-row15-gate.log` and hosted run `46191970964`.
  - [ ] `make scope-check ENV=test-mcp-platform` awaits a local run.
  - [x] `make api-extract-mcp-platform API_EXTRACT_LOCAL=1 ENV=test-mcp-platform` exited 0 locally. Regeneration produced zero diffs in the two extractor reports.
  - [x] `make test-mcp-platform SCOPE="tests/memory-call-context-and-v2-claims.spec.ts" ENV=test-mcp-platform` exited 0 locally. The single case passed on the reviewed head.
  - [ ] `make typecheck ENV=test-typecheck` exited 124 locally during workspace preparation. Hosted `typecheck-lint-ui`, `api-static (typecheck)` and the Typecheck MCP Platform step passed. The full local target is pending.
  - [ ] `make api-extract-mcp-platform ENV=test-mcp-platform` awaits strict extraction. Hosted step 8 was skipped.
  - [ ] `make memory-l5-lint ENV=test-mcp-platform` awaits an independent run. Hosted qualification stopped at manifest verification.
  - [ ] `make pack-mcp-platform ENV=test-mcp-platform` awaits packing. Hosted step 7 was skipped.
  - [x] The `make check-no-python ENV=test-mcp-platform` guard passed in hosted `validate-publishable-manifests`, which ran it with `ENV=test-ci-manifests` and exited 0.
  - [ ] The conductor refreshes the two golden digests, reruns the amended row gate, and records its results in the PR. Component acceptance requires green `enforce-package-bump` and `validate-mcp-platform`, including the full suite, Build, Pack and strict API Extract.

## Expected hosted failures on component heads

- [ ] `validate-cluster-mesh (source)` compares the selected fixture version with the workspace. `validate-cluster-mesh (lazy)` checks its locked version, archive URL and integrity. F6 closes both at the stack head with one refresh of the selected fixture's `package.json` and `package-lock.json` against the final platform bytes after row 17.
- [ ] `memory-l5-qualification` reports a P1 lock fingerprint mismatch after the platform bump. Row 17b closes it by rotating the MCP-L5 manifest on the final inputs under PD-26.
