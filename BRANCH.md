# Feature: stp session lane (`feat/stp-session`)

## Objective
- [x] Lane L1 of `stp`: the two chat-core settings, the journal on disk with list, resume and one writer, and the loop host (calls, live lines, rebuild after a stop, a model change or a crash).

## Scope / Guardrails
- [x] Branch created from `a93c1d44e` (main); isolated worktree `tmp/stp-session`.
- [x] Make-only; `ENV=test-stp-session` last. At most one container group at a time.
- [x] No real model call, no new dependency, no new image, no Python.
- [x] Commits of at most 150 changed lines; no attribution trailer; no force-push; no pull request; no merge.
- [x] All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/chat-core/src/**`
  - `packages/chat-core/tests/**`
  - `packages/cluster-mesh/src/workstation/agent-terminal/**`, except `hands/`, `approval/`, `terminal/`, `models/`, `memory/`, `messages/`
  - `packages/cluster-mesh/tests/workstation/agent-terminal/session/**`
- **Forbidden Paths (must not change in this branch)**: every other path, including `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `package.json`, locks and changelogs.
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**: none.
- **Exception process**: `BRSTP1-EXn`, declared in `## Feedback Loop` with reason, impact and rollback before use.

## Feedback Loop
- [x] `BRSTP1-FL1` — `attention`: `types.ts` adds to section 4.4 of the design what the lanes need to compile alone: `Hand.description`, `Loop`, `MessageClient.sessions()` for `/sessions`, and the journal records.
- [x] `BRSTP1-FL2` — `attention`: on this workstation a container may not signal its own child processes (`kill EACCES`), so vitest ends in error after every test has passed. Worker threads avoid it; no file changes.
- [x] `BRSTP1-FL3` — `attention`: `~/.local/state/sentropic` is 0775 on the workstation, so the shared parent may be writable by the group; the folders of `stp` below it must be 0700.
- [x] `BRSTP1-FL4` — `attention`: the journal is flushed before an effect and at the end of a turn, not at each record: under load a flush took up to a second.
- [x] `BRSTP1-FL5` — `attention`: outside section 4.3, Gemini and Mistral may name two calls the same, which chat-core refuses. The loop host gives each call its own name.

## AI Flaky tests
- [x] None: every model reply is a fake.

## Orchestration Mode (AI-selected)
- [ ] **Mono-branch + cherry-pick**
- [x] **Multi-branch**
- Rationale: lanes L1, L2 and L3 write in separate folders; lane L4 joins them.

## UAT Management (in orchestration context)
- [x] No UAT on this branch; the owner tries the assembled tool of lane L4.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Shared types**
  - [x] Write `agent-terminal/types.ts`, frozen for the day once pushed.
  - [x] Copy it to the worktrees of L2 and L3 and announce its commit and SHA-256.
- [x] **Lot 1 — chat-core settings**
  - [x] Failing cases on the present code: a real edit needs more than 1,024 tokens; a task needs more than ten rounds.
  - [x] Settings `maxTokens` and `maxRounds`; chat-core keeps 1,024 and 10, because its default context is 8,192; `stp` sets 16,000 and 40.
  - [x] Gate: `make typecheck-chat-core`, `make test-pkg-chat-core SCOPE="tests --pool=threads" ENV=test-stp-session` (805 passed).
- [x] **Lot 2 — Journal**
  - [x] `packages/cluster-mesh/tests/workstation/agent-terminal/session/journal.spec.ts`
  - [x] Append, torn last line, repair, list, resume, one writer.
- [x] **Lot 3 — Loop host**
  - [x] `packages/cluster-mesh/tests/workstation/agent-terminal/session/loop.spec.ts`
  - [x] Calls, live lines, signatures, stop, model change, compaction.
- [ ] **Lot 4 — Final validation**
  - [x] Type check, lint and the scoped tests of the lane, with `ENV=test-stp-session` (30 passed).
  - [ ] Version bump, exports, changelog, optional peer and lock: lane L4.
