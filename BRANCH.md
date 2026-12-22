# Feature: Protect the shared process from large Pages uploads (J2-4, `feat/pages-upload-limit`)

## Objective
- [ ] Pages will share its process with Remote. One upload must not be able to end both: one large body at a time, and a JSON publication is refused before it can fill the memory.
- [ ] Pull request B: JI-3 (manifests of the shared pod) is merged into it; JI-4 (memory peak on the image) follows on this branch.

## Scope / Guardrails
- [x] Branch created from `fefbfdfd8` (head of #1317); isolated clone `tmp/clones/pages-upload-limit`.
- [x] Make-only; `DOCKER_CONTEXT=kiri`; API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 `ENV=test-pages-upload-limit` last. One test container at a time, through the shared queue.
- [x] Commits of at most 150 changed lines; no attribution trailer; no force-push; no merge to main.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `BRANCH.md`
  - `packages/pages/server/body-admission.ts` (new), `packages/pages/server/router.ts`
  - `packages/pages/tests/body-admission.test.ts` (new), `packages/pages/tests/json-shape-limit.test.ts` (new), `packages/pages/tests/upload-publish-large-body.test.ts`
  - From JI-3, by merge: `packages/remote/deploy/k8s/joint/**`, `packages/remote/deploy/k8s/overlays/joint-{preprod,prod}/**`, `packages/remote/equivalence.json`, `packages/remote/scripts/{render-activation.sh,preprod-release.ts}`, `packages/remote/tests/{joint-manifests,overlay-contract,activation-render}.test.ts`
  - Review of `8c5221f90`: `packages/pages/server/v1/artifact-routes.ts`, `packages/pages/tests/artifact-routes.test.ts`
  - JI-4: `apps/joint/tests/image/peak.test.ts` (new), `apps/joint/tests/image/{traffic,heap}.test.ts`, `apps/joint/tests/image/fixtures/{terminal.ts,stack.ts,gate.sh}`; the limits are documented in `packages/pages/docs/mcp.md`
- **Forbidden Paths**: every other path, including `Makefile`, `docker-compose*.yml`, `.cursor/rules/**`, `packages/artifacts/**`, and the base, `db`, `preprod` and `prod` manifests of Remote.
- **Conditional Paths** (`BRJ24-EXn` or `JI3-EXn` required): `packages/pages/tests/fixtures/upload-site.ts`, `packages/pages/shell/svelte/src/api.ts`, `packages/pages/server/app.ts`, `.github/workflows/ci.yml`, `scripts/ci/publish-joint-image.test.mjs`, `apps/joint/image.mk`, `packages/remote/Makefile`, `packages/remote/tests/browser-gate/workstation.ts`, `packages/remote/tests/pages-data-copy*.test.ts`, `packages/remote/tests/fixtures/pages-copy.ts`.
- **Exception process**:
  - [x] `BRJ24-EX1` (approved by the conductor): `packages/pages/tests/fixtures/upload-site.ts` (new).
    - Rationale: both new suites need the real site router over HTTP without a database. Impact: tests only. Rollback: delete the file with the two suites.
  - [x] `BRJ24-EX2` (approved by the conductor): `packages/pages/shell/svelte/src/api.ts`, one line, the French text of the `upload_busy` refusal.
    - Rationale: without it the browser only says that the page could not be published.
    - Impact: this file no longer equals the production copy (`sentropic-apps` `280d4632a`). A later synchronisation must keep this line.
    - Rollback: remove the line.
  - [x] `BRJ24-EX3` (requested by the conductor): `packages/pages/server/app.ts`, an `error` listener on each connection of the session pool.
    - Rationale: the pool only listens to its idle connections. It runs single queries today, which are safe; a later transaction could stop Pages, the defect seen in production.
    - Impact: none today. `database-connection-loss.test.ts` already cuts this pool during a sign-out, and passes with or without this line. Rollback: remove the two lines.
  - [x] `BRJ24-EX4` (requested by the conductor, `JI2-FB10`): `.github/workflows/ci.yml` and its test `scripts/ci/publish-joint-image.test.mjs`.
    - Rationale: `publish-joint-image` could publish while `validate-pages` was red. The shared image also lacked two gates of Remote: the real browser and the published h2a client.
    - Impact: the publication waits for `validate-pages`; `validate-joint` and `publish-joint-image` gain three steps with the peak, about 12 min more by estimate, limit still 40 min. Rollback: revert the commit.
  - [x] `BRJ24-EX5` (requested by the conductor): `apps/joint/image.mk`, targets `browser-joint-image-remote` and `interop-joint-image-remote`.
    - Rationale: they run the gates of Remote on the shared image. Impact: tests only. Rollback: revert the commit.
  - [x] `BRJ24-EX6`: `packages/remote/tests/browser-gate/workstation.ts`, an optional `shell`, and the credit of a terminal.
    - Rationale: the shared image has no shell, so the terminal of the peak test runs a clock on Node. The stub also counted the JSON of each line against its credit, while Remote counts the output itself: it went silent after 123 lines.
    - Impact: tests only, bash stays the default. Rollback: revert the commit.
  - [x] `BRJ24-EX7` (requested by the conductor): `packages/remote/Makefile`, `equivalence.json` and the three files of the Pages copy suite, taken from `fix/copy-suite-split` `e937162aa`.
    - Rationale: the suite passed its 60 s limit per file in CI (run 50983839084). Impact: tests only, 41 tests as before, same limit. Rollback: revert the commit.
  - [x] `BRJ24-EX8`: `packages/pages/server/{app.ts,v1/artifact-application.ts}` and `packages/pages/tests/mcp-oauth.test.ts`, for the waiting line of `BRJ24-FL11`.
    - Rationale: the line must end when the server closes, and the routes must read the signed size of a staged file. The conductor approved the correction; it was told of these files after the change.
    - Impact: one signal, one field, one fixture. Rollback: revert the commit.
  - [x] `JI3-EX1` (from JI-3): `packages/remote/Makefile` knows the two joint tiers. Its exact total of manifest tests goes from 76 to 122: JI-3 adds 46.
    - Rationale: without it the new overlays can be neither tested nor released. Impact: `render-remote-preprod` accepts `TIER`, default unchanged. Rollback: revert the commit.

## Feedback Loop
- [x] `BRJ24-FL1` — `clarification`: the design limits a JSON text to 100,000 values. `bytes: [0..255, ...]` is the only binary encoding of a JSON publication, so this would refuse any image above about 100 KB. Integers from 0 to 255 at the start of a list are therefore counted apart.
- [ ] `BRJ24-FL2` — `attention`: `@sentropic/artifacts` turns the content of a JSON publication into lists of numbers at least three times (`mcp-core.ts:278`, `http.ts:635`, `http.ts:654`), 8 bytes of heap per byte of content. A publication far below 64 MiB can end the process. This branch limits its size; keeping `Uint8Array` in the package is a separate lot, after the landing.
- [x] `BRJ24-FL3` — `clarification`: a client that stops sending is cut by the HTTP server's own limit (`requestTimeout` 30 s, applied between 30 s and 60 s), which frees the place. A shorter limit of our own would refuse slow uploads accepted today.
- [ ] `BRJ24-FL5` — `attention`: merging main (cluster-mesh 0.45.1) in `331eaac79` lost the nested `packages/pages/node_modules/@sentropic/cluster-mesh` 0.45.0 entry of the root `package-lock.json`. Root installs then fail (`EUSAGE`, `ERESOLVE`; 20 red checks in run 50974304895). Fixed in #1319 (`JI2-EX6`). At the next merge, take the lock of main and check the root install before any push.
- [x] `BRJ24-FL4` — `clarification`: after a disconnect during the publication itself, the place is free when that work ends, not before, because its memory is still in use.
- [ ] `BRJ24-FL6` — `acceptance`: largest publication that passes ten times in a row. Local runs, one series, loaded machine; production is reproduced, not the pod itself.
  - Text: production 3 MiB (3.3 fails), joint thread 4 MiB (4.4 fails). Inline bytes: 2 MiB on both (2.2 fails on both).
  - The conductor chose 3 MiB of text and 1.5 MiB of inline bytes for preprod, with one shared budget. Both values stand together in `server/body-admission.ts`.
  - Change for users, for the owner to accept or not before production: an image of 1.5 to 2 MiB sent in JSON is refused, and so is a single text publication slightly above 3 MiB. The signed upload and the form keep their limits.
- [x] `BRJ24-FL7` — `clarification`: bytes read back from the storage take the single place too: a commit of a signed upload, a bundle with assets, a revert, and edits. A revert or an edit goes without it when the files of its release, listed from the database, hold 1 MiB at most. A declared size is never trusted; the signed size of a staged file is (`BRJ24-FL11`).
- [x] `BRJ24-FL8` — `acceptance`: `artifacts_publish` with `edits` loads the whole release and turns it into lists of numbers (`packages/artifacts/src/http.ts:852`), and no size limit of the request sees it. Largest release edited ten times in a row, the same in production conditions and in the joint thread:
  - One HTML file: 9.9 MiB passes, 10.6 fails. A page with two images: 14 MiB passes, 15.1 fails. One series, loaded machine.
  - No page that can be edited today is lost, within these steps. The conductor accepted a 413 `release_too_large_to_edit` above 10 MiB of text or 14 MiB of other files, with one shared budget.
- [x] `BRJ24-FL9` — `acceptance`: with 1 GiB, two uploads at the limit beside a live Remote terminal took 699, 718, 829, 848, 858, 866, 910 and 913 MiB of resident memory: two runs out of eight above 85 % (870 MiB), none at the limit.
  - Worst run: 846 MiB private, of which 140 MiB before the uploads. Likely cause, not proved: the lists of numbers of `BRJ24-FL2`, since the peak rises mostly with JSON publications.
  - The conductor chose a limit of 1280Mi for the pod, 85 % kept (1088 MiB), same heaps. The preprod quota of 3Gi already asked for covers it: 2432Mi by calculation, 2944Mi with a second backup.
- [ ] `BRJ24-FL10` — `attention`: while Pages reads a large JSON publication, a comment may get 503 and must be sent again (Track `01MADW3X3SZ8YYBGZCR0BNBC3K`). No accepted comment was lost.
- [x] `BRJ24-FL11` — `clarification`: the upload page commits four files at a time. Since `d84f18188` each commit took the single place, so the others got 503, and the page then asked for a new path and dropped the file (run 50992709692, `validate-pages`). Reproduced in Chromium with four files.
  - A staged file of 1 MiB at most no longer takes the place: the signed address accepts exactly the size kept in its session.
  - Every other call that reads stored files waits for its turn: 45 s at most, 32 requests, 8 for one account. A waiting request leaves the line when its client goes away, and the line ends when the server closes.
  - The wrong question of the page is in `packages/artifacts/src/server/upload-page.ts`, outside this branch; it is described in the note of the other lane.
- [ ] `BRJ24-FL12` — `attention`: known limit. A small edit goes without the place. If another publication makes a heavy release current between the check and the commit, the conflict loads that whole release beside another large body (`packages/artifacts/src/http.ts:527`). It is rare, and taking the place for every small edit would make them all wait. The conductor has it corrected at the source: `conflictSource` will load only the edited files.
- [ ] `JI3-FB2` — `attention`: `split-release.mjs` of sentropic-apps refuses a joint render, and a renewal of Remote through its workflow would take Pages out of the pod. Until sentropic-apps#136 is merged, release preprod with `render-remote-preprod TIER=joint-preprod`; the README of the joint overlay holds the check to run first.
- [x] `JI3-FB1`, `JI3-FB3`, `JI3-FB4` — `clarification`: settings and health answers match the joint program; line C of `MOVE.md` comes first in preprod; the required Pages Secrets are listed in `packages/remote/deploy/k8s/joint/README.md`, and a missing one keeps the whole pod down.

## AI Flaky tests
- [x] N-A: no AI provider in this scope.

## Orchestration Mode (AI-selected)
- [ ] **Mono-branch + cherry-pick**
- [x] **Multi-branch**
- Rationale: JI-3 and JI-4 are built by other sessions and merged here for one pull request.

## UAT Management (in orchestration context)
- No UAT on this branch. The owner checks preprod after the joint image is deployed.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the design (sections 3.4 and 5.3 "J2-4"), `router.ts`, `app.ts` and the publication path in `packages/artifacts`.
  - [x] Declare scope and exceptions.

- [ ] **Lot 1 — One large body at a time**
  - [x] A body above 1 MiB, and every ZIP, needs the single place, on the form, the API and the agent route. The next one gets 503 `upload_busy` with `Retry-After: 5`, before the hourly count.
  - [x] The place is freed when the request ends, whatever the reason. An anonymous request never takes it.
  - [x] Bytes read back from the storage take the place too (`BRJ24-FL7`), on the direct, agent and upload page routes.
  - [x] In the older mode too, a busy refusal costs no hourly attempt.
  - [x] Calls that read stored files wait for their turn, small ones pass at once (`BRJ24-FL11`), four files at a time in Chromium.
  - [x] A refused body is dropped for 25 s at most, then the answer leaves.
  - [x] ZIP: the 64 MiB limit already applies to the bytes really unpacked (`adapters/zip.ts`, `inflateRawSync` with the remaining budget; `v0-s3.test.ts` "caps real inflated bytes").
  - [ ] Lot gate:
    - [x] `make test-pages SCOPE="tests/body-admission.test.ts" API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`

- [ ] **Lot 2 — Count a JSON text before it is parsed**
  - [x] Measure the largest JSON publication that passes ten times in a row: production conditions, then joint thread (448 MB, guard at 384 MB of heap).
  - [x] Limit the content of a JSON publication (`BRJ24-FL6`): both sides of each limit are tested on both routes, and the form passes above.
  - [x] Two shapes cost far more than their size: 64 MiB of empty lists end a process of 448 MB, 64 MiB of one-digit numbers take 1 GiB. Both are counted and refused before `JSON.parse`, on both routes.
  - [x] 413 with a text that names the signed upload and the form, the same for the API and the agent route.
  - [x] A character written `\uXXXX` counts as its own size, pairs included, whatever the encoder of the client.
  - [x] An edit of a release too large to edit is refused before it is loaded (`BRJ24-FL8`).
  - [ ] Lot gate:
    - [x] `make test-pages SCOPE="tests/json-shape-limit.test.ts" API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`
    - [ ] `make test-pages SCOPE="tests/upload-publish-large-body.test.ts" API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`

- [ ] **Lot 3 — Assembly of pull request B**
  - [x] Merge `origin/main` `9849ebcb4` with its root lock, then JI-3 `0244d2e37`.
  - [x] `publish-joint-image` waits for `validate-pages`; the browser and h2a gates of Remote run on the shared image.
  - [x] Every result of `validate-pages` is tested against the publication: success, failure, cancelled, skipped.
  - [x] The Pages copy suite is split in three files (`BRJ24-EX7`).
  - [ ] Lot gate:
    - [x] `make install-internal-packages API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`
    - [x] `make -f packages/remote/Makefile test-remote-workspace API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`
    - [x] `make -f packages/remote/Makefile test-remote-manifests API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`

- [ ] **Lot 4 — JI-4: memory peak on the shared image**
  - [x] Two uploads at the limit at the same time, with a Remote terminal open: it still answers (slowest line 95 ms, longest silence 188 ms over six runs), no accepted comment is lost.
  - [x] The peak stays under 85 % of the limit of the pod, 1280Mi (`BRJ24-FL9`): 727, 903 and 758 MiB at that limit.
  - [x] The traffic test looks for a connection never given back, instead of comparing two quarters (`127f0f6aa`, also for #1320).
  - [ ] Lot gate:
    - [x] `make -f apps/joint/Makefile peak-joint-image API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`
    - [ ] `validate-joint` green in CI with the peak step

- [ ] **Lot 5 — Final validation**
  - [x] `make typecheck-pages lint-pages API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`
  - [ ] Draft pull request B; `validate-pages` green in CI, still with exactly 2 skips.
  - [x] Merge `origin/main` `f178605ef` (#1320) with its root lock.
