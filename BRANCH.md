# Feature: Invite route Release A re-cut, PR #1103 (platform custody N1-N9)

## Objective
Ship PR #1103 as DESIGN r5 Decision 4 lots N1-N9: one migration (0050, four custody tables with database constraints), pure helpers (window/disposition, single mail template, fingerprint), zero package changes. Invitation = approval and the platform contract land in the second PR (N10-N26). Release B (Pages admission) is NOT in scope.

## Scope / Guardrails
- Scope limited to r5 lots N1-N9 (cherry-picked from `feat/invite-route-release-a`, store/route hunks dropped: the session route and store live on the feature branch for W1a/W1b).
- One migration in `api/drizzle/*.sql` (0050 edited in place; PR unmerged, disposable DBs only).
- Make-only workflow, no direct Docker commands.
- Root workspace `~/src/sentropic` is reserved for user dev/UAT (`ENV=dev`) and must remain stable.
- Branch development happens in isolated worktree `tmp/invite-route-pr1` on `feat/invite-route-release-a-pr1`.
- Automated test campaigns run on `ENV=test-invite-route-a`, never on root `dev`.
- In every `make` command, `ENV=test-invite-route-a` must be passed as the last argument, with `API_PORT=9793 UI_PORT=5993 MAILDEV_UI_PORT=1893` every time.
- All new text in English.
- Release B (Pages admission) is forbidden in this branch.
- No Python, no secret, no prod or cluster action. No `make clean-all`. No legacy fallback.
- Mail locale: single invitation template, French default with `locale: "en"` English variant per Decision 1; existing French templates untouched.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `api/src/db/schema.ts`
  - `api/drizzle/meta/_journal.json`
  - `api/src/services/identity/cm-invite-rotation.ts`
  - `api/src/services/identity/cm-invite-idempotency.ts`
  - `api/src/services/identity/cm-invite-mail.ts`
  - `api/src/services/identity/cm-auth-mail.ts`
  - `api/tests/unit/invitations-*.test.ts`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
  - `deploy/k8s/**`
  - `apps/pages/**`
  - `apps/auth-idp/**`
  - `packages/**` (reverted to main; Release A changes no package)
  - `api/src/routes/**`, `api/src/app.ts` (session route lives on the feature branch for W1a/W1b)
  - `api/src/services/identity/cm-invite-store.ts` (rebuilt in N14 on the second PR)
  - `packages/auth-hono/**`, `packages/auth-ui/**`
  - `e2e/**`, `ui/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/0050_invite_route_a1.sql` (max 1 file, BR02-EX1 only)
  - `package-lock.json`, `api/package-lock.json`,
    `packages/cluster-mesh/tests/packaging/fixtures/**` (BR02-EX2 revert to main only)
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop` (or `## Questions / Notes` if not yet migrated).

## Feedback Loop
- `attention`: Mail locale flagged per task brief. Single invitation template, French default with `locale: "en"` English variant per Decision 1; existing French templates unchanged.
- `attention`: REVIEW-r5 Low findings touching N1-N9: (6) N7 witness covers spaced/control/non-ASCII, granted-without-consumer and cm-role-outside-set inserts; (7) PR-body witness wording corrected (unit-level for former A1-A7 helpers, DB-level for N7-N9). Findings 1-5 land with N11-N19/W2-W3 on the second PR.
- `clarification`: If the design is wrong or ambiguous on a behaviour-changing point, STOP and report with file:line instead of inventing behaviour.
- `BR02-EX1`: edit conditional `api/drizzle/0050_invite_route_a1.sql` plus `api/drizzle/meta/_journal.json` in place (same file, no new migration). Reason: N1/N2 drop proof/claim tables, N7-N9 rework custody with DB vocabularies and constraints. Impact: additive migration only on disposable test DBs; PR unmerged. Rollback: restore 0050 from origin/main and remove the journal entry.
- `BR02-EX2`: revert `package-lock.json`, `api/package-lock.json` and `packages/cluster-mesh/tests/packaging/fixtures/**` to `origin/main` (same tree, no new package content). Reason: N4 removes the 0.27.3 bump; Release A changes no package. Impact: `packages/` byte-identical to main. Rollback: re-apply the branch packages diff.
- `note`: PR #1103 review findings closed in this re-cut: A6 formatter replaced by the single template (N3+N6, locale validated strictly); proof generation dropped with the table (N1); one-open-offer index replaced by the coalesce form (N7); receipts/outbox columns and FKs (N8/N9); witnesses are DB-level for N7-N9 (missing columns 42703 on RED) and unit-level for N5/N6/N8-fingerprint; vocabularies are CHECKs (N7-N9); N9a trimmed to 108 lines after a local-only 113-line cut; the namespace entry never existed on this branch (session route is feature-branch only), so `packages/contracts` is untouched; unknown mail kinds refused by the locale check.
- `note`: N9a first cut measured 113 changed lines vs the 110 cap; trimmed to 108 with an offer-insert helper via local-only reset before push (no shared history rewritten).
- `note`: first-cut cap breaches recorded on the feature branch (BRANCH.md +284, A2 157 vs 120) stay recorded there; this branch keeps every lot under its r5 cap except N8 (159 vs 120) and N9 (141 vs 110) on the additions-plus-deletions reading across their RED/GREEN pairs, accepted as overruns.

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
- Rationale: Release A is one ordered route with strict lot order and one worktree; a stack of small PRs from the same branch head keeps one test cycle per PR.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- **Multi-branch**: no UAT on sub-branches; UAT happens only after integration on the main branch.
- UAT checkpoints must be listed as checkboxes inside each relevant lot (no separate UAT section).
- Execution flow (mandatory):
  - Develop and run tests in `tmp/invite-route-a`.
  - Push branch before UAT.
  - Run user UAT from root workspace (`~/src/sentropic`, `ENV=dev`).
  - Switch back to `tmp/invite-route-a` after UAT.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & re-cut**
  - [x] Read `rules/MASTER.md`, design r5 and both reviews; merged `origin/main` into this branch.
  - [x] Worktree `tmp/invite-route-pr1` on `feat/invite-route-release-a-pr1`; ports `API_PORT=9793 UI_PORT=5993 MAILDEV_UI_PORT=1893`, `ENV=test-invite-route-a` last.
  - [x] Scope narrowed to N1-N9; BR02-EX1 (0050 in place) and BR02-EX2 (locks revert to main) declared.
  - [x] Cherry-picked N1-N9 from the feature branch (store/route hunks dropped; namespace entry never existed here).
- [x] **Lot N1 — Drop proofs and generation**
  - [x] RED: schema still finds `invite_proofs`, `proof_generation` or the digest-link helper.
  - [x] Tests: custody helper and test deleted; absence verified by file and schema search.
- [x] **Lot N2 — Drop claims and browser binding**
  - [x] RED: schema still finds `invite_claims` or `invite_browser_tx`.
  - [x] Tests: claims helper and test deleted; absence verified.
- [x] **Lot N3 — Restore mail to main, delete three-kind test**
  - [x] RED: formatter renders three English kinds, one with a target name.
  - [x] `cm-auth-mail.ts` byte-identical to main; three-kind test deleted.
- [x] **Lot N4 — Revert cluster-mesh bump and lease helper**
  - [x] RED: `packages/` differs from main (9 files, 0.27.3, helper, kinds, fixtures).
  - [x] Helper and its spec deleted; contract kinds, changelog, version, fixtures, lockfiles restored; `packages/` byte-identical to main.
- [x] **Lot N5 — Single window and disposition function**
  - [x] RED: six-hour delay after a fifth failure while disposition revokes; retry scheduled past expiry (4 failed on the new spec).
  - [x] `INVITE_WINDOW_MS` plus `inviteDeliveryDisposition` (1/5/30/120 min, stop at fifth, stop at/after expiry); `invitations-rotation.test.ts` 4/4.
- [x] **Lot N6 — Single invitation template both locales**
  - [x] RED: French default missing (module missing, import error).
  - [x] `cm-invite-mail.ts` French default + `en` variant, escaped HTML, `YYYY-MM-DD HH:mm UTC`; `invitations-invite-mail.test.ts` 4/4.
- [x] **Lot N7 — invite_offers custody with DB constraints**
  - [x] RED: 19 failed (columns absent, 42703; no CHECK vocabularies in 0050).
  - [x] Registry/state/locale vocabularies, mailbox rule, issuer form, nullability, coalesce unique index, 72h expiry equality; `invitations-offers-custody.test.ts` 19/19.
- [x] **Lot N8 — invite_receipts keyed to invitation plus fingerprint**
  - [x] RED: 4 failed (offer linkage absent, 42703).
  - [x] Offer PK/FK with cascade, unique inviter/key, 64-hex body hash; fingerprint pins registry/client/locale; receipts 4/4, fingerprint 3/3.
- [x] **Lot N9 — invite_outbox single job plus invite_limits**
  - [x] RED: 6 failed (columns absent; one bad row accepted on the old schema).
  - [x] Fenced single job per invitation (state/attempts/claim CHECKs) plus count floor; `invitations-outbox-custody.test.ts` 6/6.
- [x] **Lot gate PR — full verification on this branch**
  - [x] `make test-publishable-manifests` exit 0, `make test-cluster-mesh` exit 0, `make test-api-unit` 291 files / 2702 passed, `make db-migrate` applied.
  - [x] `make typecheck-api` exit 0, `make lint-api` exit 0, `make scope-check` PASS C2. Ports API_PORT=9793 UI_PORT=5993 MAILDEV_UI_PORT=1893 ENV=test-invite-route-a.
  - [x] r2 review fixes (findings 2/4/5/6): ordinal disposition with fifth-failure/expired stops, schema mirrors 0050, echo test dropped, exact mail bodies. Finding 3 recorded above; finding 1 via PR title/body update.
  - [ ] Push and watch PR #1103 CI; conductor reviews and merges, never self-merge.
- [ ] **Lot N — Final validation**
  - [ ] Typecheck and Lint.
  - [ ] Retest API.
  - [ ] PR body from `BRANCH.md` lots above; CI green on the PR.
  - [ ] No package version bump: no `packages/*/src/**` changed in this branch.
  - [ ] Once CI is `OK`, conductor merges; this branch keeps `BRANCH.md` until merge.
- [ ] **Lot A19+ — Not in this PR (second PR carries N10-N26)**
