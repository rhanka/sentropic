# Feature: Remote control lasts while the owner types

## Objective
Once the owner has taken control of a session in Remote, control lasts until 15 minutes pass without input, inside the 8-hour site session. It no longer ends 5 minutes after the passkey confirmation.

## Scope / Guardrails
- Scope limited to `packages/remote/**` and `BRANCH.md`. `packages/auth-hono` needs no change and no release.
- The passkey proof stays short-lived (300 s), bound to one connection and single-use.
- Workstation enrolment, the anomaly ceremony, revocation and kill are unchanged.
- No h2a change: the published clients 0.98.13-rc.6 and rc.16 already enforce the 15-minute idle release and the 30-second grace.
- Make-only workflow, no direct Docker commands, `DOCKER_CONTEXT=kiri`.
- `API_PORT=8744 UI_PORT=5144 MAILDEV_UI_PORT=1044`; environments `test-remote-control*` and `e2e-remote-control*`, never `ENV=dev`.
- In every `make` command, `ENV=<env>` is the last argument.
- All new text in English. No attribution trailer. No force-push.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/remote/**`
  - `packages/auth-hono/**` (not used)
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `api/**`, `packages/cluster-mesh/**`, `packages/pages/**`
  - `Makefile`, `docker-compose*.yml`, `.github/workflows/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `package-lock.json` (only for an auth-hono version bump, not used)
- **Exception process**:
  - Declare exception ID `BRRC-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.

## Feedback Loop
- `BRRC-F1` `attention`: `spec/SPEC_EVOL_REMOTE_FASTLANE.md` lines 105, 571 and 908 ask for no passkey beyond sign-in. The later owner decision RX-MON-B1 (option B, limited control plus 2FA) asks for one passkey per browser connection before its first control. The code keeps the stricter rule.
- `BRRC-F2` `attention`: lines 294 and 524 keep the lease for 30 seconds when the browser socket drops. RX-MON-B1 ends the confirmation with its connection, so a reload or a reconnect shows the terminal but needs a new passkey before typing. The code keeps the stricter rule.
- `BRRC-F3` `attention`: the owner-approved plan also caps one lease at 2 hours. Continuous typing therefore pauses at most once every 2 hours, and one tap without a passkey takes control back. The cap is kept.
- `BRRC-F4` `attention`: the rules of F1 to F3 come from the owner-approved plan `.tmp/remote-build/MONDAY.r4.md`, which is outside the repository (local, not versioned). RX-MON-B1: lines 110 and 164. Selected option B: line 953. End of the confirmation with its connection: lines 168 and 185 to 187. 2-hour cap: line 1113. The three rules pre-date this branch in the code. The 2-hour cap is confirmed by the owner (`BRRC-D1`); the conductor puts the two others to the owner.
- `BRRC-F5` `attention`: residual risk. The idle timer trusts the `origin` label the page puts on its input. The shipped page labels keys and the prompt bar `user`, and the answers of its terminal emulator `terminal-reply` (`src/ui/terminal/view.ts`). A page that lies can avoid the idle release, but not the 2-hour lease cap, the end of the site session or the end of the v1 window.
- `BRRC-D1` `acknowledge`: owner decision relayed by the conductor on 2026-12-21, on the 2-hour cap: « Garder (Recommandé) ».
- `BRRC-D2` `acknowledge`: owner decision relayed by the conductor on 2026-12-21: the merge of #1316 is approved on entirely green CI and a favourable review, for preprod only.

## AI Flaky tests
- Not applicable: no AI suite is in scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: one coherent change in one package.

## UAT Management (in orchestration context)
- The browser gate drives the candidate image. Owner UAT needs a deployed tier, outside this branch.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the rules, the specification clauses and the h2a workstation input module at rc.6 and rc.16.
  - [x] Verify the branch, the baseline `790290b3b` and the free ports.
  - [x] Trace the 5-minute limit: the grant copied the expiry of the passkey proof, and every lease copied the grant.
- [x] **Lot 1 — Control outlives the proof**
  - [x] RED: `packages/remote/tests/control-duration.test.ts` and `tests/fixtures/broker/controlled-pages.ts` (new), 9 of 11 cases failing on the baseline.
  - [x] GREEN: `src/broker/broker.ts` bounds the grant by the site session and refuses a proof that lapsed before the grant exists.
  - [x] GREEN: terminal input the page labels `user` renews the idle timer; input it labels `terminal-reply` does not (trust basis in `BRRC-F5`). Chat messages and approvals still renew it.
  - [x] Update `tests/step-up-proof-age.test.ts`, `tests/step-up-and-authorizer.test.ts`, `tests/fixtures/live/peers.ts`, `equivalence.json`.
  - [x] Gate: `make -f packages/remote/Makefile test-remote SCOPE="tests/control-duration.test.ts" API_PORT=8744 UI_PORT=5144 MAILDEV_UI_PORT=1044 ENV=test-remote-control`
- [x] **Lot 1b — Review corrections**
  - [x] RED: `tests/control-duration.test.ts`, a late `granted` moved the end of the lease past the forwarded deadline.
  - [x] GREEN: the broker installs the exact deadline it forwarded; the recomputed one only checks that a lease is still possible.
  - [x] Pin: a workstation link that returns within its 30 seconds does not restart the 15 minutes.
- [x] **Lot 2 — Browser gate and documentation**
  - [x] `tests/browser-gate/gate-driver.mjs`: control still types after the proof lifetime, then comes back in one tap.
  - [x] `README.md` and `packages/remote/Makefile` describe the new ceremony.
- [x] **Lot 2b — Merge of `origin/main` `24a4c1ac2` (#1314 and #1315)**
  - [x] Conflicts: this file and one row of `packages/remote/README.md`. The expected-failure list is the empty one of `main`.
- [ ] **Lot 3 — Final validation**
  - [x] API tests: none in scope (`api/**` is forbidden).
  - [x] UI tests (existing): `tests/step-up-ui.test.ts`, `tests/step-up-connection.test.ts`, `tests/conn-state-ui.test.ts`, `tests/step-up-recovery-ui.test.ts`, in `test-remote`.
  - [x] `make -f packages/remote/Makefile typecheck-remote lint-remote build-remote test-remote API_PORT=8744 UI_PORT=5144 MAILDEV_UI_PORT=1044 ENV=test-remote-control`: 662 passed on the merged tree, 50 database cases skipped here.
  - [x] `make -f packages/remote/Makefile test-remote-db API_PORT=8744 UI_PORT=5144 MAILDEV_UI_PORT=1044 ENV=test-remote-control`: 56 passed on the merged tree.
  - [x] `make -f packages/remote/Makefile test-remote-manifests test-remote-pipeline test-remote-packed API_PORT=8744 UI_PORT=5144 MAILDEV_UI_PORT=1044 ENV=test-remote-control`: 70, 32 and 632 passed.
  - [x] `make -f packages/remote/Makefile build-remote-image API_PORT=8744 UI_PORT=5144 MAILDEV_UI_PORT=1044 ENV=e2e-remote-control`
  - [x] E2E: `make -f packages/remote/Makefile test-remote-browser API_PORT=8744 UI_PORT=5144 MAILDEV_UI_PORT=1044 ENV=e2e-remote-control`: 9 ceremonies passed.
  - [x] Interop on `a74e6be87`, CI job `validate-remote` 157280326512, `INTEROP_STRICT=0`: `20 cases: 14 passed, 6 expected failures, 0 failed`.
  - [ ] Interop after the merge of `origin/main`, strict: `make -f packages/remote/Makefile test-remote-interop INTEROP_STRICT=1 API_PORT=8744 UI_PORT=5144 MAILDEV_UI_PORT=1044 ENV=e2e-remote-control`
  - [ ] UAT: sign in, open a shared session, tap Take control and confirm the passkey once.
  - [ ] UAT: type now and then for more than 5 minutes; control stays and no window opens.
  - [ ] UAT: leave the page 15 minutes without typing; control is released, and one tap takes it back without a passkey.
  - [ ] UAT: open a second tab on the same session; it cannot take control while the first holds it.
  - [ ] UAT: reload the page; the terminal is visible and Take control asks for the passkey.
  - [x] Push and open the draft PR with this file as its source.
