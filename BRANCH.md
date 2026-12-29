# Feature: Remote sessions at the scale of a whole portfolio

## Objective
- [ ] Show nine portfolios, sixty repositories and seventy sessions of any tool in the Remote pane, and write to each session that can take a message.

## Scope / Guardrails
- [x] Keep the approved pane: portfolio, repository, session, sub-session. No new layout, no raw session screen.
- [x] Every new field of a row is optional. Without them the list stays the one of today.
- [x] Invented names only in the fixture. No real portfolio, client or conversation.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `packages/remote/src/ui/**`
  - [x] `packages/remote/tests/**`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `api/**`, `packages/cluster-mesh/**`, `packages/pages/**`, `scripts/ci/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [ ] `BR-FLEET-EX1`: `packages/remote/src/catalogue/**`; reason: the site side of the new row fields comes as a reviewed patch; impact: optional fields only; rollback: revert the commit.

## Feedback Loop
- [x] The list repeats a repository for each of its sessions, and never nests a sub-session.
- [x] A session that starts to wait moves its portfolio.
- [x] The search ignores the tool and stops on accents.

## AI Flaky tests
- [x] No model call in this branch.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**

## UAT Management (in orchestration context)
- [ ] Owner trial on the evening of 29 December with the sessions of the workstation.

## Plan / Todo (lot-based)
- [x] **Lot 1: list**
  - [x] Order, repository lines, nesting, marks on folded groups, search.
  - [x] `packages/remote/tests/fleet-ui.test.ts`
- [x] **Lot 2: conversation that cannot be read**
  - [x] State, sentence, and the field when the workstation says that the session waits for a message.
  - [x] `packages/remote/tests/chat-unread.test.ts`
- [ ] **Lot 3: site side and final checks**
  - [ ] Reviewed patch for the row fields.
  - [ ] Unit suites, types, browser suites and captures.
