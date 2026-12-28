# Fix: refused uploads keep their answer

## Objective
- [ ] Deliver the server's answer when it refuses an upload before the visitor has sent it all.

## Scope / Guardrails
- [x] Change the public HTTP listener only. Keep every request slot, timeout and shutdown rule.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `apps/instance/*.ts`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] None.

## Feedback Loop
- [x] Preproduction lost 4 of 701 refusals of 1 MiB uploads through the public address.

## AI Flaky tests
- [x] No model call in this branch.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**

## UAT Management (in orchestration context)
- [ ] Repeat the refused uploads through the public preproduction address.

## Plan / Todo (lot-based)
- [ ] **Lot 1 — Read the rest of a refused upload**
  - [x] Answer at once, then discard at most 64 MiB during at most 500 ms, on at most 96 connections.
  - [x] Measure 15,000 refusals behind a local proxy: 5,400 lost before, none after.
  - [x] Leave ordinary replies to Node and allow no second reply after a refusal.
  - [x] Add the three tests asked for by the review of the relay.
  - [ ] Merge with every GitHub check green.
