# Feature: Keep Pages alive while many requests wait (`fix/joint-pages-heap-margin`)

## Objective
- [ ] The joint program (Pages and Remote in one pod) does not lose Pages when many uploads wait at once: the heap of Pages stays under its guard of 384 MB with a stated margin.

## Scope / Guardrails
- [x] Branch created from `d2f57d8b4` (main after #1325); isolated clone `tmp/clones/joint-heap-margin`.
- [x] Make-only; `ENV=test-joint-heap-margin` last. One heavy run at a time, through the shared queue of the workstation.
- [x] Not changed: the guard, the memory of the pod, every timeout, every limit of the public API. No test is weakened, skipped or retried.
- [x] Commits of at most 150 changed lines; no attribution trailer; no force-push; no merge to main.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `BRANCH.md`
  - `apps/joint/**`
  - `packages/pages/**`, only where the waiting uploads hold memory
- **Forbidden Paths**: every other path, including `Makefile`, `docker-compose*.yml`, `.github/**`, `packages/remote/**` and `packages/cluster-mesh/**`.
- **Conditional Paths**: none.
- **Exception process**: `BRJHM-EXn`, reported to the conductor with rationale, impact and rollback before use. None so far.

## Feedback Loop
- [x] `BRJHM-FL1` — `clarification`: CI run 51138423040, job 157927765177: `pages holds 392 MB of heap, more than 384 MB`, in or before the step « many objects in heavy requests » of `peak.test.ts`. The same image content passed in run 51135810428.
- [ ] `BRJHM-FL2` — `attention`: a request of 1 MiB at most that reads no stored file, or a small release only, does not wait. Its JSON stays parsed until its answer, and nothing bounds how many are handled at once. Known since #1323 (`BRPLF-FL4`), not changed here: a bound would refuse calls that pass today, which is a decision of the owner.

## AI Flaky tests
- [x] N-A: no AI provider in this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: one defect, one test cycle.

## UAT Management (in orchestration context)
- No UAT on this branch: no visible change.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the failed run, the waiting line, the routes that use it and the image test.

- [ ] **Lot 1 — Measure**
  - [ ] The joint program gives the last and the highest reading of each heap on `/heap`.
  - [ ] The image test writes the heap of Pages for each step.
  - [ ] A unit test measures the live heap of 32 requests that wait, after a collection.

- [ ] **Lot 2 — Correct**
  - [ ] A request that waits keeps its bytes, outside the heap, and not the objects of its JSON.
  - [ ] Lot gate:
    - [ ] `make typecheck-pages lint-pages ENV=test-joint-heap-margin`
    - [ ] `make -f apps/joint/Makefile typecheck-joint lint-joint ENV=test-joint-heap-margin`
    - [ ] **API tests**: `packages/pages/tests/{body-admission,artifact-routes,artifact-comments-list,mcp-oauth,artifacts-host}.test.ts` (updated), `json-shape-limit.test.ts` (existing)
      - [ ] `make test-pages SCOPE=tests/body-admission.test.ts ENV=test-joint-heap-margin`
      - [ ] `make test-pages ENV=test-joint-heap-margin`
    - [ ] **Joint tests**: `apps/joint/tests/{health,supervisor}.test.ts` (updated), the others (existing)
      - [ ] `make -f apps/joint/Makefile test-joint ENV=test-joint-heap-margin`
    - [ ] **Image tests**: `apps/joint/tests/image/peak.test.ts` (updated), by `validate-joint` of the CI
    - [x] **UI tests**, **E2E tests**: N-A, no user interface changes.

- [ ] **Lot 3 — Final validation**
  - [ ] The margin is stated from the readings of the image test, before and after.
  - [ ] Draft pull request with this file as its body; CI verified.
  - [ ] Once accepted: commit removal of `BRANCH.md`, then merge by the conductor.
