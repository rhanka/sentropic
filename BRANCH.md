# Feature: Deny service worker script fetches on artifact origins

## Objective
- [x] Prevent author files from registering as service workers regardless of path or filename.

## Scope / Guardrails
- [x] Preserve basename denials and existing reader routes. No graph route, deployment or client cleanup.
- [x] Use Make with API_PORT=9491 UI_PORT=5691 MAILDEV_UI_PORT=1491 ENV=test-pages-swfix.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/artifacts/src/content/handler.ts`
  - `packages/artifacts/src/content/headers.ts`
  - `packages/artifacts/src/mcp-core.ts`
  - `api/package-lock.json`
  - `api/src/services/mcp/cluster-registry.ts`
  - `api/tests/api/app-mcp-installed.test.ts`
  - `api/tests/api/app-mcp-registry.test.ts`
  - `api/tests/api/mcp-workspaces-list-dispatch.test.ts`
  - `packages/artifacts/tests/content-application-*.test.ts`
  - `packages/artifacts/tests/__snapshots__/content-application-csp.test.ts.snap`
  - `packages/artifacts/package.json`
  - `packages/artifacts/CHANGELOG.md`
  - `package-lock.json`
  - `packages/cluster-mesh/tests/packaging/artifacts-tuple.spec.ts`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - `apps/artifact-content/src/host.ts`
  - `apps/artifact-content/tests/application-mode.test.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql`
  - `.github/workflows/**`
- **Exception process**:
  - [x] No exceptions required.

## Feedback Loop
- [x] Use `worker-src 'none'` for safe author HTML. Keep same-origin application workers for MapLibre, pdf.js and the Pages editor. Service worker fetches are denied in both modes.
- [ ] Pages conductor follow-up in sentropic-apps — map both request headers and tighten the raw HTML CSP override, including legacy serving.
- [ ] Existing registrations can survive a failed update. Assess a staged origin-specific storage and cache reset with a guaranteed network response before rollout.

## Orchestration Mode (AI-selected)
- [x] Mono-branch in `tmp/clones/pages-swfix`.

## Plan / Todo (lot-based)
- [x] Lot 0 — Check the baseline, release train and HTTP adapters.
- [x] Lot 1 — Guard the package handler, safe HTML and cache variants. Bump @sentropic/artifacts to 0.2.32.
  - [x] Exercise GET, HEAD, both headers, arbitrary and nested names, query strings, range and ordinary script controls in `content-application-handler.test.ts`.
  - [x] Lock the safe policy and retain application worker support in `content-application-csp.test.ts`.
- [x] Align the provider version, API lock and APP-P1 digest with the 0.2.32 manifest.
- [x] Pin the packed 0.2.32 archive and verify its SHA-512 in the selected consumer fixture.
- [x] Lot 2 — Enforce both headers at the HTTP edge before live and release dispatch.
  - [x] Verify the host contract in `apps/artifact-content/tests/application-mode.test.ts`.
  - [x] Run package type checks and lint.
  - [ ] Complete the package and API suites and PR checks.
