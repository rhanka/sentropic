# Fix: flat tool definitions, extension-derived MIME types and named input refusals

## Objective
- [x] Expose flat object input schemas without top-level `oneOf`/`anyOf`/`allOf` across `@sentropic/artifacts` tool definitions.
- [x] Derive omitted `files[].mimeType` from `path` extensions within `profile.rules.mimeTypes` for `artifacts_publish` and inline bundle files, preserving command digest and idempotency parity.
- [x] Return safe, 200-character-capped field paths and expectations on `invalid_request` refusals over HTTP and MCP, and bump `@sentropic/artifacts` to `0.2.41`.

## Scope / Guardrails
- [x] Worktree `tmp/remote-attach`, branch `fix/publish-fields` on current `origin/main`.
- [x] No containers, no package installation, no new dependencies, no commits or push.
- [x] Pages retains its `@sentropic/artifacts` `0.2.40` pin until publication.
- [x] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/artifacts/package.json`
  - [x] `packages/artifacts/CHANGELOG.md`
  - [x] `packages/artifacts/src/mcp-core.ts`
  - [x] `packages/artifacts/src/git-tool-definitions.ts`
  - [x] `packages/artifacts/src/http.ts`
  - [x] `packages/artifacts/src/profile/validation.ts`
  - [x] `packages/artifacts/src/profile/validators.ts`
  - [x] `packages/artifacts/src/server/failures.ts`
  - [x] `packages/artifacts/src/server/outcome-projection.ts`
  - [x] `packages/artifacts/probe/packed-consumer.mjs`
  - [x] `packages/artifacts/tests/publish-fields-cli.test.ts`
  - [x] `packages/artifacts/tests/publish-fields-mcp-wire.test.ts`
  - [x] `packages/artifacts/tests/files-parity-lot1.test.ts`
  - [x] `packages/artifacts/tests/files-parity-lot2.test.ts`
  - [x] `packages/artifacts/tests/live-invitation-definitions.test.ts`
  - [x] `packages/artifacts/tests/snapshots/tools-list-catalogue.json`
  - [x] `packages/pages/docs/mcp.md`
  - [x] `packages/pages/server/v1/comments-tool.ts`
  - [x] `packages/pages/tests/artifact-comments-list.test.ts`
  - [x] `packages/pages/tests/comments-follow-runner.test.ts`
  - [x] `api/src/services/mcp/cluster-registry.ts`
  - [x] `api/tests/api/app-mcp-installed.test.ts`
  - [x] `api/tests/api/app-mcp-registry.test.ts`
  - [x] `api/tests/api/mcp-workspaces-list-dispatch.test.ts`
  - [x] `package-lock.json`
  - [x] `api/package-lock.json`
  - [x] `ui/package-lock.json`
  - [x] `packages/mcp-platform/**`
  - [x] `packages/cluster-mesh/**`
  - [x] `packages/remote/package.json`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
  - [x] `packages/pages/package.json`
  - [x] `packages/pages/package-lock.json`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `.github/workflows/**`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/**`
- [x] **Exception process**:
  - [x] Record exception ID, reason, impact and rollback in the feedback loop before editing any conditional or forbidden path.

## Feedback Loop
- [x] `BR01-EX1` (`packages/cluster-mesh/tests/packaging/fixtures/selected/**`): reason — the packed consumer must pin the released versions; impact — fixture `package.json` and `package-lock.json` align with `@sentropic/artifacts@0.2.41` and published `@sentropic/llm-mesh@0.38.27`; rollback — revert the fixture manifest and lockfile changes together with the release bump.
- [x] `BR01-EX2` (`packages/mcp-platform/**`, `packages/cluster-mesh/**`, `packages/remote/package.json`, `ui/package-lock.json`): reason — the native wire compiler refuses before Artifacts dispatch and the stateful host must receive its diagnostic; impact — safe argument diagnostics and the corresponding patch versions and workspace locks; rollback — revert the diagnostic, forwarding and version changes together.

## AI Flaky tests
- [x] No model calls in scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch** (single focused change across `@sentropic/artifacts`, Pages comment refusals and API manifest digest adoption).

## UAT Management (in orchestration context)
- [ ] Run full CI suites and publish `@sentropic/artifacts@0.2.41`, then adopt the pin in Pages in a follow-up change.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and constraints**
  - [x] Verify branch `fix/publish-fields` in `tmp/remote-attach` is clean on `origin/main`.
  - [x] Review `pr-1421.diff`, `packages/artifacts/src/server/mime.ts` (`EXTENSION_TO_MIME`, `mimeTypeForPath`) and current definitions.
- [x] **Lot 1 — Flat tool definitions and optional `files[].mimeType`**
  - [x] Remove top-level `oneOf`/`anyOf` from `artifacts_publish`, `artifacts_publish_bundle`, `artifacts_publish_bundle_v2`, `artifacts_set_access`, `artifacts_fetch_app_source`, `artifacts_git_commit` and `artifacts_live_write`.
  - [x] Mark `files[].mimeType` optional in the inline file schema and document extension derivation.
  - [x] Derive omitted `files[].mimeType` from `path` via `mimeTypeForPath` within `profile.rules.mimeTypes` for publish and inline bundle files while keeping command digest and idempotency identical.
- [x] **Lot 2 — Named input refusals (HTTP and MCP)**
  - [x] Report safe argument paths and fixed expectations in `validation.ts`, `http.ts`, `failures.ts` and `outcome-projection.ts`, capped at 200 characters and never echoing values.
  - [x] Port named input refusals, retryable `comments_unavailable` responses and Codex/Vibe setup docs to `packages/pages`.
- [x] **Lot 3 — Version 0.2.41, digests, locks and targeted verification**
  - [x] Bump `@sentropic/artifacts` to `0.2.41` in `package.json`, `ARTIFACTS_PROVIDER_VERSION`, `CHANGELOG.md`, `package-lock.json` and `api/package-lock.json`.
  - [x] Refresh `tests/snapshots/tools-list-catalogue.json`, definition hash pins and `APP_P1_MANIFEST_DIGEST`.
  - [x] Add property, public MCP adapter and real HTTP socket round-trip tests in `packages/artifacts/tests/publish-fields-cli.test.ts`.
  - [x] Add real MCP wire-layer test in `packages/artifacts/tests/publish-fields-mcp-wire.test.ts`, validate-level git/set_access refusal cases, and restored historical APP-P1 manifest digest pins in `api/tests/api/app-mcp-registry.test.ts`.
  - [ ] Run full package/API/Pages suites in CI where workspace dependencies are installed.
