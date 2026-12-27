# Feature: Phone answers on the Remote site

## Objective

- [x] Let the active phone controller answer a qualified workstation request once through `POST /api/v1/chat/sessions/:sessionId/answers`.
- [x] Withdraw stale offers across views and reconcile native receipts without resending an answer.

## Scope / Guardrails

- [x] Integrate `origin/main` at `4d2f630a6b` in `tmp/cm-join` on `feat/remote-phone-answers-site`.
- [x] Keep main's release pins, card presentation, and read-only behavior for requests without qualified context.
- [x] Leave the index and merge commit to the owner.
- [x] Use Make in `ENV=test-answers-site` with `ENV` last and reserved ports `9250`, `5450`, and `1350`.

## Branch Scope Boundaries (MANDATORY)

- [x] **Allowed Paths (implementation scope)**
  - [x] `BRANCH.md`, `.h2a/REPORT-ANSWERS-SITE.md`, `packages/remote/README.md`, `packages/remote/equivalence.json`
  - [x] `packages/remote/src/audit/broker.ts`, `packages/remote/src/broker/broker.ts`, `packages/remote/src/broker/chat-watch.ts`, `packages/remote/src/chat/**`
  - [x] `packages/remote/src/server/chat-command-routes.ts`, `packages/remote/src/server/chat-stream.ts`, `packages/remote/src/server/remote.ts`
  - [x] `packages/remote/src/ui/chat/answers.ts`, `packages/remote/src/ui/chat/feed.ts`, `packages/remote/src/ui/chat/session.ts`, `packages/remote/src/ui/i18n/messages.ts`
  - [x] `packages/remote/tests/**` for phone-answer coverage
- [x] **Forbidden Paths (must not change in this branch)**
  - [x] `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `plan/NN-BRANCH_*.md`
  - [x] `packages/cluster-mesh/**`, `packages/contracts/**`, `packages/remote/src/ui/chat/request.ts`
- [x] **Conditional Paths (allowed only with explicit exception)**
  - [x] `api/drizzle/*.sql`, `.github/workflows/**`, `packages/remote/package.json`
- [x] **Exception process**
  - [x] Record a BRxx-EXn entry with reason, impact and rollback in the feedback loop before expanding scope.

## Feedback Loop

- [ ] Restore the required disk headroom and make the locked test dependencies available before qualifying the full Remote suite.
- [ ] Use an approved disposable PostgreSQL setup compatible with the one-container limit for the database suites.

## AI Flaky tests

- [x] Require passing synthetic tests without increasing timeouts or accepting failures as flaky.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- [x] Use one worktree and one integrated check cycle for this merge.

## UAT Management (in orchestration context)

- [ ] Qualify the integrated commit in preproduction on cluster-mesh 0.55.2 after CI passes.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline and constraints**
  - [x] Verify the branch and merge target, read the template and review the Make targets.
  - [x] Compare cluster-mesh and contracts to the merge target.
- [x] **Lot 1 — Answers route and client integration**
  - [x] Merge the private package manifest, relocation inventory, answer state and session layout.
  - [x] Review capture source, grant revision, browser session, control epoch, link and native receipt checks.
  - [x] Preserve the answer and request renderer interfaces and document the session route.
- [ ] **Lot 2 — Validation**
  - [x] Run the install-free chat route, command, watch, journal, projection and audit suites.
  - [ ] Verify `typecheck-remote` and the full `chat-answers.test.ts`, `chat-answers-ui.test.ts`, `chat-ui.test.ts`, `step-up-and-authorizer.test.ts`, and `control-withdrawal.test.ts` suites.
  - [ ] Run the disposable audit, step-up, control-state and migration PostgreSQL suites.
  - [ ] Verify the final tree in CI.
- [ ] **Lot 3 — Preproduction trial**
  - [ ] Qualify Bash, Edit, Write, WebFetch and one ordered single-choice question on the installed workstation.
  - [ ] Verify local-only cards, withdrawal during an answer, control transfer, sign-out, and receipt recovery after a phone reconnect.
  - [ ] Record the candidate identity and operator sign-off before release.
