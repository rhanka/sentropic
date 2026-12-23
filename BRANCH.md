# Feature: Hands of the owner's command line tool (`feat/stp-hands`)

## Objective
- [ ] `stp` can list, read, search, edit and create files, read git, and run commands, with the approvals and limits of the safety contract.

## Scope / Guardrails
- [x] Branch created from `a93c1d44e` (main after #1329); isolated worktree `tmp/stp-hands`.
- [x] Binding design: `.tmp/rv/stp-cli/DESIGN.md`, sections 4.4 and 5. Lane L2 of three; the shared types belong to lane L1 and are not committed here.
- [x] Make-only; `ENV=test-stp-hands` last. No service, no port. No container between 09:05 and 09:25 on 23 December 2026.
- [x] Tests run harmless programs only, on scratch folders. The proof of the closed space runs on the workstation, in a scratch repository inside this worktree.
- [x] Commits of at most 150 changed lines when a file allows it; no attribution line; no force-push; no pull request; no merge.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `BRANCH.md`
  - `packages/cluster-mesh/src/workstation/agent-terminal/{hands,approval}/**`
  - `packages/cluster-mesh/tests/workstation/agent-terminal/{hands,approval}/**`
- **Forbidden Paths**: every other path, including `Makefile`, `docker-compose*.yml`, `.github/**`, `packages/cluster-mesh/package.json`, `packages/cluster-mesh/CHANGELOG.md`, the locks and `packages/cluster-mesh/src/workstation/lane-pilot/**`.
- **Conditional Paths**: none.
- **Exception process**: `BRSTPH-EXn`, reported to the conductor with rationale, impact and rollback before use. None used.

## Feedback Loop
- [ ] `BRSTPH-FL1` — `attention`: with `git_write`, a `commondir` file could move the git settings. It cannot be covered without breaking git for the other programs, so it is removed after the command and reported. Between the two, another git on the same repository would read it.
- [ ] `BRSTPH-FL2` — `attention`: `node_modules` is visible in the closed space and its content is not checked for secret files.
- [ ] `BRSTPH-FL3` — `attention`: a command of the closed space can change a file that the owner starts later outside. The outside question names the Makefiles, `package.json`, compose files and scripts changed since the first closed command after the last accepted outside command, whoever changed them. Not listed: other files, `node_modules`, folders covered in the closed space, and changes made before this start of the tool.
- [x] `BRSTPH-FL4` — `acknowledge`: five tests of `editing.spec.ts` and `git.spec.ts` were red once at 09:41, load above 50. Probable cause: an edit and a git object are written with a disk sync, and another program filled the disk at that time. The first error text was lost. The tests now write in memory, or without the sync, and start fewer programs; no time limit was changed. A second test wrote 9,000 lines one by one and now writes them in blocks.

## AI Flaky tests
- [x] N-A: no AI provider in this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: one lane of three, assembled by lane L4.

## UAT Management (in orchestration context)
- No UAT on this branch: the owner tries the assembled tool.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the rules, the design, the cage of `lane-pilot` and the loop of `chat-core`.
  - [x] Confirm scope, environment and test rules.

- [x] **Lot 1 — File tools**
  - [x] Places: links, git data, secret files, races between the check and the opening.
  - [x] Hidden characters made visible, known secret forms masked, sizes limited.
  - [x] List, read, search, edit, create; a change is written only as it was shown.
  - [x] Lot gate:
    - [x] `make typecheck-cluster-mesh lint-cluster-mesh ENV=test-stp-hands`
    - [x] **Unit tests** (new): `hands/{folder,reading,editing}.spec.ts`

- [x] **Lot 2 — Commands, git and approvals**
  - [x] Closed space: one writable folder, git data read-only, secrets and other repositories empty, network and history per command.
  - [x] Stop, time limit, output limit, outside level.
  - [x] Fixed git forms; approvals on the real terminal.
  - [x] Lot gate:
    - [x] `make typecheck-cluster-mesh lint-cluster-mesh ENV=test-stp-hands`
    - [x] **Unit tests** (new): `hands/{closed-space,command,git}.spec.ts`, `approval/approval.spec.ts`
    - [x] **Proof on the workstation** (new): `hands/closed-space-host-proof.mjs`, after `make build-cluster-mesh ENV=test-stp-hands`
    - [x] Each protection removed in turn makes a test fail
    - [x] **UI tests**, **E2E tests**: N-A, no web interface.

- [ ] **Lot 3 — Review**
  - [ ] Reading by a model of another family; corrections.
  - [ ] Exports, version and changelog: with the assembly, lane L4.
