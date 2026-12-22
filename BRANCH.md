# Feature: JI-2 joint image (Pages and Remote in one image)

## Objective
Build and test one image that holds the published Remote image untouched, Pages and the joint program, with the same command for us, CI and k8s (design 5.4 "JI-2", 3.5, 3.6, 3.8, 5.1; pull request C).

## Scope / Guardrails
- Scope limited to the joint image recipe, its make targets and its image gates.
- No migration.
- Make-only workflow, no direct Docker commands.
- Root workspace `~/src/sentropic` is reserved for user dev/UAT (`ENV=dev`) and must remain stable.
- Branch development happens in the isolated clone `tmp/clones/joint-image`.
- Automated test campaigns run on `ENV=test-joint-image`, never on `ENV=dev`.
- In every `make` command, `ENV=<env>` is the last argument.
- All new text in English.
- One heavy run at a time on `kiri`, each behind `timeout`; exit 137 or 255 means a host cut: rerun before analysis.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `apps/joint/Dockerfile`
  - `apps/joint/Dockerfile.dockerignore`
  - `apps/joint/image.mk`
  - `apps/joint/tests/image/**`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `packages/**`
  - `apps/joint/src/**`, `apps/joint/Makefile`, `apps/joint/package.json`, `apps/joint/tsconfig.json` (lane JI-1)
  - `.security/vulnerability-register.yaml`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `package-lock.json` (JI2-EX6)
  - `scripts/ci/base-images-allowlist.json` (JI2-EX1)
  - `scripts/ci/consumer-boundaries.json` (JI2-EX2)
  - `.github/workflows/ci.yml` (JI2-EX3)
  - `scripts/ci/{ci-dag.test.mjs,ci-expected-results.test.mjs,publish-joint-image.mjs,publish-joint-image.test.mjs}` (JI2-EX5)
- **Exception process**:
  - Declare exception ID `JI2-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- [x] JI2-EX1 `acknowledge`: one entry in `scripts/ci/base-images-allowlist.json` for the published Remote image. Reason: `check-base-images` refuses a base outside `ghcr.io/rhanka/base`. Impact: this file and stage only. Rollback: remove the entry.
- [x] JI2-EX2 `acknowledge`: the design asks for one entry in `scripts/ci/consumer-boundaries.json`. `assertBoundariesCovered` (`scripts/ci/ci-affected-set-lanes.mjs`) throws on a component without a lane, so the entry alone would turn every CI run into a global one. No entry is needed: a change under `apps/joint` already selects `global`. Not used; accepted by the conductor on 21 December.
- [x] JI2-EX3 `acknowledge`: jobs `validate-joint` and `publish-joint-image` (switched on for main by decision of the conductor, 21 December) in `ci.yml`. J2-2 released the file on 21 December, before the merge of pull request A. Impact: one more PR job. Rollback: remove the two jobs.
- [x] JI2-EX4 `acknowledge`: the commit that replaces the previous `BRANCH.md` exceeds 150 lines, because it removes the plan of a merged branch.
- [x] JI2-EX5 `acknowledge`: `scripts/ci/ci-dag.test.mjs` (one job name, `publish-joint-image`, in the list of jobs that may hold registry credentials), `scripts/ci/publish-joint-image.mjs` and `scripts/ci/publish-joint-image.test.mjs` (new), `scripts/ci/ci-expected-results.test.mjs` line 98 (28 validators become 29). Reason: our CI publishes the joint image, k8s has no right to push packages. Impact: one job, on a push to main only. Rollback: remove the job, the two files and the name. Approved by the conductor on 21 December; the review looks at the guard change in particular.
- [x] JI2-EX6 `acknowledge`: one entry in the root `package-lock.json`, `packages/pages/node_modules/@sentropic/cluster-mesh` 0.45.0, identical to the one in `packages/pages/package-lock.json`. Reason: main `1abc568cd` moves the workspace to 0.45.1 while Pages asks for exactly 0.45.0, and the merged lock was refused (`ERESOLVE`, `test-remote-workspace`). Impact: root installs only; the joint image installs Pages from its own lock and keeps 0.45.0 in both trees. Rollback: remove the entry when Pages follows the workspace version. Approved by the conductor on 21 December.
- [x] JI2-FB1 `closed`: on main, Pages pins cluster-mesh 0.30.0 and Remote ships 0.45.0. With pull request A merged here, both trees hold 0.45.0 and the gate is green.
- [x] JI2-FB2 `clarification`: no stand-in is committed. The branch builds on the JI-1 skeleton `4dcbc6d58`, whose rows JI1-D1 to JI1-D5 stay in the plan of `feat/joint-host` and go to the pull request text.
- [ ] JI2-FB3 `attention`: Pages answers 503 to a comment written at the same moment as another one of the same user (PostgreSQL 40001, no second try in `server/comments` nor in the cluster-mesh transactions). In 2 min with two writers: 559 pages, 1200 answers 503. Not caused by the image; the traffic gate sends the command again with its idempotency key and prints the count.
- [x] JI2-FB4 `clarification`: review of 21 December, finding 2 asks to retry only on `cause === '40001'`. The answer never holds it: Pages writes the code of the storage error, `unavailable` (seen in the first traffic run). The traffic gate reads the SQL state in the database log instead: there must be at least as many conflicts as 503 answers, and any other database error fails. A conflict is a 40001, or a 55P03 (lock not obtained in 250 ms) whose statement touches the `cluster_mesh` schema: one run gave 699 answers 503 for 692 errors 40001, the rest being 55P03. The two are compared by count, not matched request by request. At least one conflict is required, so that a run proves something: this must change when defect `01MADW3X3SZ8YYBGZCR0BNBC3K` (lock of the scope row) is fixed. Accepted by the conductor.
- [x] JI2-FB5 `attention`: not covered on the joint image: the browser phase (`test-remote-browser`) and the workstation client phase (`test-remote-interop`) of Remote's candidate gate. Both take the image as `REMOTE_IMAGE`, so they should run on the same local copy as `test-joint-image-remote`; not tried. Cost seen in `validate-remote` of main `24a4c1ac2`: 6 min 14 s and 4 min 09 s for each job that runs them.
- [x] JI2-FB6 `attention`: a full thread stopped the whole program `f3bd6b499` in CI run 50963421729, but not in run 50969626470 on the same program: one green run proves little. `tests/memory.test.ts` (JI-1, part of `test-joint`, so of both CI jobs) repeats the case 20 times for each function. `heap.test.ts` also passed on the program that could crash: it shows that Pages keeps serving during a slow fill, on the image.
- [x] JI2-FB7 `attention`: the container scan cannot run on kiri: the root target gives Trivy `/var/run/docker.sock`, and the daemon behind it does not hold the image. The CI job is its only proof, so the scan runs right after the build.
- [ ] JI2-FB10 `attention`: `publish-joint-image` does not wait for `validate-pages`, while `publish-remote-image` waits for `validate-remote`: the image could be published with the own suites of Pages red on main. Decision of the conductor, 21 December: kept for this landing, the digest is handed over only once `validate-pages` is green on the same main commit. Pull request B adds the condition.
- [x] JI2-FB9 `clarification`: time limits against a hang, from measured CI durations: `validate-pages` 20 min (6 min 34 s), `validate-joint` 40 min (8 min 50 s, before the repeated memory suite), `publish-joint-image` 40 min (same gates; never run yet). In the image gate, one suite ends after 2 min plus 75 s for each minute of traffic.
- [x] JI2-FB8 `clarification`: `publish-joint-image` did not run the suites of the program, only the image gates, so an image could be published while the supervisor suite was red. It now runs them before the credentials. In `validate-joint` each gate runs even when another one is red; the job still fails.

## AI Flaky tests
- Not applicable: no AI test in this branch.

## Orchestration Mode (AI-selected)
- [ ] **Mono-branch + cherry-pick**
- [x] **Multi-branch**
- Rationale: lanes JI-1, JI-2 and pull request A are gathered on the branch of pull request C.

## UAT Management (in orchestration context)
- No UAT on this branch: it has no user surface. Acceptance happens in preprod (design 5.6).

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the rules, the design and the current Remote and Pages recipes.
  - [x] Confirm the clone, the branch and the ports `API_PORT=8770 UI_PORT=5170 MAILDEV_UI_PORT=1070`.
  - [x] Confirm the published Remote image of main `790290b3b`: `sha256:a9065829c7554f5c1599fcaf64663d12b6f2d09ae473ec1d54fcf57f39c2bf21`.
  - [x] Validate scope boundaries and declare exceptions.

- [x] **Lot 1 — Image, smoke and traffic on the JI-1 skeleton**
  - [x] `apps/joint/Dockerfile` and `apps/joint/Dockerfile.dockerignore`.
  - [x] `apps/joint/image.mk`: `build-joint-image`, `test-joint-image`, `traffic-joint-image`.
  - [x] Allowlist entry JI2-EX1.
  - [x] Lot gate:
    - [x] API tests: none touched. UI tests: none touched. E2E tests: none touched.
    - [x] New image test `apps/joint/tests/image/smoke.test.ts`: Remote's files identical, no shell, no npm, no promzard, no `/srv` file missing, one cluster-mesh version, no Remote package reachable from Pages, read-only disk, user 1000, `JOINT_FUNCTIONS=pages` serves.
    - [x] New image test `apps/joint/tests/image/traffic.test.ts`: publish, read and comment in a loop; memory and connections stay flat.
    - [x] New fixtures `apps/joint/tests/image/fixtures/{gate.sh,inventory.ts,prepare.ts,stack.ts}`.
    - [x] `make -f apps/joint/Makefile build-joint-image API_PORT=8770 UI_PORT=5170 MAILDEV_UI_PORT=1070 ENV=test-joint-image`
    - [x] `make -f apps/joint/Makefile test-joint-image API_PORT=8770 UI_PORT=5170 MAILDEV_UI_PORT=1070 ENV=test-joint-image`
    - [x] `make -f apps/joint/Makefile traffic-joint-image TRAFFIC_MINUTES=2 API_PORT=8770 UI_PORT=5170 MAILDEV_UI_PORT=1070 ENV=test-joint-image`
    - [x] `make -f apps/joint/Makefile test-joint-image-remote API_PORT=8770 UI_PORT=5170 MAILDEV_UI_PORT=1070 ENV=test-joint-image` (Remote's own candidate gate, inside the joint program)
    - [x] `make -f apps/joint/Makefile traffic-joint-image TRAFFIC_MINUTES=2 JOINT_TRAFFIC_FUNCTIONS=pages,remote API_PORT=8770 UI_PORT=5170 MAILDEV_UI_PORT=1070 ENV=test-joint-image` (both functions serving, 1 GiB)
    - [x] `make -f apps/joint/Makefile heap-joint-image API_PORT=8770 UI_PORT=5170 MAILDEV_UI_PORT=1070 ENV=test-joint-image` (`heap.test.ts`: a fixture in place of Remote fills its memory twice, Pages keeps serving, 1 GiB)
    - [x] `make check-base-images ENV=test-joint-image`
  - [x] First push; tell the conductor that k8s can try the build.

- [ ] **Lot 2 — Final program (after JI-1) and final Remote image**
  - [x] Merge `feat/joint-host` at `92072bebf`.
  - [x] Merge its final head after the review of JI-1: `2abf8456d`.
  - [x] Pin the Remote image published after #1314 (main `24a4c1ac2`): `sha256:d1bc2f85a07ed8eeb87f24e6dc00308c256d3e64b234c155ca5d00fca617a353`.
  - [x] Pin the Remote image published after #1316 (main `e6819a744`): `sha256:8562bd3fdd141c430d45f9fee72aadedc1991baa4598b67650d908afdcb15c03`; one line, the last `FROM` of the Dockerfile.
  - [x] Rerun the Lot 1 gate, locally on the program `88bb5511a`; the last program change (`90247004d`, a stopping thread is never cut) is proven by CI only.
  - [x] Open the draft pull request C.

- [ ] **Lot 3 — Production Pages (after pull request A)**
  - [x] Merge pull request A, drop the nested comments install from the recipe.
  - [x] Merge the final head of pull request A (`fefbfdfd8`, main `e6819a744` included) before this pull request leaves draft.
  - [x] The one-version gate is green; rerun the Lot 1 gate.

- [x] **Lot 4 — CI (after J2-2 releases `ci.yml`)**
  - [x] Job `validate-joint`, required by `ci-gate`.
  - [x] Job `publish-joint-image`, on a push to main only: build, smoke, traffic, scan, then publication of the same image.
  - [x] Workflow contract suites that read `ci.yml`.

- [ ] **Lot N-2** UAT
  - [ ] None on this branch: no web app, Chrome plugin or VSCode plugin surface is touched.

- [ ] **Lot N-1 — Docs consolidation**
  - [ ] None: the specifications belong to lane DOC.

- [ ] **Lot N — Final validation**
  - [ ] Smoke and 2 min traffic pass locally and in CI on the final head.
  - [ ] No package version bump needed: no `packages/<pkg>/src` file changes.
  - [ ] Final gate step 1: create/update PR using `BRANCH.md` text as PR body (source of truth).
  - [ ] Final gate step 2: run/verify branch CI on that PR and resolve remaining blockers.
  - [ ] Final gate step 3: once CI is `OK`, commit removal of `BRANCH.md`, push, and merge (conductor).
