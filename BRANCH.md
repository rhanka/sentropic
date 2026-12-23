# Feature: stp, the owner's command line tool: assembly (`feat/stp-cli`)

## Objective
Join the session, the face and the hands of `stp` in one program, `cluster-mesh-stp`, and give the owner a private trial folder where it answers on a real model.

## Scope / Guardrails
- Lane L4 of the design `.tmp/rv/stp-cli/DESIGN.md`; merges `feat/stp-session`, `feat/stp-face` and `feat/stp-hands` without rewrite.
- Make-only workflow, no direct Docker commands. `ENV=test-stp-trial` last in every command; one container group at a time.
- Real model calls: Mistral only, a few short ones, through a private gateway that is stopped at the end.
- Harmless programs only in tests of commands. No system command.
- Nothing of the workstation changes outside `~/.local/share/sentropic/stp-trial/`. Tests use a private HOME.
- Commits of at most 150 changed lines; no attribution trailer; no force-push; no pull request, no merge into main, no publication.
- No Python, no new image, no new dependency. All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/chat-core/{src,tests}/**` (from `feat/stp-session`)
  - `packages/cluster-mesh/src/workstation/agent-terminal/**`
  - `packages/cluster-mesh/tests/workstation/agent-terminal/**`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/tests/storage/cold-workspace.sh`
  - `package-lock.json` (through the make targets of the repository)
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `.github/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json` (`STPA-EX1`)
- **Exception process**: `STPA-EXn`, declared in `## Feedback Loop` with reason, impact and rollback before use.

## Feedback Loop
- [x] `STPA-EX1` — `closed`: the frozen lock of the packed fixture repeats the manifest of cluster-mesh; its test asks for the new optional peer and program. Impact: test data only. Rollback: revert these lines with the manifest.
- [ ] `STPA-FL1` — `attention`: no version bump and no changelog here. They come with the merge into main, after pull requests #1304 and #1293.
- [ ] `STPA-FL2` — `attention`: Muse and Google refuse the program itself; llm-gateway records it as `reauth_required` (from `feat/stp-face`, not corrected here).
- [ ] `STPA-FL3` — `attention`: the shared gateway of h2a is used when it runs; stp does not restart it after an enrolment.
- [ ] `STPA-FL4` — `attention`: limits of the closed space told by `feat/stp-hands`: `commondir` during a granted git write, `node_modules` not searched for secrets, files such as a `Makefile` changed inside and started later outside.
- [ ] `STPA-FL5` — `blocked`: `candidateClosure` of `scripts/ci/package-candidate.mjs` refuses the new peer: chat-core and chat-ui name each other as peers, `candidate dependency cycle: chat-core`. The candidate job of a pull request will fail. Owner of the CI scripts to decide; not changed here.
- [ ] `STPA-FL6` — `attention`: the publication guard asks for a version bump, so the private archives are packed without it. At the merge the peer range of chat-core must start at its new version: `maxTokens` and `maxRounds` are not in the published 0.3.5.

## AI Flaky tests
- N-A: no automatic test calls a model. The proof on Mistral is done by hand and written below.

## Orchestration Mode (AI-selected)
- [ ] **Mono-branch + cherry-pick**
- [x] **Multi-branch**
- Rationale: three lanes wrote in separate folders; this branch joins them.

## UAT Management (in orchestration context)
- The owner tries the assembled tool from the private trial folder; Remote and the shared memory are joined by the owner only.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline**
  - [x] Worktree `tmp/stp-cli` from `origin/main`; design, types and the three lanes read.
- [ ] **Lot 1 — Join**
  - [ ] Merge the three branches.
  - [ ] Program `cluster-mesh-stp`: parts, stop, `/clear`, unknown effects, model change, read-only mode.
  - [ ] Manifest: bin, export, optional peer, lock; chat-core built in the cold workspace.
  - [ ] Lot gate:
    - [ ] `make typecheck-cluster-mesh lint-cluster-mesh ENV=test-stp-trial`
    - [ ] `make test-cluster-mesh SCOPE=tests/workstation/agent-terminal ENV=test-stp-trial`
    - [ ] `make typecheck-chat-core test-pkg-chat-core SCOPE="tests --pool=threads" ENV=test-stp-trial`
- [ ] **Lot 2 — Trial folder**
  - [ ] Archives built by make, installed apart, run by Node 24.18.
- [ ] **Lot 3 — Proof on Mistral, on a scratch clone**
  - [ ] The nine points of section 7 of the design.
- [ ] **Lot 4 — Final validation**
  - [ ] Final head of `feat/stp-hands` merged; gates of lot 1 again.
