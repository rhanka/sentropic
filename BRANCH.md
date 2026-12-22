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
- **Exception process**: `BRJHM-EXn`, reported to the conductor with rationale, impact and rollback before use.
  - `BRJHM-EX1`, decided by the conductor on 22 December 2026: this branch carries pull request #1327 (`feat/remote-empty-page`, `packages/remote/**`), reviewed and approved by the owner on its own, so that both pass one CI and one merge. Impact: none on Pages, no file in common except this one. Rollback: revert the merge commit of `feat/remote-empty-page`.

## Feedback Loop
- [x] `BRJHM-FL1` — `clarification`: CI run 51138423040, job 157927765177: `pages holds 392 MB of heap, more than 384 MB`, in or before the step « many objects in heavy requests » of `peak.test.ts`. The same image content passed in run 51135810428.
- [x] `BRJHM-FL3` — `clarification`, cause: a request had its JSON parsed before it asked for its place, and kept the objects during the reading of the size of its release, in the line, and until its refusal. The bound of the line counts the bytes received, so it did not see them.
  - Measured (CI run 51145613035, job 157952940765, after a collection, so live data only): 32 requests of 502,373 bytes, 49,900 small objects each, keep 241.1 MB of heap: 7.5 MB each, 15 times their bytes.
  - Computed: the line at its bound in weight, 8 of these requests, kept 60 MB; the 24 others kept up to 181 MB more until their refusal. How many are held at one instant depends on the speed of the database, hence one run of two.
  - Unknown: the share of garbage in the 392 MB of the failed run.
- [x] `BRJHM-FL4` — `clarification`: the same run did not reach a reading of the heap: `peak.test.ts` waited until the limit of 270 s. Deduced from the image log: the ZIP that looks for a taken place took it itself, just before the large text, which was then refused, and the test waited for a refusal that could not come. The test now sends the text again in that case. No assertion changes.
- [x] `BRJHM-FL5` — `clarification`, after the correction (CI run 51152740315 on `bfe22b527`):
  - The same 32 requests keep 0.7 MB of heap, on the API and on the agent route, and those that get the place are served from their whole JSON.
  - In the image, heap of Pages, garbage included: 278 MB at most, 106 MB under the guard. The large uploads without a line: 246 MB at most. While the heavy requests arrive: 76 MB at most.
  - Resident memory: 887 MiB at most, for a limit of 1088 in the test. Longest silence of Pages: 2015 ms, against 1693 and 1300 ms in the two runs of main; one run, cause unknown.
- [ ] `BRJHM-FL6` — `attention`: `validate-cluster-mesh (postgres)` failed in the same run (two tests of `postgres-transactions.spec.ts`, `outcome: unknown`). It passed in the run before on this branch, which does not touch that package. Cause unknown.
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

- [x] **Lot 1 — Measure**
  - [x] The joint program gives the last and the highest reading of each heap on `/heap`.
  - [x] The image test writes the heap of Pages for each step.
  - [x] A unit test measures the live heap of 32 requests that wait, after a collection.

- [ ] **Lot 2 — Correct**
  - [x] A request that waits keeps its bytes, outside the heap, and not the objects of its JSON.
  - [x] The image test asks for 32 MB of margin under the guard.
  - [ ] Lot gate:
    - [x] `make typecheck-pages lint-pages ENV=test-joint-heap-margin`
    - [x] `make -f apps/joint/Makefile typecheck-joint lint-joint ENV=test-joint-heap-margin`
    - [x] **API tests**: `packages/pages/tests/{body-admission,artifact-routes,artifact-comments-list,mcp-oauth,artifacts-host}.test.ts` (updated), `json-shape-limit.test.ts` (existing)
      - [x] Red before (241.1 MB kept, 16 allowed), green after (0.7 MB), both in the CI; not run on the workstation
      - [x] `make test-pages`: 353 passed; `test-pages-db`: 401 passed, 2 skipped (Docker only)
    - [x] **Joint tests**: `apps/joint/tests/{health,supervisor}.test.ts` (updated), the others (existing)
      - [x] `make -f apps/joint/Makefile test-joint ENV=test-joint-heap-margin`
    - [x] **Image tests**: `apps/joint/tests/image/peak.test.ts` (updated), by `validate-joint` of the CI
    - [x] **UI tests**, **E2E tests**: N-A, no user interface changes.

- [ ] **Lot 3 — Final validation**
  - [x] The margin is stated from the readings of the image test, before and after.
  - [ ] Draft pull request with this file as its body; CI verified.
  - [ ] Once accepted: commit removal of `BRANCH.md`, then merge by the conductor.
