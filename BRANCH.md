# Feature: stp, the owner's command line tool: terminal, models, memory and messages (`feat/stp-face`)

## Objective
The part of `stp` that the owner sees: the terminal and its commands, the choice of the model with a menu to enrol seats, the private model gateway, the memory client and the message client. Lanes `feat/stp-session` and `feat/stp-hands` write the loop and the tools; an assembly lane joins them.

## Scope / Guardrails
- Scope limited to four folders of `packages/cluster-mesh/src/workstation/agent-terminal/` and their tests.
- Make-only workflow, no direct Docker commands. `ENV=test-stp-face` last in every command.
- No model name in the source as a default. No secret read, printed or stored. Every model call goes through a gateway.
- Tests use fakes for models, memory and messages. No call to Muse or Google by a person or a test of this lane.
- Commits of at most 150 changed lines; no attribution trailer; no force-push; no merge, no pull request, no publication.
- All new text in English; the texts of the screen are in one file.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/src/workstation/agent-terminal/{terminal,models,memory,messages}/**`
  - `packages/cluster-mesh/tests/workstation/agent-terminal/{terminal,models,memory,messages}/**`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `.github/**`
  - `packages/cluster-mesh/src/workstation/agent-terminal/types.ts` (frozen, owned by `feat/stp-session`)
  - `package.json`, exports, versions, changelogs and locks of every package (assembly lane)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**: none.
- **Exception process**: `STPF-EXn`, reported to the conductor with rationale, impact and rollback before use.

## Feedback Loop
- [x] `STPF-FL1` — `attention`: proof with real models, 23/12. Mistral does two tool rounds. Muse (`client_attestation_denied`) and Google (`TOS_VIOLATION`) refuse the program itself.
- [x] `STPF-FL2` — `clarification`, conductor: Mistral only for real calls; no change of identity and no new login; such a refusal is shown as "refused by the provider for this program" and never as an expired login.
- [ ] `STPF-FL3` — `attention`: llm-gateway and llm-mesh record these two refusals as `reauth_required`. A separate defect, not corrected here.
- [ ] `STPF-FL4` — `attention`, assembly: the shared gateway of h2a is used when it runs; stp does not restart it after an enrolment.
- [ ] `STPF-FL5` — `attention`, assembly: `createScreen` needs `mask: masked`, and for `-p` the error output with `withoutAnswer`; the approver goes through `askingOn`.

## AI Flaky tests
- Not applicable: no test of this lane calls a model.

## Orchestration Mode (AI-selected)
- [ ] **Mono-branch + cherry-pick**
- [x] **Multi-branch**
- Rationale: three lanes in parallel on separate folders, then one assembly lane.

## UAT Management (in orchestration context)
- UAT happens after assembly, by the owner, from a private folder.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline and proof**
  - [x] Read the design, the frozen types and the rules.
  - [x] Two real rounds with tools through a private gateway.
- [x] **Lot 1 — Models**
  - [x] Installed h2a, private gateway and its keeper.
  - [x] States of the models, refusals, configuration files.
  - [x] Menu of the seats.
- [x] **Lot 2 — Memory and messages**
  - [x] Memory client, one name per provider.
  - [x] Message client over the bridge of h2a.
- [x] **Lot 3 — Terminal**
  - [x] Texts, visible characters, screen, keyboard.
  - [x] Trust of the folder, project instructions, commands of section 3.1.
- [x] **Lot 4 — Final validation**
  - [x] `make typecheck-cluster-mesh ENV=test-stp-face`
  - [x] `make test-cluster-mesh SCOPE=tests/workstation/agent-terminal ENV=test-stp-face`
