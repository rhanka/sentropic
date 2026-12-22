# Feature: Follow-ups of the shared process, before the joint trial (`feat/pages-line-followups`)

## Objective
- [ ] Bound the memory of the requests that wait beside a large upload, stop a comment from failing for a moment of load, and answer clearly when a path is already staged.
- [ ] In the same pull request, once #1322 is published: Pages on `@sentropic/artifacts` 0.2.36, and its limits measured again.

## Scope / Guardrails
- [x] Branch created from `fb6b4016f` (main after #1321); isolated clone `tmp/clones/pages-upload-limit`.
- [x] Make-only; `DOCKER_CONTEXT=kiri`; API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 `ENV=test-pages-upload-limit` last. One heavy run at a time, through the shared queue.
- [x] Commits of at most 150 changed lines; no attribution trailer; no force-push; no merge to main.
- [ ] No pull request before the signal of the conductor: the owner has not accepted this one yet.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `BRANCH.md`, `packages/pages/docs/mcp.md`
  - `packages/pages/server/{body-admission.ts,router.ts,app.ts}`, `packages/pages/server/v1/artifact-routes.ts`
  - `packages/pages/tests/{body-admission,artifact-routes,comments-listings}.test.ts`, `packages/pages/tests/fixtures/upload-site.ts`
  - `apps/joint/tests/image/peak.test.ts`, `apps/joint/tests/image/fixtures/stack.ts`
  - After #1322: `packages/pages/package.json`, its lock and the root lock
- **Forbidden Paths**: every other path, including `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `packages/artifacts/**` and `packages/cluster-mesh/**`.
- **Conditional Paths** (`BRPLF-EXn` required): `packages/pages/shell/svelte/src/reader-comments.ts`.
- **Exception process**:
  - [x] `BRPLF-EX1` (approved by the conductor): `packages/pages/shell/svelte/src/reader-comments.ts`, the page sends a refused comment request again.
    - Rationale: PostgreSQL ends a transaction of the comments that stays idle for 1 s, which a large upload can cause. The person had to post again, or saw "Comments are unavailable" after a comment that was recorded.
    - Impact: this file no longer equals the production copy (`sentropic-apps` `280d4632a`). A later synchronisation must keep this change.
    - Rollback: revert the commit.

## Feedback Loop
- [x] `BRPLF-FL1` — `clarification`: 32 waiting requests of 0.5 MiB, made of small JSON objects, ended Pages beside the largest text (388 MB of heap, guard at 384 MB). #1321 has this defect. The line now holds 4 MiB of JSON at most, 1 MiB for one account.
  - Peak test on a loaded workstation. Without this bound, the load above ends Pages (385 MB of heap). With it, four runs pass: 960, 958, 873 and 960 MiB resident, for a limit of 1088.
- [x] `BRPLF-FL2` — `clarification`: `validate-joint` failed on main (run 51002513520) with a 503 on a comment. PostgreSQL had ended two transactions idle for more than 1 s (`25P03`). The test sent refused writes again, but not the reading that follows.
  - The final check of the comments, after the uploads, still has a single try. No time limit changes, and the 1 s limit of the transactions stays.
- [ ] `BRPLF-FL3` — `attention`: the canonical comments router answers `incomplete` for every error it does not know, not only for the database. The page also sends these again, three tries at most.
- [ ] `BRPLF-FL4` — `deferred`, outside this lot: requests of 1 MiB at most that never read stored files do not wait, and nothing bounds how many are handled at once. This was so before #1321.
  - Estimate by calculation, not measured: 10 to 12 MB of heap for one JSON of 50,000 small objects, so 30 to 35 of them held at the same instant would reach the guard at 384 MB. The closest measure is `BRPLF-FL1`: 32 of them in the line, beside the largest text, ended Pages.
- [ ] `BRPLF-FL5` — `attention`: the commit route of the upload page answered 500 for a path already staged, and now 409 `path_already_staged`. The upload page of 0.2.36 asks for another path on that code, so this change must be released with 0.2.36 or before it.
  - `artifacts_commit_upload` does not change here: 422 `verification_failed`, with the wrong reason `size/digest/MIME mismatch`. From artifacts 0.2.36 on it has `details.variant` `path_already_staged`.
- [x] `BRPLF-FL7` — `clarification`: the comment form blocks a second send while the first one runs. `CommentComposer.svelte` of `@sentropic/design-system-svelte` 0.73.0, the installed version: `submitBody` sets `internalSubmitting` before any `await` and returns at once while it is set; the text, both buttons and the keyboard shortcut are blocked.
- [x] `BRPLF-FL8` — `clarification`: a connection lost after the comment was recorded made a duplicate when the person posted again. A draft now keeps its ids until a definitive answer. Seen red on PostgreSQL first. A page reload loses these ids, and the draft with them.
- [ ] `BRPLF-FL6` — `attention`: with artifacts 0.2.34, Pages stays without an answer for 1159 ms at most during an upload at the limit (four runs on a workstation), and 1212 ms at most beside a full line (three runs). PostgreSQL ends an idle transaction of the comments after 1 s. To compare with 0.2.36.

## AI Flaky tests
- [x] N-A: no AI provider in this scope.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**
- [ ] **Multi-branch**
- Rationale: one small lot, one test cycle. The change of `packages/artifacts` belongs to #1322.

## UAT Management (in orchestration context)
- No UAT on this branch. The owner checks preprod after the joint image is deployed.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the review of #1321, its four minor points, and declare scope and exceptions.

- [ ] **Lot 1 — The waiting line**
  - [x] A request whose client has just left never gets the place.
  - [x] The line is bounded by the JSON that it holds (`BRPLF-FL1`).
  - [x] The 413 says that text and other files are counted together.
  - [x] The tests wait for the request to be in line, instead of 50 ms.
  - [x] Peak test on the image: the line full in number, then in weight, with the load that ended Pages.
  - [x] Lot gate:
    - [x] `make test-pages SCOPE="tests/body-admission.test.ts" API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`
    - [x] `make -f apps/joint/Makefile peak-joint-image API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`

- [ ] **Lot 2 — Clear answers**
  - [x] 409 `path_already_staged`, seen red (500) on PostgreSQL first.
  - [x] The page sends a refused comment request again: same key, three tries at most, only for the two answers of the comments storage.
  - [x] Against PostgreSQL: one comment, whether the first try was recorded or not; an error after three tries.
  - [x] Lot gate:
    - [x] `make -f packages/pages/Makefile test-pages-db SCOPE="tests/comments-listings.test.ts tests/artifact-routes.test.ts" PAGES_TEST_APPARMOR=unconfined API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`

- [ ] **Lot 3 — Pages on `@sentropic/artifacts` 0.2.36** (after #1322 is published)
  - [ ] Version and locks; the root install is checked before any push.
  - [ ] Measure the largest publication and the largest edited release again, then set the limits in `server/body-admission.ts`.
  - [ ] Measure how long a large publication holds the server, with the peak test.

- [ ] **Lot 4 — Final validation**
  - [x] `make typecheck-pages lint-pages API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`
  - [x] Full Pages suite with PostgreSQL before lot 3: 400 passed, 2 expected skips.
  - [ ] The same suite again after lot 3.
  - [ ] CI green, with the peak step of `validate-joint`.
