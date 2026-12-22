# Feature: Protect the shared process from large Pages uploads (J2-4, `feat/pages-upload-limit`)

## Objective
- [ ] Pages will share its process with Remote. One upload must not be able to end both: one large body at a time, and a JSON publication is refused before it can fill the memory.
- [ ] First part of pull request B. JI-3 (manifests) and JI-4 (image) are merged into it and add their own paths and lots to this file.

## Scope / Guardrails
- [x] Branch created from `fefbfdfd8` (head of #1317); isolated clone `tmp/clones/pages-upload-limit`.
- [x] Make-only; `DOCKER_CONTEXT=kiri`; API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 `ENV=test-pages-upload-limit` last. One test container at a time, through the shared queue.
- [ ] **Not tested yet**: the code below is pushed so that it does not stay on one machine only. No suite, type check or lint has run on it.
- [x] Commits of at most 150 changed lines; no attribution trailer; no force-push; no merge to main.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths**:
  - `BRANCH.md`
  - `packages/pages/server/body-admission.ts` (new), `packages/pages/server/router.ts`
  - `packages/pages/tests/body-admission.test.ts` (new), `packages/pages/tests/json-shape-limit.test.ts` (new), `packages/pages/tests/upload-publish-large-body.test.ts`
- **Forbidden Paths**: every other path, including `Makefile`, `docker-compose*.yml`, `.github/workflows/**` and `packages/artifacts/**`.
- **Conditional Paths** (`BRJ24-EXn` required): `packages/pages/tests/fixtures/upload-site.ts`, `packages/pages/shell/svelte/src/api.ts`.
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

## Feedback Loop
- [x] `BRJ24-FL1` — `clarification`: the design limits a JSON text to 100,000 values. `bytes: [0..255, ...]` is the only binary encoding of a JSON publication, so this would refuse any image above about 100 KB. Integers from 0 to 255 at the start of a list are therefore counted apart.
- [ ] `BRJ24-FL2` — `attention`: `@sentropic/artifacts` turns the content of a JSON publication into lists of numbers at least three times (`mcp-core.ts:278`, `http.ts:635`, `http.ts:654`), 8 bytes of heap per byte of content. A publication far below 64 MiB can end the process. This branch limits its size; keeping `Uint8Array` in the package is a separate lot, after the landing.
- [x] `BRJ24-FL3` — `clarification`: a client that stops sending is cut by the HTTP server's own limit (`requestTimeout` 30 s, applied between 30 s and 60 s), which frees the place. A shorter limit of our own would refuse slow uploads accepted today.
- [ ] `BRJ24-FL5` — `attention`: merging main (cluster-mesh 0.45.1) in `331eaac79` lost the nested `packages/pages/node_modules/@sentropic/cluster-mesh` 0.45.0 entry of the root `package-lock.json`. Root installs then fail (`EUSAGE`, `ERESOLVE`; 20 red checks in run 50974304895). Fixed in #1319 (`JI2-EX6`). At the next merge, take the lock of main and check the root install before any push.
- [x] `BRJ24-FL4` — `clarification`: after a disconnect during the publication itself, the place is free when that work ends, not before, because its memory is still in use.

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
  - [x] A refused body is dropped for 25 s at most, then the answer leaves.
  - [x] ZIP: the 64 MiB limit already applies to the bytes really unpacked (`adapters/zip.ts`, `inflateRawSync` with the remaining budget; `v0-s3.test.ts` "caps real inflated bytes").
  - [ ] Lot gate:
    - [ ] `make test-pages SCOPE="tests/body-admission.test.ts" API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`

- [ ] **Lot 2 — Count a JSON text before it is parsed**
  - [ ] Measure the largest JSON publication that passes ten times in a row: production conditions, then joint thread (448 MB, guard at 384 MB of heap).
  - [ ] Two shapes cost far more than their size: 64 MiB of empty lists end a process of 448 MB, 64 MiB of one-digit numbers take 1 GiB. Both are counted and refused before `JSON.parse`, on both routes.
  - [ ] 413 with a text that names the signed upload and the form, the same for the API and the agent route.
  - [ ] Lot gate:
    - [ ] `make test-pages SCOPE="tests/json-shape-limit.test.ts" API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`
    - [ ] `make test-pages SCOPE="tests/upload-publish-large-body.test.ts" API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`

- [ ] **Lot 3 — Final validation**
  - [ ] `make typecheck-pages lint-pages API_PORT=8766 UI_PORT=5166 MAILDEV_UI_PORT=1066 ENV=test-pages-upload-limit`
  - [ ] Draft pull request B; `validate-pages` green in CI, still with exactly 2 skips.
  - [ ] Merge `origin/main` once #1317 is merged.
