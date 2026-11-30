# Feature: chat-ui pane read routes (lots 6-8)

## Objective

Expose owner/node pane read routes for empty-owner discovery, validated node tree and attributed Decisions/Tracking views.

## Scope / Guardrails

- Scope limited to pane read routes (lots 6-8 of DESIGN-chatui-pane.md).
- No writers, no placement commands, no UI or chat-ui package changes.
- Make-only workflow, no direct Docker commands.
- Branch work in tmp/chatui-pane-api, never on root.
- Test campaigns on ENV=test-chatui-pane-api or ENV=e2e-*, never ENV=dev.
- In every make command, ENV=<env> passed as the last argument.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)

- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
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
- Rationale: three sequential API lots on one isolated worktree.

## Plan / Todo (lot-based)

- [x] **Lot 6 — Empty-owner/node read and tenant refusal**
  - [x] RED: api/tests/api/pane-access.test.ts
  - [x] GREEN: pane route, access/product services, pane auth, app mount
  - [x] Lot gate: make test-api-endpoints SCOPE=tests/api/pane-access.test.ts ENV=test-chatui-pane-api
- [x] **Lot 7 — Node portfolios validation and paginated roster**
  - [x] RED: api/tests/unit/pane-tree.test.ts
  - [x] GREEN: node-provider/tree services, tree route
  - [x] Lot gate: make test-api-unit SCOPE=tests/unit/pane-tree.test.ts ENV=test-chatui-pane-api
- [ ] **Lot 8 — Decisions/Tracking read by exact attribution**
  - [ ] RED: api/tests/unit/pane-activity.test.ts
  - [ ] GREEN: activity/track-provider services, activity route
  - [ ] Lot gate: make test-api-unit SCOPE=tests/unit/pane-activity.test.ts ENV=test-chatui-pane-api
- [ ] **Merge prep — delete BRANCH.md, push, open PR**
