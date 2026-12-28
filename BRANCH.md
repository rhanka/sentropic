# Fix: Bound PostgreSQL round trips for Pages comment listings

## Objective
- [x] Read one page of threads or comments with a fixed SQL statement budget at 1, 10 and 100 entries.

## Scope / Guardrails
- [x] Work in `tmp/phone-questions` on `fix/comments-list-read` from `d8bfc24be9`.
- [x] Use Make with `ENV=test-comments-read` last, one isolated test container and no host ports.
- [x] Stop below 45 GB free on /home. Use local images and targeted tests only.
- [x] Preserve authorization, canonical membership, lifecycle semantics, ordering, cursors and wire shapes.
- [x] Leave deadlines, retries, pools, data, dependencies, versions and browser code unchanged.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/cluster-mesh/src/comments/postgres-queries.ts`
  - [x] `packages/cluster-mesh/src/comments/thread-order.ts`
  - [x] `packages/cluster-mesh/src/comments/read-command.ts`
  - [x] `packages/cluster-mesh/src/comments/listing-*.ts`
  - [x] `packages/cluster-mesh/tests/comments-list-statements.spec.ts`
  - [x] `packages/cluster-mesh/tests/comments-list-consistency.spec.ts`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/**`
  - [x] `packages/pages/**`
  - [x] `packages/cluster-mesh/package.json`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `api/drizzle/*.sql`
  - [x] `.github/workflows/**`
- [x] **Exception process**:
  - [x] Record BRxx-EXn with reason, impact and rollback in Feedback Loop before any exception.

## Feedback Loop
- [x] The supplied 28 December measurements include a cancellation on an empty page. Keep latency under load an open qualification item.

## AI Flaky tests
- [x] No model calls or test exemptions.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** for one server change. Leave all groups uncommitted.

## UAT Management (in orchestration context)
- [x] Defer live trials to the integrated branch owner. No deployments or external access.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and constraints**
  - [x] Check branch, base, rules, test isolation, existing storage and Pages readers.
  - [x] Record the diagnosis, design and rollback in COMMENTS-READ-DESIGN.md.
- [x] **Lot 1 — Listing reads**
  - [x] Reproduce SQL growth in `tests/comments-list-statements.spec.ts` before server edits.
  - [x] Constrain candidates and batch coverage, targets, authorized heads and shared archive state.
  - [x] Keep per-record decisions and final checks inside the original transaction.
- [x] **Lot 2 — Functional proof**
  - [x] Exercise access, closure, personal archives, paging and a concurrent write in `tests/comments-list-consistency.spec.ts`.
  - [x] Run `tests/comments-list-by-resource.spec.ts`, `tests/comments-list-thread-comments.spec.ts` and `tests/comments-list-cross-page.spec.ts`.
  - [x] Run `tests/comments-listings-installed.spec.ts`, `tests/comments-thread-order.spec.ts`, `tests/comments-by-thread-index.spec.ts` and `tests/comments-queries.spec.ts`.
  - [x] Run `tests/comments-lifecycle.spec.ts`, `tests/comments-read-audience.spec.ts` and `tests/comments-cursor.spec.ts`.
- [ ] **Lot 3 — UAT after integration**
  - [ ] Check an already open Pages reader after adding, replying, closing and reopening across multiple listing pages.
  - [ ] Compare empty and populated pages under load, including sibling-page and revoked access.
- [x] **Lot 4 — Docs consolidation**
  - [x] Record counts, contract proposal, test commands, limitations and proposed commit groups in COMMENTS-READ-REPORT.md.
- [x] **Lot 5 — Final validation**
  - [x] Repeat the SQL budget tests, check types, scope and whitespace.
  - [x] Leave package release, GitHub checks and end-to-end coverage for integration.
