# Feature: Remote keeps its approved shares

## Objective
- [ ] Approved shares come back with the same rights after a crash, an update or a restart of the workstation.
- [ ] Remote runs as a user service of its own, `sentropic-remote`, and a site may have no end.

## Scope / Guardrails
- [x] Work only in `tmp/pages-split` on branch `feat/remote-kept-shares`.
- [x] No docker, npx, dependency installation, build or test run on this machine; GitHub runs them.
- [x] No new dependency, no Python, no longer timeout.
- [x] `sentropic-mesh` and its state are not changed.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/remote/**`
  - [x] `packages/cluster-mesh/**`
  - [x] `package-lock.json`
  - [x] `api/package-lock.json`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths**:
  - [x] `scripts/ci/**` (version lines only)
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before a conditional edit.

## Feedback Loop
- [x] No exception required so far.

## AI Flaky tests
- [x] Device speech does not use an AI provider.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (one test cycle on GitHub).

## UAT Management (in orchestration context)
- [ ] One owner visit after h2a pins this version and installs the service.

## Plan / Todo (lot-based)
- [x] **Lot 1 — Site without an end**
  - [x] `REMOTE_V1_EXPIRES_AT` is optional; a given value keeps its rules.
  - [x] The link names the end of the pairing when the site has none.
- [x] **Lot 2 — Workstation**
  - [x] The end of the site only pauses an automatic agent.
  - [x] A returned share keeps every right it had.
  - [x] `autostart` writes the pairing file, for a listed site only.
  - [x] `autostart` replaces an agent started by hand and reopens Remote after `down`, never after `kill`.
  - [x] Service `sentropic-remote`, with commands to stop and remove it.
  - [x] Permission code: one use, 14 days, stored only.
  - [x] An interrupted `down` or `disable` stays a stop; a step that fails in `autostart` leaves the former state.
  - [x] `autostart` checks the ends of the last renewal, names the saved pairing and tells about the start at login.
  - [x] `status` shows the agent version, its start time, the site and the returned shares.
- [x] **Lot 2b — Account readings (joined from PR 1482)**
  - [x] agy, Claude Code and Codex answers are read; an unreadable tool gives one short reason.
  - [x] A live Codex turn keeps the earlier figure.
  - [x] The MCP tool is named `cluster_mesh_accounts`.
- [ ] **Lot 3 — Release 0.60.0 and final validation**
  - [x] README, changelog, version lines and locks.
  - [ ] Draft pull request; cluster-mesh and remote jobs green on GitHub.
