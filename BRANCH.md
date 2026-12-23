# Feature: Enrol a workstation on a Remote site with its existing key (`feat/cluster-enroll-client`)

## Objective
- [ ] A person enrols a workstation on Remote with the node key that `h2a remote up` already uses, and approves on the site with a passkey.

## Scope / Guardrails
- [x] Branch created from `a93c1d44e` (`origin/main`); isolated worktree `tmp/cluster-enroll`.
- [x] Make-only; `ENV=test-cluster-enroll` last. One container run at a time.
- [x] Not run against preprod or production; no real key and no real subject identifier read or committed.
- [x] Commits of at most 150 changed lines; no attribution trailer; no merge: merges of this package are frozen until the cutover is accepted.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `BRANCH.md`
  - `packages/cluster-mesh/**`
  - `packages/remote/tests/**`, `packages/remote/package.json`, `packages/remote/equivalence.json`
  - `package-lock.json`, `api/package-lock.json`, for the package version only
- **Forbidden Paths**: every other path, including `Makefile`, `docker-compose*.yml`, `.cursor/rules/**` and `packages/remote/src/**`.
- **Conditional Paths**:
  - `packages/remote/Makefile`
- **Exception process**: `BRCEC-EXn` in `## Feedback Loop`, with reason, impact and rollback, before use.

## Feedback Loop
- [x] `BRCEC-EX1` — `packages/remote/Makefile`. Reason: the database test compiles the client from the sources of this commit, and the pass total is pinned. Impact: test recipes only. Rollback: revert the commit of the database test.
- [ ] `BRCEC-FL1` — `attention`: the site gives a link 24 hours after an approval, and no workstation client renews it. A new approval is needed each day until that client exists. Not covered here.
- [ ] `BRCEC-FL3` — `clarification`: the browser proof is run by the CI of the pull request (`test-remote-browser`), not on this workstation.
- [ ] `BRCEC-FL2` — `attention`: this version number, 0.48.4, is below 0.49.0 claimed by #1335. Whichever merges second must take a higher one.

## AI Flaky tests
- [x] Not applicable: no model call.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: one client, one command, one test on the site.

## UAT Management (in orchestration context)
- [ ] The owner enrols his workstation on production from the archive, after his own decision.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the ceremony, the keyring and the routes of the site.
  - [x] Confirm scope and exceptions.
- [ ] **Lot 1 — Client**
  - [x] The ceremony accepts a key held by its caller.
  - [x] `enrolOnSite`: known site only, pinned key, typed yes, 10-minute limit, clear endings.
  - [x] `cluster-mesh enroll`: options, private subject file, terminal prompt.
  - [ ] Lot gate: `make typecheck-cluster-mesh lint-cluster-mesh test-cluster-mesh ENV=test-cluster-enroll`
  - [x] Review by another family on `24be2dcbf`: 0 blocker; its major and four of its six minor findings are closed; MINOR-1 and MINOR-5 are protocol follow-ups.
- [ ] **Lot 2 — Proof on the real routes**
  - [x] Database test: denied, refused, cancelled, approved, the trunk accepts the settings, expired.
  - [ ] Browser gate: enrolment with a sign-in window isolated by `Cross-Origin-Opener-Policy: same-origin`.
  - [x] Lot gate: `make -f packages/remote/Makefile test-remote-db ENV=test-cluster-enroll`
- [ ] **Lot 3 — Delivery**
  - [x] Version 0.48.4 and changelog.
  - [ ] Archive packed and draft pull request opened.
