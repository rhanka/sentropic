# Feature: chat-ui pane read routes — R2 review fixes (findings 1-6)

## Objective

Fix PR #1100 after REQUEST CHANGES from Muse Wonder R2: keep empty portfolios visible in reads, authorize node tenants without a workspace conjunct, query portfolio plus workspace decision slices together, bind decoded portfolios to owner and node with nested validation, qualify assignment scopes, bind activity cursors, and filter tree quarantine metadata. RED-first tests.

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
  - `BRANCH.md`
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

- [ ] **R2F1 — Empty portfolios vanish (major 1)**
  - [x] RED: zero-member header kept, empty tree scope 200, empty activity scope 200
  - [ ] GREEN: pane.ts filterVisiblePortfolios, tree/activity route empty handling, activity zero-slice complete
  - [ ] Gate: make test-api-endpoints SCOPE=tests/api/pane-access.test.ts ENV=test-chatui-pane-api
- [ ] **R2F2 — Node access demands workspace membership (major 2)**
  - [x] RED: tenant binding with approved membership, active tenant, zero workspaces
  - [ ] GREEN: product.ts drop workspace conjunct
  - [ ] Gate: make test-api-endpoints SCOPE=tests/api/pane-access.test.ts ENV=test-chatui-pane-api
- [ ] **R2F3 — Portfolio decisions skip workspace rows (major 3)**
  - [x] RED: mixed portfolio plus workspace rows in one portfolio scope
  - [ ] GREEN: activity.ts query both slice families
  - [ ] Gate: make test-api-unit SCOPE=tests/unit/pane-activity.test.ts ENV=test-chatui-pane-api
- [ ] **R2F4 — Portfolios unbound, nested records unvalidated (medium 4)**
  - [x] RED: owner/node mismatch quarantine, member/manager interiors, restoreTarget, permanent supervisor ref
  - [ ] GREEN: node-provider.ts binding plus validation, pane.ts call sites
  - [ ] Gate: make test-api-unit SCOPE=tests/unit/pane-tree.test.ts ENV=test-chatui-pane-api
- [ ] **R2F5 — Assignment scopes match unattributed rows (minor 5)**
  - [x] RED: assigned scope excludes rows without assignmentRef
  - [ ] GREEN: activity.ts matchesScope equality
  - [ ] Gate: make test-api-unit SCOPE=tests/unit/pane-activity.test.ts ENV=test-chatui-pane-api
- [ ] **R2F6 — Activity cursors unbound, quarantine unfiltered (minor 6)**
  - [x] RED: foreign cursor restarts at zero, hidden quarantine absent from tree body
  - [ ] GREEN: activity.ts bound cursor, pane.ts drop quarantine field
  - [ ] Gate: make test-api-unit SCOPE=tests/unit/pane-activity.test.ts ENV=test-chatui-pane-api
- [ ] **Merge prep — delete BRANCH.md, push, CI green, update PR body**
