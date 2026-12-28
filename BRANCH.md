# Feature: Pages on the shared server

## Objective
- [x] Expose Pages as an isolated service with the existing standalone HTTP contract.

## Scope / Guardrails
- [x] Keep the listener in the standalone deployment and reserve execution for the conductor.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**
  - [x] `packages/pages/**`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `.github/workflows/**`
  - [x] `packages/pages/server/router.ts`
  - [x] `packages/pages/server/comments/**`
  - [x] `packages/cluster-mesh/**`
- [x] **Conditional Paths**
  - [x] `api/drizzle/*.sql`
- [x] **Exception process**
  - [x] Record reason, impact and rollback before any exception.

## Feedback Loop
- [x] Conductor owns validation and integration.

## AI Flaky tests
- [x] No model calls.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** for a single server change.

## UAT Management
- [ ] Verify the integrated instance with Pages enabled and disabled.

## Plan / Todo (lot-based)
- [x] Lot 0 — Check the branch and identify listener, configuration and shutdown boundaries.
- [x] Lot 1 — Extract validated options and service lifecycle.
- [x] Lot 2 — Mount native HTTP through the Pages namespace at root.
- [x] Lot 3 — Cover configuration, isolation, drain and standalone parity in `tests/pages-service.test.ts`, `tests/handler.test.ts` and `tests/v0-server.test.ts`.
- [ ] Lot 4 — Verify site and UUID hosts, cookies, uploads and interrupted downloads in UAT.
- [x] Lot 5 — Document host requirements and outstanding checks.
- [ ] Lot 6 — Run Pages build, typecheck, lint and the complete Pages suite on `ENV=test-pages-module`.
- [x] Lot 7 — Validate URLs, redact construction failures and release partially opened resources.
- [x] Lot 8 — Separate embedded stop from standalone socket drain and add regression cases in `tests/pages-options.test.ts`, `tests/pages-service.test.ts` and `tests/handler.test.ts`.
