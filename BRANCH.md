# Feature: Accounts, families for the apps where children play (`feat/cluster-mesh-accounts`)

## Objective
- [ ] `@sentropic/cluster-mesh/accounts`: an adult answers for each child, and two people play together only while one agreement holds between them, a yes on each side. Tables, rules and calls of the pages, for a service that runs them in its own program. First user: the games of stp-games, on 31 December 2026.

## Scope / Guardrails
- [x] Branch created from `9b22468562` (main); worktree `tmp/accounts`. Design: `MINIMAL.md`, sections 1 to 3, reviewed; stp-games agrees with it.
- [x] Make-only; `ENV=test-cluster-mesh-accounts` last. One heavy run at a time on the workstation.
- [x] The interface `Accounts` (`router`, `who`, `agreement`, `isLive`) is the one that stp-games already uses with made-up people. It does not change without telling them.
- [x] No personal data: no e-mail, name, birth date or free text in the tables, in an answer or in a log. Tests use made-up people only.
- [x] Not in this branch: the screens, the service of the games, the sign-in and its client, the copies of the base, the deployment, the version of the package.
- [ ] Merge only after the owner has accepted the cutover of 24 December 2026.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `BRANCH.md`
  - `packages/cluster-mesh/src/accounts/**`
  - `packages/cluster-mesh/tests/accounts-*.spec.ts`, `packages/cluster-mesh/tests/fixtures/accounts/**`, `packages/cluster-mesh/tests/packaging/accounts-consumer.spec.ts`
  - `packages/cluster-mesh/package.json` (the entry `./accounts`)
  - `packages/cluster-mesh/README.md`, `packages/cluster-mesh/CHANGELOG.md`
- **Forbidden Paths**: every other path, including `Makefile`, `docker-compose*.yml`, `.github/**`, `.track/**`, `packages/auth-hono/**`, `packages/cluster-mesh/src/rooms/**` and the identity storage of cluster-mesh.
- **Conditional Paths**: the files that carry the version of the package, only in the commit that gives it its number (`BRAC-FL1`).
- **Exception process**: `BRAC-EXn` below, with reason, impact and rollback, before the change.

## Feedback Loop
- [ ] `BRAC-FL1` — `attention`: the version is not chosen here, because #1335 (rooms), #1334 and #1350 change the same lines. The entry of the changelog waits under « Unreleased ». The committer gives the number, in the files that 0.48.3 changed (`4b0a3124a5`).
- [x] `BRAC-FL2` — `clarification`: `createLoginSessions` is not used. Its methods answer by promises, while `who` and `isLive` answer in the turn in which a seat is taken; it has no way to delete, and its tables bring the whole identity schema. A table of three columns takes its place.
- [x] `BRAC-FL3` — `clarification`: `withdrawAll` ends every yes and closes every device, and keeps the people. Whoever was erased after the copy goes again at the same start: `BRAC-FL8`.
- [ ] `BRAC-FL4` — `attention`: a device belongs to the child of the invited adult who types its six digits first. The parent sees a refusal and signs the device out; the screens must say so. Two digits back would close it, as for two friends, for one more step in each family.
- [x] `BRAC-FL5` — `clarification`: a crash makes no base older. The service of the games tells it from a base that is older. Each copy says in its own file that it is one, and a start on a copy withdraws everything, except on the last copy of an ordinary stop, which a token names once. A mark drawn at each `changed` shows an older file. In doubt, everything is withdrawn. Tried with these accounts on their work of 24 December, 12:47, not committed yet. Nothing changes in this module.
- [x] `BRAC-FL6` — `clarification`: the requests of a child for a friend stay, because the pages of the games are written with these calls.
- [x] `BRAC-FL7` — `clarification`: after `withdrawAll`, `again` in `GET /family` tells an adult that agreements are to be given again, until all of them are given or refused. The base keeps the two people of each one in `withdrawn`, and no yes ever comes from there. The page gets these people too: without their `id`, an adult could not refuse them. `withdrawn` is a second step of the tables: a base of the first version opens, and loses nothing.
- [x] `BRAC-FL8` — `clarification`: whoever is erased came back with a copy, and the adult had heard 204. The app now marks each erasure outside the base, by the id alone. `erasedIn` says which marks are still to write, and `eraseAgain` applies them at each start; the table `erased` is a third step. The answer is 204 only once the mark has arrived, 202 before. Open: the base is lost while the place of the marks does not answer.
- [x] `BRAC-FL9` — `clarification`: `createStopList` was asked by the coordinator for the stop of the games by night, in the form given to stp-games. It keeps nothing and never asks the base; the list, « closed » and the first of the two people are kept by the app. After the review: the minute of a sign-in is a condition for the app, with its own test, and a sign-in that fails is nobody. The games let a parent in for 300 s: the list has a `signedIn` of its own, which compares `authTime` and takes 60 s at most.
- [x] `BRAC-FL10` — `clarification`: `onlyKnown` and `letIn` were asked by stp-games, so that a parent can refuse or erase while the games are closed. Both run in the transaction of the sign-in: to look for the adult first left a moment where an erased person was created again. An adult without a parent's code counts as a stranger: none of their agreements is in force. After the review, `onlyKnown` also refuses the first visit, a new child, a new device and its attach, whatever the route. When the app cannot say, none of them does anything.
- [x] `BRAC-FL11` — `clarification`: the fourth step of the tables is empty, asked by the coordinator before the opening. Its number alone stops the archives that know three steps, and look at no mark of the least version. A base at 3 keeps every row.

## AI Flaky tests
- [x] Not applicable: no test calls a model.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch**, one owner. No UAT: no screen in this branch.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Design, both reviews and the five points of stp-games read; their service read at `7263c07f`.
- [x] **Lot 1 — Relations**
  - [x] `src/accounts/families.yaml`, the profile in the language of engram, and `src/accounts/tables.ts`; `accounts-model.spec.ts` compares them.
- [x] **Lot 2 — Rules**
  - [x] `src/accounts/rules.ts`: the family, the parent's code, the six digits, the yes on each side, the no.
- [x] **Lot 3 — Calls**
  - [x] `src/accounts/index.ts`: the router of the pages and the three answers for the service; entry `./accounts`.
- [x] **Lot 4 — Tests** (`make test-cluster-mesh SCOPE=tests/<file> ENV=test-cluster-mesh-accounts`)
  - [x] New: `accounts-{model,attacks,calls,stop-list}.spec.ts`, `fixtures/accounts/homes.ts`, `packaging/accounts-consumer.spec.ts`.
  - [x] API, UI and E2E tests: not applicable, nothing is mounted there.
- [ ] **Lot 5 — Final validation**
  - [ ] `make lint-cluster-mesh`, `make typecheck-cluster-mesh`, the scoped tests, then the whole package in the CI.
  - [x] Independent review of `28f9a520fd`: 1 blocker, 3 major, 11 minor; each one is corrected, or has a sentence that says why not.
  - [x] Second review, of these corrections at `32fa5016b8`: 0 blocker, 0 major, 5 minor; corrected, or one sentence each.
  - [x] Third review, of `again` at `620e3bef44`: 1 blocker, 0 major, 3 minor; corrected, except the hidden entries of a closed family, which are right.
  - [x] Fourth review, of the erasures at `8ccab88c3b`: 1 blocker, 2 minor. A false mark cannot be told from a true one here: said in the README, with a test; the two others corrected.
  - [ ] Version, then merge: not by this branch owner.
