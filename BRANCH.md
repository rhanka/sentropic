# Feature: 6A-S0a-P1 — Call context through the transport

## Objective

- [ ] Deliver each MCP tool call's cancellation signal, metadata and optional HTTP headers to the native wire runner.

## Scope / Guardrails

- [x] Limit this branch to row 15 of engram plan/10 and 150 added nonblank, non-comment lines of non-test code.
- [x] Work in `tmp/sj-row15` on `feat/sj-row15-call-context` from `d6b9fb24d2`.
- [x] Keep carrier verification at the host and keep the six memory tool descriptors and their claims intact.
- [x] Use `ENV=test-mcp-platform` for package gates and `ENV=test-typecheck` for typechecking, with `ENV` last.

## Branch Scope Boundaries (MANDATORY)

- [x] **Allowed Paths (implementation scope)**
  - [x] `packages/mcp-platform/src/transport/bridge-kernel.ts`
  - [x] `packages/mcp-platform/src/transport/bridge.ts`
  - [x] `packages/mcp-platform/src/memory/invocation-context.ts`
  - [x] `packages/mcp-platform/tests/memory-call-context-and-v2-claims.spec.ts`
  - [x] `packages/mcp-platform/etc/mcp-platform.api.md`
  - [x] `packages/mcp-platform/etc/mcp-platform-memory.api.md`
  - [x] `packages/mcp-platform/package.json`
  - [x] `package-lock.json`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**
  - [x] `api/drizzle/*.sql`
  - [x] `.github/workflows/**`

## Feedback Loop

- [ ] Record any scope exception with its reason, impact and rollback before changing a conditional or forbidden path.

## AI Flaky tests

- [x] The transport test runs each SDK exchange in process with deterministic inputs.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch** for row 15. The conductor owns verification and integration.

## UAT Management (in orchestration context)

- [ ] Qualify the SDK stdio and Streamable HTTP paths in the package test environment.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline and constraints**
  - [x] Read the row, its source deltas, the transport implementations and the package publication rules.
- [ ] **Lot 1 — Call context**
  - [x] Add the row 15 RED case to `packages/mcp-platform/tests/memory-call-context-and-v2-claims.spec.ts`.
  - [ ] Record RED against the original source before integrating the bridge changes.
  - [ ] Forward per-call metadata and headers alongside the original signal through the kernel and native runner.
  - [ ] Bump the platform patch version within the R-P1 range and synchronize the root lockfile.
- [ ] **Lot 2 — Final validation**
  - [ ] Run `make scope-check ENV=test-mcp-platform`.
  - [ ] Run `make api-extract-mcp-platform API_EXTRACT_LOCAL=1 ENV=test-mcp-platform` and review both reports.
  - [ ] Run `make test-mcp-platform SCOPE="tests/memory-call-context-and-v2-claims.spec.ts" ENV=test-mcp-platform`.
  - [ ] Run `make typecheck ENV=test-typecheck` and `make api-extract-mcp-platform ENV=test-mcp-platform`.
  - [ ] Run `make memory-l5-lint ENV=test-mcp-platform`, `make pack-mcp-platform ENV=test-mcp-platform` and `make check-no-python ENV=test-mcp-platform`.
