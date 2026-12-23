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
- [ ] `BRSTPH-FL3` — `attention`: a command of the closed space can change a file that the owner starts later outside, such as a `Makefile`. The folder is writable by design; the outside level shows the command, not the files that it starts.
- [ ] `BRSTPH-FL4` — `blocked`: five tests were red in the run of 09:41 under a load above 50, cause not proven: in `editing.spec.ts` "shows the change, then writes exactly it and keeps the mode of the file" and "runs only the call that was shown, once"; in `git.spec.ts` "gives status, diff and log without a question", "starts no program written in the settings of a hostile repository" and "leaves secret files out of the diff and the status".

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

- [ ] **Lot 1 — File tools**
  - [x] Places: links, git data, secret files, races between the check and the opening.
  - [x] Hidden characters made visible, known secret forms masked, sizes limited.
  - [x] List, read, search, edit, create; a change is written only as it was shown.
  - [ ] Lot gate:
    - [ ] `make typecheck-cluster-mesh lint-cluster-mesh ENV=test-stp-hands`
    - [ ] **Unit tests** (new): `hands/{folder,reading,editing}.spec.ts`

- [ ] **Lot 2 — Commands, git and approvals**
  - [x] Closed space: one writable folder, git data read-only, secrets and other repositories empty, network and history per command.
  - [x] Stop, time limit, output limit, outside level.
  - [x] Fixed git forms; approvals on the real terminal.
  - [ ] Lot gate:
    - [ ] `make typecheck-cluster-mesh lint-cluster-mesh ENV=test-stp-hands`
    - [ ] **Unit tests** (new): `hands/{closed-space,command,git}.spec.ts`, `approval/approval.spec.ts`
    - [ ] **Proof on the workstation** (new): `hands/closed-space-host-proof.mjs`, after `make build-cluster-mesh ENV=test-stp-hands`
    - [ ] Each protection removed in turn makes a test fail
    - [ ] **UI tests**, **E2E tests**: N-A, no web interface.

- [ ] **Lot 3 — Review**
  - [ ] Reading by a model of another family; corrections.
  - [ ] Exports, version and changelog: with the assembly, lane L4.
