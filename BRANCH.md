# Feature: STP — session-turn credential, authorization and host wiring

## Objective
Deliver the sentropic side of the owner's custom CLI `stp`: a resource-scoped Bearer access token carrying `session:turn:submit` or `session:turn:read`, an operation-aware turn authorizer reusing the existing JWKS verification, the `stp` IdP client registration, `POST /api/v1/auth/session/turn/v1/lease`, `GET /api/v1/auth/session/turn/v1/sessions`, and the production host wiring that replaces `turns: null`, while the v1.1 session-turn wire contract stays frozen.

## Scope / Guardrails
- Scope limited to the session-turn authorization, lease and session-discovery surface of the product API.
- Make-only workflow, no direct Docker commands; every command ends with `ENV=test-stp-auth`.
- Tests run on `ENV=test-stp-auth` only, never `ENV=dev`; API stack ports are `API_PORT=9015 UI_PORT=5215 MAILDEV_UI_PORT=1115`.
- Changes are atomic commits (~150 changed lines), `git add <explicit files>` then `make commit MSG="..."`.
- No push from this branch.
- No Python; no secret value in code, tests, fixtures or logs.
- The v1.1 wire contract is frozen: `sessionTurnPaths` and `packages/cluster-mesh/tests/conformance/session-turn.json` are not edited.
- Test timeouts are never raised and assertions are never weakened.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `api/src/services/chat/**`
  - `api/src/routes/namespaces/session*.ts`
  - `api/src/services/auth/**`
  - `api/tests/**`
  - `packages/cluster-mesh/src/sessions/**`
  - `packages/cluster-mesh/tests/**`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
  - `api/drizzle/**`
  - `packages/cluster-mesh/src/sessions/turn.ts` (`sessionTurnPaths` frozen) and `packages/cluster-mesh/tests/conformance/session-turn.json`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/src/app.ts` (route registry entry for the new session-turn paths)
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `STP-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- `attention`: the worktree shipped a stale `BRANCH.md` (RM-E cluster-mesh content) inherited from the base commit; it is replaced here by the STP launch scope. Impact: none on code; rollback: restore the base file.
- `attention`: no migration path is allowed, so the pilot lease is anchored on the durable `control.session_workspace_bindings` row (`updated_at` + 1800 s, renewed by a version-bumping compare-and-set) instead of a dedicated lease table. Impact: a detach or end also invalidates the lease (refused anyway by `status !== 'attached'`); rollback: introduce the dedicated table in the hardening lot.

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
- Rationale: one lane works this worktree; the six increments are sequential and share one wire contract.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only.
- UAT checkpoints are checkboxes inside the lots.
- No push happens from this branch, so UAT runs on the merged branch.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Confirm worktree `tmp/stp-turn-auth`, branch `feat/stp-session-turn-auth`, clean `git status`.
  - [x] Confirm no leftover bundle/patch/git copy from a previous sandboxed run.
  - [x] Confirm ports 9015 / 5215 / 1115 are free before any stack start.
  - [x] Read `rules/MASTER.md`, `plan/BRANCH_TEMPLATE.md`, DESIGN-r2 (sections 2–5) and OWNER-DECISIONS.

- [x] **Lot S1 — Pre-stream ownership, generation check and operation-aware auth seam**
  - [x] RED `packages/cluster-mesh/tests/session-turn-stream.spec.ts`: `404` on an unknown turn and `403` on a cross-generation `stream`, both as JSON before any `text/event-stream` open, plus the exported path-to-operation seam.
  - [x] Implement `preflight` on the route ports, the path-to-operation mapper and the api host preflight.
  - [x] Lot gate: `make test-cluster-mesh SCOPE=packages/cluster-mesh/tests/session-turn-stream.spec.ts ENV=test-stp-auth` — 5 passed, exit 0.

- [x] **Lot S2 — JWT resource and scope turn authorizer with audit**
  - [x] RED `api/tests/unit/session-turn-authorizer.test.ts`: Pages `aud` refusal, `read` token refused on `submit`/`cancel`, `submit` token allowed on `cancel`, stale generation, expired lease, non-member, unowned binding, and a token-free audit record.
  - [x] Implement `api/src/services/chat/session-turn-authorizer.ts` on the existing `@sentropic/mcp-auth` verification.
  - [x] Lot gate: `make test-api-unit SCOPE=tests/unit/session-turn-authorizer.test.ts ENV=test-stp-auth` — 6 passed.

- [x] **Lot S3 — IdP turn resource and the two scopes for the `stp` client**
  - [x] RED test on the `stp` OAuth client registration: the turn resource and both scopes are allowed, unknown scopes are refused.
  - [x] Implement in `api/src/services/auth/**`.
  - [x] Lot gate: `make test-api-unit SCOPE=tests/unit/auth/session-turn-client-seed.test.ts ENV=test-stp-auth` — 4 passed.

- [x] **Lot S4 — Lease endpoint**
  - [x] RED test: new session lease, `--resume` renewal returning the current `generationId`, `read`-token rejection, cross-principal hijack refusal.
  - [x] Implement `POST /api/v1/auth/session/turn/v1/lease`.
  - [x] Lot gate: `make test-api-unit` on the increment suite — passed.

- [x] **Lot S5 — Production host wiring, real quota and budget**
  - [x] RED test: product turns are wired (no `503 session_turn_unavailable`), `auth-idp` stays `404`, quota and budget limits are real.
  - [x] Implement `api/src/services/chat/session-turn-wiring.ts` and mount it on `product`.
  - [x] Lot gate: `make test-api-unit SCOPE=tests/unit/session-turn-wiring.test.ts ENV=test-stp-auth` — 5 passed.

- [x] **Lot S6 — Session list endpoint**
  - [x] RED test: workspace sessions ordered by last activity for the caller and workspace, `read` token accepted, cross-principal sessions absent.
  - [x] Implement `GET /api/v1/auth/session/turn/v1/sessions`.
  - [x] Lot gate: `make test-api-unit SCOPE=tests/unit/session-turn-sessions.test.ts ENV=test-stp-auth` — 4 passed.

- [x] **Lot S7 — Final validation**
  - [x] `make typecheck-api ENV=test-stp-auth` — exit 0
  - [x] Scoped API tests of every increment — 7 files, 30 tests passed.
  - [x] `make typecheck-cluster-mesh ENV=test-stp-auth` — exit 0
  - [x] `make check-no-python ENV=test-stp-auth` — ZERO PYTHON OK
  - [x] `make scope-check ENV=test-stp-auth` — PASS C2
  - [x] `REPORT-S.md` written with RED evidence, commits, literal gate results and the `stp` client contract.
