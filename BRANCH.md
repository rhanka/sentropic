# Feature: Share Remote sessions from the phone

## Objective
- [ ] Authorize a phone and share or withdraw sessions through the paired workstation.

## Scope / Guardrails
- [x] Work from `tmp/comment-follow` on `feat/remote-phone-site`.
- [x] Use GitHub for builds and tests, with no local dependency changes.
- [x] Use `ENV=test-remote-phone` last on make commands.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/remote/**`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths**:
  - [x] `packages/cluster-mesh/**` (BR01-EX1, workstation W1 merge only)
  - [x] `.github/workflows/**`
- [x] **Exception process**:
  - [x] Record exceptions in the feedback loop.

## Feedback Loop
- [x] BR01-EX1: merge W1 at c3b02f069e for the shared contract and fixture; omit the merge in case of rollback.

## AI Flaky tests
- [x] No AI test changes.

## Orchestration Mode (AI-selected)
- [x] **Multi-branch** (workstation and site).

## UAT Management (in orchestration context)
- [ ] Owner verifies installed and browser gestures on the integrated preproduction branch.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and constraints**
  - [x] Verify branch, worktree and scope.
- [ ] **Lot 1 — Exchange and HTTP**
  - [x] Relay requests and validate replies against the live link.
    - [x] Cancel replaced challenge expiry timers and refuse oversized encoded credential fields.
    - [x] Check the final record size before dispatch and register the added Remote files in the relocation inventory.
  - [x] Share bounded HTTP reader and origin gate with chat.
  - [x] Cover the mounted phone endpoint in `packages/remote/tests/phone.test.ts`.
- [ ] **Lot 2 — Browser**
  - [x] Prepare WebAuthn options and localized copy.
  - [x] Parse the phone connection hint carried by full connection state.
  - [x] Route the phone endpoint at the edge and cover number expiry, audit failure and a silent workstation.
  - [x] Add the requests and refusals of the phone panel.
  - [x] Add the authorization, sharing and withdrawal screens of the phone panel.
  - [x] Wire catalogue authorization, sharing and withdrawals.
  - [x] Remove the restart recipe from the empty page.
  - [x] Align the workstation absence and language tests.
  - [x] Align the shell and browser tests with the empty page.
  - [x] Cover every refusal of the panel in both languages.
  - [x] Add the 390 px site fixture with a virtual authenticator.
  - [x] Cover the 390 px flows in both languages.
    - [x] Keep the withdrawal control out of the page until it can be used, and read a lost answer once the workstation is back.
    - [x] Send the page alone to the sign-in when the person signs out.
  - [x] Add the browser credential ceremony probe in `packages/remote/tests/browser-gate/phone.browser.ts`.
  - [x] Verify the packed candidate phone check in the browser gate.
    - [x] Exercise mismatched and oversized replies with distinguishable outcomes.
- [ ] **Lot 3 — Final validation**
  - [ ] Push the site branch and verify GitHub Remote jobs.
  - [ ] Conductor integrates, pins releases and opens the PR.
