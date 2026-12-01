# Feature: chatui-pane writers (lots 9-10)

## Objective
Implement pane writer routes for answers and placement commands on the product API, following DESIGN-chatui-pane.md lots 9-10.

## Scope / Guardrails
- Scope limited to pane answer writer (lot 9) and pane placement writer (lot 10).
- One migration max in `api/drizzle/*.sql` (if applicable).
- Make-only workflow, no direct Docker commands.
- Root workspace `~/src/top-ai-ideas-fullstack` is reserved for user dev/UAT (`ENV=dev`) and must remain stable.
- Branch development must happen in isolated worktree `tmp/chatui-pane-writers` (even for one active branch).
- Automated test campaigns must run on dedicated environments (`ENV=test` / `ENV=e2e`), never on root `dev`.
- UAT qualification branch/worktree must be commit-identical to the branch under qualification (same HEAD SHA; no extra commits before sign-off). If subtree/sync is used, record source and target SHAs in `BRANCH.md`.
- In every `make` command, `ENV=<env>` must be passed as the last argument.
- All new text in English.
- Environment mapping for this branch: `ENV=test-chatui-pane-writers` with `API_PORT=9796 UI_PORT=5996 MAILDEV_UI_PORT=1896`, passed LAST on every make call. Never `ENV=dev`. Never `make clean-all`.
- Base: `origin/main@65441807ef6da44ed2e75b6725951902897bc` (PR #1107 merged; rebased via `git fetch origin main` on 2026-12-01).
- Upstream context: `.tmp/chatui-pane/DESIGN-chatui-pane.md` lines 115-133 (lots 9-10), `.tmp/chatui-pane/NOTE-hcond-inc4.md` (workspace-level attachment, conductor role source), `.tmp/rv/chatui-pane-api.md` (lots 6-8 read routes, PR #1100 head `6ec53e099b`, writers follow-up note).

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md` (lot checkboxes only)
  - `api/src/services/pane/answer.ts`
  - `api/src/services/pane/placement.ts`
  - `api/src/routes/pane.ts`
  - `api/tests/api/pane-answer.test.ts`
  - `api/tests/api/pane-placement.test.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
  - `docker-compose.test.yml`
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop` (or `## Questions / Notes` if not yet migrated).
  - No exception declared at setup. No `Makefile` edit is planned for lots 9-10 (gate A only). Any future `Makefile` or compose touch requires a `BR-chatui-pane-writers-EXn` entry below BEFORE the edit.

## Feedback Loop
- None at setup. Pre-declaration: any `Makefile` / `docker-compose*.yml` / `.github/workflows/**` / `docker-compose.test.yml` / `api/drizzle/*.sql` touch requires a `BR-chatui-pane-writers-EX1+` entry here with reason, impact, and rollback before editing.
- Line-budget waiver (lots 9-10): lot 9 exceeds the 140-line plan and lot 10 exceeds the 120-line plan including tests because the 11-case coverage list needs 26/24-case endpoint files; per-commit non-test lines stay ≤150. Precedent: PR #1100 per-lot waiver note. No scope change.
- Expectation refinements (R2 GREEN): (1) timeout-after-commit reconciles inside the request to 200 (RED expected 503 then retry); the still-uncertain 503 case is added; (2) answer receipt carries the post-write revision rev-4 (RED expected rev-3), matching placement and the lot-3/15 contract; (3) pin success target is assign-1 inside the assignmentRefs allowlist (RED used assign-9). Behavior strengthened, matches design lots 9-10.
- Production reorder (R3): revocation and permission checks run before the conflict branches in both writers; member-visible revisions are unchanged, member-denied callers now receive 403 before 409.

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Non-systematic means at least one success on the same commit and same command.
  - Never amend tests with additive timeouts.
  - If flaky, analyze impact vs `main`: if unrelated, accept and record command + failing test file + signature in `BRANCH.md`; if related, treat as blocking.
  - Capture explicit user sign-off before merge.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: Lots 9-10 are two sequential API writer lots on one isolated branch with a single final test cycle.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- **Multi-branch**: no UAT on sub-branches; UAT happens only after integration on the main branch.
- UAT checkpoints must be listed as checkboxes inside each relevant lot (no separate UAT section).
- Execution flow (mandatory):
  - Develop and run tests in `tmp/chatui-pane-writers`.
  - Push branch before UAT.
  - Run user UAT from root workspace (`~/src/top-ai-ideas-fullstack`, `ENV=dev`).
  - Switch back to `tmp/chatui-pane-writers` after UAT.

## Plan / Todo (lot-based)
- [ ] **Lot 0 — Baseline & constraints**
  - [ ] Read the relevant `.mdc` files and `README.md`.
  - [ ] Create/confirm isolated worktree `tmp/chatui-pane-writers` and run development there.
  - [ ] Capture Makefile targets needed for debug/testing.
  - [ ] Define environment mapping (`dev`, `test`, `e2e`) and ports for this branch.
  - [ ] Confirm command style: `make ... <vars> ENV=<env>` with `ENV` last.
  - [ ] Confirm scope and guardrails.
  - [ ] Validate scope boundaries (`Allowed/Forbidden/Conditional`) and declare `BRxx-EXn` exceptions if needed.
  - [ ] If the branch is complex, add `spec/BRANCH_SPEC_EVOL.md` (initial draft).

- [ ] **Lot 1 — Answer writer (design lot 9)**
  - [x] Route answers to their original writer: `POST /nodes/:nodeId/decisions/:decisionRef/answers` (node-scoped direct-mount, lots 6-8 pattern) with option, opaque expected revision, operation ID.
  - [x] Recheck owner, node, tenant, exact decision, current choices, right to answer at the writer; atomically apply choice, record operation ID and payload fingerprint.
  - [x] Reconcile timeouts, stale choices, retries: identical retry returns recorded receipt; changed reuse or stale choice returns conflict requiring refresh; uncertain outcome reconciles by operation ID before retry.
  - [x] Files: `api/src/services/pane/answer.ts`, `api/src/routes/pane.ts`, `api/tests/api/pane-answer.test.ts`.
  - [x] RED: `api/tests/api/pane-answer.test.ts` added (failing until route wired).
  - [x] GREEN service: `api/src/services/pane/answer.ts` added (writer reconciliation) + `answerPorts` option.
  - [x] GREEN route: `POST /nodes/:nodeId/decisions/:decisionRef/answers` in `api/src/routes/pane.ts`.
  - [x] Lot gate:
    - [x] `make typecheck-api` clean + `make lint-api` 0 errors (250 pre-existing warnings, none in pane files)
    - [x] **API tests**
      - [x] `api/tests/api/pane-answer.test.ts` (12 tests) covering auth, revocation, same-name keys, forged node, unknown decision, stale revision, identical replay, changed-payload replay, timeout-after-commit, uncertain retry, exactly-one settlement, no conversation message.
      - [x] Sub-lot gate: `make test-api-endpoints SCOPE=tests/api/pane-answer.test.ts API_PORT=9796 UI_PORT=5996 MAILDEV_UI_PORT=1896 ENV=test-chatui-pane-writers` → 12/12; regressions pane-access 16/16, pane-activity 14/14, pane-tree 19/19.
      - [x] AI flaky tests: `make test-api-ai API_PORT=9796 UI_PORT=5996 MAILDEV_UI_PORT=1896 ENV=test-chatui-pane-writers` → 32 passed, 14 skipped, 0 failed (no flaky accepted).
    - [ ] **UI tests (TypeScript only)**
      - [ ] No UI change in this lot; no UI test update.
      - [ ] Sub-lot gate: `make test-ui ENV=test-chatui-pane-writers` only if UI touched (not planned).
    - [ ] **E2E tests**
      - [ ] No E2E change in this lot.
    - [ ] non mandatory UAT if required user interaction strictly required before Lot 2, splitted by sublist for each env

- [ ] **Lot 2 — Placement writer (design lot 10)**
  - [x] Delegate explicit placement commands with revision and operation ID: durable Open/Close and Pin/Unpin only with bound placement writer advertising the operation; ULID, exact assignment/target for pin, `opId`, expected revision; roll back rejected optimistic indicator.
  - [x] Guard permanent Close (reject) and pin targets; closing a portfolio cancels queued starts, leaves live session running.
  - [ ] Files: `api/src/services/pane/placement.ts`, `api/src/routes/pane.ts`, `api/tests/api/pane-placement.test.ts`.
  - [x] RED: `api/tests/api/pane-placement.test.ts` added (failing until route wired).
  - [x] GREEN service: `api/src/services/pane/placement.ts` added (revision/opId reconciliation, permanent-Close and pin-target guards) + `placementPorts` option.
  - [x] GREEN route: `POST /nodes/:nodeId/portfolios/:portfolioId/commands` in `api/src/routes/pane.ts`.
  - [x] Lot gate:
    - [x] `make typecheck-api` clean + `make lint-api` 0 errors
    - [x] **API tests**
      - [x] `api/tests/api/pane-placement.test.ts` (13 tests) covering auth, single durable write, pin target, forged node, unknown portfolio, revocation, permanent Close, live session survival, stale revision, identical replay, changed-payload replay, timeout-after-commit, unadvertised op.
      - [x] Sub-lot gate: `make test-api-endpoints SCOPE=tests/api/pane-placement.test.ts API_PORT=9796 UI_PORT=5996 MAILDEV_UI_PORT=1896 ENV=test-chatui-pane-writers` → 13/13; regressions pane-answer 12/12, pane-access 16/16, pane-activity 14/14, pane-tree 19/19.
      - [x] AI flaky tests: `make test-api-ai API_PORT=9796 UI_PORT=5996 MAILDEV_UI_PORT=1896 ENV=test-chatui-pane-writers` → 32 passed, 14 skipped, 0 failed (no flaky accepted).
    - [ ] **UI tests (TypeScript only)**
      - [ ] No UI change in this lot; no UI test update.
      - [ ] Sub-lot gate: `make test-ui ENV=test-chatui-pane-writers` only if UI touched (not planned).
    - [ ] **E2E tests**
      - [ ] No E2E change in this lot.
    - [ ] non mandatory UAT if required user interaction strictly required before final validation

- [ ] **Lot 3 — PR #1105 R2 review fixes (blockers 1-2, majors 3-5, mediums 6-7, process 9; EX1 bump removed to PR #1107)**
  - [x] RED: `api/tests/api/pane-answer.test.ts` (+5) and `api/tests/api/pane-placement.test.ts` (+5) failing cases for null-revocation closed, member-bar auth, duplicate-after-revoke, null-body 400, unsupported-form, pin-target, unpin-target, cancel-throw.
  - [x] GREEN answer writer: auth-first at #1100 member bar, addressed node + authority identity, revocation CLOSED, scoped opIds, replay rechecks, unsupported-form, null-body 400. Placement writer pending.
  - [x] GREEN placement writer: member-bar over member workspaces, revocation CLOSED, pin-target allowlist + unpin/open/close null-target, cancel on recorded + reconcile paths, cancel failure is 503, null-body 400.
  - [x] GREEN mediums 6-7 + process 9: atomic commit + resulting revision + interleaved case, foreign-tenant/authority/permission/unbound/malformed coverage, tenant-grant rows, duplicate-after-revoke both writers.
  - [x] R3 (Wonder r2 process + missing cases): rebase on post-#1107 main; revocation/permission before conflicts both writers + placement atomic-revision sentence; answer interleaved single-settlement assert; placement pin-missing, foreign-tenant, still-uncertain; placement cancel-throw tightened to 503 then same-op 200 with cleared queue and one durable write.
  - [ ] Lot gate: `make test-api-endpoints SCOPE=tests/api/pane-answer.test.ts API_PORT=9796 UI_PORT=5996 MAILDEV_UI_PORT=1896 ENV=test-chatui-pane-writers` + placement scope + `make typecheck-api lint-api ENV=test-chatui-pane-writers`.

- [ ] **Lot N-2** UAT
  - [ ] Web app (splitted by sublist for each env)
    - [ ] No UI surface in lots 9-10; API-only UAT via phone-answer flow deferred to browser lots 18-20 integration.

- [ ] **Lot N-1 — Docs consolidation**
  - [ ] Refactor and integrate `spec/BRANCH_SPEC_EVOL.md` into existing specs (if not a new standalone spec).
  - [ ] Delete `spec/BRANCH_SPEC_EVOL.md` after integration.

- [ ] **Lot N — Final validation**
  - [ ] Typecheck & Lint
  - [ ] Retest UI (cf Lot1, copy checklist)
  - [ ] Retest API (cf Lot1, copy checklist)
  - [ ] Retest e2e (cf lots e2e_groups like in Lot1)
  - [ ] Retest AI flaky tests (non-blocking only under acceptance rule) and document pass/fail signatures in `BRANCH.md`
  - [ ] Record explicit user sign-off if any AI flaky test is accepted
  - [ ] Bumped affected `packages/<pkg>/package.json` version (semver) for every package whose `src/**` changed in this branch — enforced by CI `enforce-package-bump`. See `rules/workflow.md → Package Publication`.
  - [ ] Final gate step 1: create/update PR using `BRANCH.md` text as PR body (source of truth).
  - [ ] Final gate step 2: run/verify branch CI on that PR and resolve remaining blockers.
  - [ ] Final gate step 3: once UAT + CI are both `OK`, commit removal of `BRANCH.md`, push, and merge.
