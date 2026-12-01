# Feature: Invite route platform contract N10-N26 (Pages-callable invitation)

## Objective
Ship DESIGN r5 Decision 3 frozen platform contract (lots N10-N26) on a fresh branch from `origin/main`: product binding, dispatch rule, validation, inviter authority, idempotent issue, quotas, status, revoke, fenced send, send-time outcomes, retention, admission at creation, settlement, abort rule, approval at issue, overlays entry, journey test. Invitation = approval; account approved at creation. Release B (Pages admission) is NOT in scope.

## Scope / Guardrails
- Scope limited to r5 lots N10-N26.
- No migration in this branch: custody tables land via PR #1103 (N1-N9); this branch reads them.
- Make-only workflow, no direct Docker commands.
- Root workspace `~/src/sentropic` is reserved for user dev/UAT (`ENV=dev`) and must remain stable.
- Branch development happens in isolated worktree `tmp/invite-route-b` on `feat/invite-route-platform`.
- Automated test campaigns run on `ENV=test-invite-route-a`, never on root `dev`.
- In every `make` command, `ENV=test-invite-route-b` must be passed as the last argument, with `API_PORT=9799 UI_PORT=5999 MAILDEV_UI_PORT=1899` every time.
- All new text in English.
- Release B and workspace lots W1a-W6 are forbidden in this branch.
- No Python, no secret, no prod or cluster action. No `make clean-all`. No legacy fallback.
- Copy only the four pure pieces from the built store (quota reservation, receipt decision, key parsing, status mapping); nothing else from `feat/invite-route-release-a`.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `api/src/db/schema.ts`
  - `api/src/config/env.ts`
  - `api/src/services/identity/cm-invite-*.ts`
  - `api/src/services/identity/cm-users.ts`
  - `api/src/services/identity/cm-transaction.ts`
  - `api/src/services/identity/cm-auth-binding.ts`
  - `api/src/services/identity/cm-host-scope.ts`
  - `api/src/services/identity/cm-membership.ts`
  - `api/src/services/identity/cm-auth-runtime.ts`
  - `api/src/services/identity/cm-auth-workspace.ts`
  - `api/src/services/scw-tem-client.ts`
  - `api/src/routes/namespaces/invitations/**`
  - `api/src/routes/namespaces/auth/cm-registration.ts` (hook call only: route through afterCmUserCreated, N22)
  - `api/src/routes/invitations.ts` (platform router, direct mount like the builder route per Decision 3; N11/N14/N16/N17 handlers)
  - `api/src/routes/auth/oauth.ts` (account policy only: invitation-aware role/status, N21)
  - `api/src/services/auth/service-client-provisioning.ts`
  - `api/src/app.ts` (mount registration only: import plus one route entry, like the builder route)
  - `api/src/index.ts` (sweep registration only: import plus one 30s interval, like the revocation drain)
  - `docs/secrets.md` (N25 product-client section only: scope, binding key, rotation, kill switch)
  - `api/tests/unit/invitations-*.test.ts`
  - `api/tests/api/invitations-*.test.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
  - `deploy/k8s/**` (N25 hands off to the k8s session; no edit here)
  - `apps/pages/**`
  - `apps/auth-idp/**`
  - `packages/**`
  - `packages/auth-hono/**`, `packages/auth-ui/**`
  - `e2e/**` (except `e2e/tests/02-invitations.spec.ts`, N26 only)
  - `ui/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (no new migration in this branch)
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop` (or `## Questions / Notes` if not yet migrated).

## Feedback Loop
- `attention`: r5 Low findings land here: (1) six audit kinds and actors named before N14; (2) revoke/supersession cancel the pending mail job inside the transaction (N14/N17); (3) 20-second TEM deadline with optional AbortSignal inside N18; (5) DPoP accepted or refused explicitly in the dispatch rule (N11).
- `note`: N16a runs 111 lines against the 110 cap (+1): the unknown-ID 404 assertion pins the design's unknown cell on the same miss path as the foreign ID, so cutting it would drop contract coverage for a line. No rollback needed.
- `clarification`: If the design is wrong or ambiguous on a behaviour-changing point, STOP and report with file:line instead of inventing behaviour.
- `note`: N25 needs scope exceptions for `deploy/k8s` and the Makefile test list, or a hand-off to the k8s session — decided at N25 time; no k8s edit happens before.
- `note`: second PR from main per Decision 4; copies only quota reservation, receipt decision, key parsing and status mapping from the built store.
- `exception`: BR1110-EX1 — touch `e2e/fixtures/provider-server.mjs` (Forbidden `e2e/**`): add `maildev` to the CI egress `localHosts`. Reason: N26 journey reads captured mail over maildev HTTP; the CI overlay patches global fetch and rejects hosts outside `localHosts`, where every other local compose double is already listed. Impact: tests may reach the local maildev fake only; no new outside egress, no prod impact. Rollback: drop the word; the CI journey fails again with `Unexpected CI egress: maildev`.
- `exception`: BR1110-EX2 — touch `.security/vulnerability-register.yaml` + `.security/audit-allowlist.json` (outside Allowed Paths): register `CVE-2026-124709` `libcrypto3`/`libssl3` `3.5.9-r1` e2e findings and `GHSA-37g9-w4hg-h9qr` (`ws` < 8.23.0, root dep locked at 8.21.3) as `accepted_temporary`. Reason: scanner/advisory drift after the branch base (main green 10:54, branch red 19:18+, same pinned inputs); rebuilding the e2e base and bumping the shared root `ws` + lockfile + re-qualification are outside this route PR. Impact: gates accept for one week; entries removed after a clean rescan/bump. Rollback: delete the entries.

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
- Rationale: N10-N26 is one ordered route on one worktree; one PR carries the whole platform contract (N21-N23 merge unit never split).

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- **Multi-branch**: no UAT on sub-branches; UAT happens only after integration on the main branch.
- UAT checkpoints must be listed as checkboxes inside each relevant lot (no separate UAT section).
- Execution flow (mandatory):
  - Develop and run tests in `tmp/invite-route-b`.
  - Push branch before UAT.
  - Run user UAT from root workspace (`~/src/sentropic`, `ENV=dev`).
  - Switch back to `tmp/invite-route-b` after UAT.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline**
  - [x] Read `rules/MASTER.md`, design r5 and REVIEW-r5.
  - [x] Worktree `tmp/invite-route-b` on `feat/invite-route-platform` from `origin/main`.
  - [x] Ports `API_PORT=9799 UI_PORT=5999 MAILDEV_UI_PORT=1899` with `ENV=test-invite-route-b` last on every make call.
  - [x] Scope boundaries listed; no exception needed yet (N25 decided at N25 time).
- [x] **Lot N10 — Product binding parser and env key**
  - [x] RED: well-formed entry unbound, malformed entries bind (module missing, import error).
  - [x] `parseInviteProductBindings` in `cm-invite-bindings.ts` plus `INVITE_PRODUCT_BINDINGS_JSON`; ≤16 entries with exactly `clientId`/`entryUrl`; raw-string `{id}` check (URL parser encodes braces); any malformed entry binds nothing.
  - [x] Tests: `api/tests/unit/invitations-binding.test.ts` new (13/13 GREEN).
  - [x] Lot gate GREEN: `make test-api-unit` 282 files / 2667 passed, `make typecheck-api` exit 0, `make lint-api` exit 0, `make scope-check` PASS C2. Ports API_PORT=9793 UI_PORT=5993 MAILDEV_UI_PORT=1893 ENV=test-invite-route-a.
- [x] **Lot N11 — Dispatch rule, scope, guarded router**
  - [x] N11a RED: 6 dispatch refusals witnessed on the unmounted path (all 404).
- [x] N11b: `invitations:issue` scope, dispatch rule with frozen order (DPoP accepted as the guard behaves), service guard, per-request binding, direct mount like the builder route.
- [x] Lot gate GREEN: `make test-api-unit` 282 files / 2667 passed, `make test-api-endpoints` 195 files / 2085 passed (dispatch 6/6), `make typecheck-api` exit 0, `make lint-api` exit 0, `make scope-check` PASS C2. Ports API_PORT=9793 UI_PORT=5993 MAILDEV_UI_PORT=1893 ENV=test-invite-route-a.
- [x] **Lot N12 — Body, key, and mailbox validation**
  - [x] N12a RED: validators missing (import error on the new spec).
  - [x] N12b: `cm-invite-validation.ts` — `InviteHttpError`, UUID key parsing (copied pure piece), mailbox rule mirroring the DB CHECK, exact `{email, inviter:{iss,sub}}` + optional locale with `iss` equal to I.
  - [x] Lot gate GREEN: `make test-api-unit` 283 files / 2671 passed, `make typecheck-api` exit 0, `make lint-api` exit 0, `make scope-check` PASS C2. Ports API_PORT=9793 UI_PORT=5993 MAILDEV_UI_PORT=1893 ENV=test-invite-route-a.
- [x] **Lot N13 — Inviter authority under locks**
  - [x] N13a RED: authority missing (import error on the new spec).
  - [x] N13b: `cm-invite-authority.ts` — `iss` check, subject lock, active account, verified custody profile, editor/admin roles; one `403 forbidden` for every cause.
  - [x] Lot gate GREEN: `make test-api-unit` 283 files / 2673 passed (authority 2/2), `make typecheck-api` exit 0, `make lint-api` exit 0, `make scope-check` PASS C2. Ports API_PORT=9793 UI_PORT=5993 MAILDEV_UI_PORT=1893 ENV=test-invite-route-a.
- [x] **Lot N14 — Idempotent issue with supersession (names audit kinds)**
  - [x] N14a RED: 6 issue flows witnessed on the unmounted route (all 404).
  - [x] N14b: `cm-invite-store.ts` — receipt decision (copied pure piece), race-safe reserve, supersession with in-transaction mail cancel, invitation + mail job, six audit kinds with inviter actor and client-only detail.
  - [x] N14c: `POST /` handler in the platform router — 415/400 envelope, authority + issue in one retried transaction, 202/409/403/503 mapping. Endpoint run found three wiring faults, all fixed: offer-before-receipt insert with supersede-first (open-offer unique index) plus orphan delete on key race; unknown-subject lock maps to 403; issue suite uses its own client fixture; audit reads `cm_identity_audit_events` like the bootstrap suite. One transient OOM (exit 137) on the unit scope, green on identical re-run. Gates on `ENV=test-invite-route-b` ports 9799/5999/1899: unit 60/60, endpoints 12/12, typecheck exit 0, lint exit 0.
- [x] **Lot N15 — Four quota reservations with hashed addresses**
  - [x] N15a RED: 5 quota boundaries witnessed without enforcement (all 202).
  - [x] N15b: deterministic quota fixtures — per-run address nonce, client-bucket reset, N14 file resets its own quotas. RED witnessed without enforcement (all boundaries accept).
  - [x] N15c: `cm-invite-quotas.ts` — inviter/hour 10, pair/day 3, recipient/day 5, client/hour 100, SHA-256 address keys, locked reserve with 429 + Retry-After and insert-race retry, wired after the receipt read. Gates on `ENV=test-invite-route-b` ports 9799/5999/1899: unit 62/62, endpoints 17/17, typecheck exit 0, lint 0 errors.
- [x] **Lot N16 — Service status with computed expiry**
  - [x] N16a RED: 4 status flows witnessed on the unmounted route (all 404); N16a runs 111 lines (+1 breach recorded above).
  - [x] N16b: `cm-invite-status.ts` — issuing-client read, computed `expired`, delivery mapping, 300/min read quota; witnesses fixed (expiry backdate preserves the 72h CHECK, read-bucket reset). Gates: unit, typecheck exit 0, lint 0 errors (route unwired, endpoints still RED).
  - [x] N16c: `GET /:id` wiring with the shared error envelope. Gates on `ENV=test-invite-route-b` ports 9799/5999/1899: endpoints 21/21, unit 64/64, typecheck exit 0, lint 0 errors.
- [x] **Lot N17 — Service revoke with fenced mail job**
  - [x] N17a RED: revoke, foreign/unknown/malformed 404, granted 409 witnessed without the route.
  - [x] N17b RED: ended-204 and 101st-revoke witnesses, per-test address tags, quota resets.
  - [x] N17c: `cm-invite-revoke.ts` — issuing-client revoke, 409 on granted, idempotent 204, pending-only mail cancel, 100/hour cap, `DELETE /:id` wiring; supersede cancel narrowed to pending (r5 Low 2). Gates on `ENV=test-invite-route-b` ports 9799/5999/1899: endpoints 26/26, unit 64/64, typecheck exit 0, lint 0 errors.
- [x] **Lot N18 — Claim, fenced send, 20s deadline**
  - [x] N18a RED: claim exclusivity, future-job silence, takeover fence, hanging TEM, sent+audit (import error).
  - [x] N18b RED: schedule pins, deadline const, TEM signal passthrough (import error + missing param).
  - [x] N18c: `cm-invite-delivery.ts` — claim/record/settle/schedule; TEM + mail `signal` (r5 Low 3). Gates: unit 68/68, typecheck exit 0, lint 0 errors (tick + sweep land in N18d; endpoint delivery tests still RED on the missing tick).
  - [x] N18d: tick + send with 20s deadline, 30s sweep registration. Gates on `ENV=test-invite-route-b` ports 9799/5999/1899: endpoints 31/31, unit 68/68, typecheck exit 0, lint 0 errors.
- [x] **Lot N19 — Send-time outcomes with inviter and client rechecks**
  - [x] N19a RED: revoked/expired/granted/demoted/unbound/unrecorded witnesses (claim succeeds where it must settle).
  - [x] N19b: claim-tx recheck under subject lock (dead cancel; demotion/unbind decline + audit) and unbound-client sweep decline; tick runs the sweep first. Gates on `ENV=test-invite-route-b` ports 9799/5999/1899: endpoints 38/38, unit 68/68, typecheck exit 0, lint 0 errors.
- [x] **Lot N20 — Retention in the same sweep**
  - [x] N20a RED: 30-day invitation+receipt+job delete, live-row survival, 2-day quota delete (no function).
  - [x] N20b: `runInviteRetentionSweep` (cascading deletes, counts) wired first in the tick. Gates on `ENV=test-invite-route-b` ports 9799/5999/1899: endpoints 41/41, unit 68/68, typecheck exit 0, lint 0 errors.
- [x] **Lot N21 — Admission decision at creation (bound read, no pool)**
  - [x] N21a RED: passkey flow under an open invitation yields pending today; deleted inviter yields ordinary pending; admission module missing (import error). Magic-link/federation share users.create + policy (same seam, covered by decision tests + existing flow suites).
  - [x] N21b: `cm-invite-admission.ts` — bound-tx locked read (address lock, FOR UPDATE, byte-ordered inviter locks, SQL-now expiry, missing/retired inviter skipped); oauth policy consults it (bootstrap first, unbound → ordinary). Gates on `ENV=test-invite-route-b` ports 9799/5999/1899: endpoints 43/43 (admission flipped to active guest), unit 69/69, typecheck exit 0, lint 0 errors.
- [x] **Lot N22 — Settlement in the composed hook (one merge unit)**
  - [x] N22a RED: approver/audit/grant missing, second account approved, demoted stays queued, bootstrap and neutral guards (today's behavior pinned; flips in N22d).
  - [x] N22b: shared locked read extracted in the admission module (no behavior change; N21 tests stay green). Gates: N21 admission tests green, typecheck exit 0, lint 0 errors.
  - [x] N22c: `cm-invite-settlement.ts` afterCmUserCreated (settle then provision) with hook swap; no approveAccount call. Endpoint settlement tests still RED (flips land in N22d). Gates: typecheck exit 0, lint 0 errors.
  - [x] N22d: settlement test flips (approver+audit+grant, no double approval) and remaining witnesses (demoted decline, bootstrap skip, neutral workspace). Gates on `ENV=test-invite-route-b` ports 9799/5999/1899: endpoints 48/48, unit 69/69, typecheck exit 0, lint 0 errors.
- [x] **Lot N23 — Abort rule with interleave and single timestamp (one merge unit)**
  - [x] N23a RED: direct-settlement aborts on revoked/demoted/unverified/non-guest and on read-only tx (no throw before).
  - [x] N23b: abort rule in settlement (active + no entitled/unverified/non-guest → identity_record_conflict, whole creation rolls back). Gates on `ENV=test-invite-route-b` ports 9799/5999/1899: endpoints 53/53, unit 69/69, typecheck exit 0, lint 0 errors.
- [x] **Lot N24 — Approval at issue with guest demotion**
  - [x] N24a RED: pending approval tests (no approval at issue; unverified/disabled/active untouched). N24a runs 149 lines against the 145 cap (+4: the exact 202-response and single-audit-with-detail assertions pin the design's identical-response and one-audit rules; cutting them would drop contract coverage). No rollback needed.
  - [x] N24b: approveInviteeAtIssue in the store (address lock first, pending+verified → active guest, approver + one audit with invitation+client, consumed_by; others untouched, identical 202). Gates on `ENV=test-invite-route-b` ports 9799/5999/1899: endpoints 57/57, unit 69/69, typecheck exit 0, lint 0 errors.
- [x] **Lot N25 — Binding key in both overlays plus secrets entry (hand-off if needed)**
  - [x] N25 docs: `docs/secrets.md` product-client section (scope, binding key + shape, per-tier provisioning, 90-day rotation, kill switch, audit query). No scope exception taken: `deploy/k8s/**` stays untouched (Forbidden).
  - [ ] N25 handoff (k8s session owns it): create the per-tier product clients (scope `invitations:issue`, tier issuer audience) with secrets in SealedSecrets + GH env secrets; add `INVITE_PRODUCT_BINDINGS_JSON` to the preprod + prod api ConfigMaps with the tier entry URLs; apply, restart api, verify with a scoped token issue + `GET` status on each tier. Tier hosts and client IDs need owner confirmation — not invented here.
- [x] **Lot N26 — Endpoint journey without product change**
  - [x] N26: `invitations-journey.test.ts` — token, issue, ticked mail captured from maildev, code+passkey sign-up, active guest with approver, status granted + consumed. Green on first run (all steps were already green; no product change per the lot).
- [ ] **Lot N — Final validation**
  - [ ] Typecheck and Lint.
  - [ ] Retest API.
  - [ ] No package version bump: no `packages/*/src/**` changed in this branch.
  - [ ] Final gate step 1: open PR using `BRANCH.md` text as PR body (source of truth).
  - [ ] Final gate step 2: run/verify branch CI on that PR and resolve remaining blockers.
  - [ ] Final gate step 3: once CI is `OK`, conductor merges; this branch keeps `BRANCH.md` until merge.
