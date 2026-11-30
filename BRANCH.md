# Feature: chat-ui pane read routes — review fixes (lots 6-8 follow-up)

## Objective

Fix PR #1100 after REQUEST CHANGES from Muse Wonder Full: bind tenant authorization, filter header slices, resolve activity scopes from the node record, correct coverage, validate portfolios against the pinned contract, fail closed while unbound, and harden tree/activity contracts with RED-first tests.

## Scope / Guardrails

- Scope limited to pane read routes (lots 6-8 files) plus the same test files.
- No writers, no placement commands, no UI or chat-ui package changes.
- Make-only workflow, no direct Docker commands.
- Branch work in tmp/chatui-pane-api, never on root.
- Test campaigns on ENV=test-chatui-pane-api or ENV=e2e-*, never ENV=dev.
- In every make command, ENV=<env> passed as the last argument.
- All new text in English.
- Every fix commit stays under 150 non-test changed lines; RED tests committed first.

## Branch Scope Boundaries (MANDATORY)

- **Allowed Paths (implementation scope)**:
  - `api/src/app.ts`
  - `api/src/middleware/auth.ts`
  - `api/src/routes/pane.ts`
  - `api/src/services/pane/access.ts`
  - `api/src/services/pane/product.ts`
  - `api/src/services/pane/tree.ts`
  - `api/src/services/pane/node-provider.ts`
  - `api/src/services/pane/activity.ts`
  - `api/src/services/pane/track-provider.ts`
  - `api/tests/api/pane-access.test.ts`
  - `api/tests/unit/pane-tree.test.ts`
  - `api/tests/unit/pane-activity.test.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`

## Feedback Loop

## AI Flaky tests

- Acceptance rule: non-systematic provider/network/model nondeterminism only, one success on same commit and command required.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: sequential API review fixes on one isolated worktree.

## Plan / Todo (lot-based)

- [x] **F1 — Tenant authorization binding (blocking 1)**
  - [ ] RED: tenant binding (approved membership + active tenant + workspace membership), member binding (tenantId, workspaceId + hidden rule)
  - [ ] GREEN: product.ts, pane.ts default ports
  - [ ] Gate: make test-api-endpoints SCOPE=tests/api/pane-access.test.ts ENV=test-chatui-pane-api
- [x] **F2 — Header slice filtering (blocking 2)**
  - [ ] RED: projection (no members/managers keys), per-portfolio authorization on both read routes
  - [ ] GREEN: pane.ts header + tree routes
- [x] **F3/F4 — Activity scope and coverage (blocking 3-4)**
  - [ ] RED: authorized-only slices, portfolio tenant check, null-workspace refusal, empty-partial, portfolio-only rows
  - [ ] GREEN: activity.ts, pane.ts activity route
- [x] **F5 — Portfolio contract validation (major 5)**
  - [ ] RED: pinned record fields, schemaVersion gate, cross-record rules, roleRef, legacy prefix
  - [ ] GREEN: node-provider.ts
- [x] **F6 — Unbound unavailable + fail-closed revocation (major 6)**
  - [ ] RED: unbound discovery/node reads refuse explicitly, unknown revocation drops managers
  - [ ] GREEN: product.ts, pane.ts, node-provider.ts
- [x] **F8 — Tree branch contract (major 8)**
  - [ ] RED: bound cursor, stable sort, pinned roster, null-target auth, scope errors, portfolioId alias
  - [ ] GREEN: tree.ts, pane.ts tree route
- [x] **F9 — Decision row shape (medium 9)**
  - [ ] RED: answer form, dossier link, assignment/delegation ref, agent scope segment
  - [ ] GREEN: activity.ts, tree.ts scope parser
- [x] **F10 — Test coverage (medium 10)**
  - [ ] GREEN (additive): principal middleware, roster denial, tracking items, missing journal, product-path mount
- [ ] **Merge prep — delete BRANCH.md, push, CI green, update PR body**
