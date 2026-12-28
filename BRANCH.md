# Feature: Remote module for the shared server

## Objective
- [x] Expose Remote as a service on a host-owned mesh while preserving the standalone entry.

## Scope / Guardrails
- [x] Work in `tmp/remote-instance-module` with isolated Node tests and ephemeral loopback ports.
- [x] Leave images, manifests, dependencies, CI, migrations and UI unchanged. No commits.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `packages/remote/src/**`
  - [x] `packages/remote/tests/**`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `packages/remote/src/ui/**`
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `.github/workflows/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `api/drizzle/*.sql`
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before any scope exception.

## Feedback Loop
- [x] Keep file inventory stable for the relocation gate. Separate the CLI and binding with functions in the existing files.

## AI Flaky tests
- [x] No accepted flaky failures.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** with one integrated verification cycle.

## UAT Management (in orchestration context)
- [ ] Qualify the isolated production host and live identity provider before cutover.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline**
  - [x] Check the branch and reproduce the missing module export in `tests/mesh-dedicated-origin.test.ts`.
- [x] **Lot 1 — Composition**
  - [x] Share option parsing, startup, probes and drain between the standalone listeners and the service.
  - [x] Bind HTTP and upgrades to one mesh generation and keep admission local to its origin.
  - [x] Test redaction, inert import, shutdown and emergency controls in `tests/mesh-{authority,dedicated-origin}.test.ts`.
- [x] **Lot 2 — Neon corrections**
  - [x] Restrict authentication overrides, preflight inputs, roll back construction and release partial listeners.
  - [x] Mount only the namespace, activate after bind and report serving, locked and unavailable states.
  - [x] Fence admissions synchronously and bound shutdown while preserving admitted kill and logout.
  - [x] Exercise lease order, health probes, both upgrades, SQL loading and deadlines in the Remote suite.
- [ ] **Lot 3 — Qualification**
  - [x] Typecheck and run Remote tests on Node 24 and 26 with `ENV=test-remote-instance-module`.
  - [ ] Verify deployed WebSocket, trunk, SSE resume, sign-out and emergency stop during a Pages outage.
