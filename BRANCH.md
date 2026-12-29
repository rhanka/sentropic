# Feature: Private files through nginx (Pages server C1 to C14b, then C16 to C18b)

## Objective
- [ ] nginx sends the private files of Pages; the application only checks the right.
- [ ] First server part only: C1 to C6b bench files, C7 CI lane, C8 signGet, C9 proxy-answer, C10 insertion-mark.
- [x] Second server part on top of C1 to C10: C11b, C11c, C11a, C12a, C12b, C13a, C14a, C14b only. Not C15 or later; no yes is given yet. C13b added by Lot 8b.
- [ ] Third server part: C16, C17a, C17b, C18a, C18b. The second socket answers; without an nginx, visitors keep the present door unchanged.

## Scope / Guardrails
- [x] Worktree `tmp/nginx-files` on branch `feat/pages-nginx`, on top of `main`, without the comment follow work.
- [x] No new dependency. The artifacts version bump to 0.2.38 lands in this part (server1 review B2) with its own lockfile entries only; C15 keeps the publication itself.
- [x] The trial workflow `private-files-trial.yml` is not merged; C7 adds its lane to `ci.yml` instead.
- [x] Proven bench files are copied exactly in C1 to C6b; any change is listed in the build report with its reason.
- [x] Make-only workflow, no direct Docker commands. Root workspace left untouched; tests run in CI on dedicated environments, never `ENV=dev`.
- [x] All new text in English.
- [x] `tmp/mesh-levels`, `tmp/capture` and `tmp/conductor-perf` are never touched.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/artifacts/nginx/**`
  - [x] `packages/artifacts/package.json`
  - [x] `packages/artifacts/src/adapters/s3-downloads.ts`
  - [x] `packages/artifacts/src/content/proxy-answer.ts`
  - [x] `packages/artifacts/tests/s3-download-presign.test.ts`
  - [x] `packages/artifacts/tests/proxy-answer.test.ts`
  - [x] `packages/pages/server/insertion-mark.ts`
  - [x] `packages/pages/tests/insertion-mark.test.ts`
  - [x] `packages/pages/server/app.ts` (report dependency only)
  - [x] `packages/pages/server/v1/artifacts.ts` (report argument, header names, survey start and stop)
  - [x] `packages/pages/tests/artifacts-host.test.ts` (page survey on real PostgreSQL)
  - [x] `packages/pages/server/v1/page-survey.ts`
  - [x] `packages/pages/server/v1/file-check.ts`
  - [x] `packages/pages/tests/page-survey.test.ts`
  - [x] `packages/pages/tests/file-check.test.ts`
  - [x] `apps/instance/uses/pages.ts`
  - [x] `apps/instance/worker.ts`
  - [x] `apps/instance/relay.ts`
  - [x] `apps/instance/deploy/rollout.mjs`
  - [x] `apps/instance/deploy/render.mjs`
  - [x] `apps/instance/deploy/files.mjs`
  - [x] `apps/instance/products.test.ts`
  - [x] `apps/instance/worker.test.ts`
  - [x] `apps/instance/relay.test.ts`
  - [x] `apps/instance/deploy/render.test.mjs`
  - [x] `packages/artifacts/src/content/handler.ts`
  - [x] `packages/artifacts/tests/content-describe.test.ts`
  - [x] `api/tests/api/mcp-workspaces-list-dispatch.test.ts` (manifest digest only)
  - [x] `packages/pages/server/reader-header-script.ts` (one line for the nginx headers)
  - [x] `packages/pages/server/router.ts` (content route only)
  - [x] `packages/pages/server/v1/reader.ts`
  - [x] `packages/pages/tests/**` (files of C16 to C18b, and their fixture)
  - [x] `packages/pages/Makefile` (`test-pages-nginx` only)
  - [x] `packages/pages/package.json`, `packages/pages/package-lock.json` (pin of artifacts 0.2.38 only)
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `.track/**`
  - [x] `tmp/mesh-levels/**`
  - [x] `tmp/capture/**`
  - [x] `tmp/conductor-perf/**`
  - [x] `packages/pages/server/comments/**`
  - [x] `packages/pages/server/v1/artifact-routes.ts`
  - [x] `.github/workflows/private-files-trial.yml`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `.github/workflows/**`
  - [x] `api/drizzle/*.sql` (max 1 file, not used here)
- [x] **Exception process**:
  - [x] Record reason, impact and rollback in the feedback loop before touching the path.

## Feedback Loop
- [x] `BRPF-EX1`: `.github/workflows/ci.yml`; reason: the `private-files` lane of `artifacts-qualification` must run the bench when artifacts files change; impact: one matrix lane and one gated step, no other job changes; rollback: remove the lane entry and its step.
- [x] `BRPF-EX2`: `packages/artifacts/package.json`; reason: the packed file list must contain the nginx configuration so an installer receives it; impact: `files` entries for the configuration, README, vectors and example installation only (bench excluded), no dependency change; rollback: remove the entries.
- [x] `BRPF-EX3`: `scripts/ci/ci-static.test.mjs`; reason: the static test counts the artifact lanes and must count the new `private-files` lane (six, eleven members with the static tools); impact: expectation only; rollback: restore the five-lane counts with the lane removal.
- [x] `BRPF-EX4`: `packages/artifacts/CHANGELOG.md`, `packages/artifacts/src/mcp-core.ts`, `api/src/services/mcp/cluster-registry.ts`, `api/tests/api/app-mcp-installed.test.ts`, `api/tests/api/app-mcp-registry.test.ts`, `package-lock.json`, `api/package-lock.json`; reason: `enforce-package-bump` requires the 0.2.38 bump with its provider version, digest expectations and lock entries in the part that changes `packages/artifacts/src/**`; impact: version strings and the superseded-digest expectation only, the APP-P1 digest value is regenerated in Lot 10; rollback: revert the bump files together.
- [x] `BRPF-EX5`: `scripts/ci/ci-affected-set-lanes.mjs`, `scripts/ci/ci-affected-set-lanes.test.mjs`; reason: the `private-files` lane must start only when `packages/artifacts/nginx/**` or the contract modules it proves change, plus on global changes; impact: one computed `private_files` output read by the bench step only; rollback: remove the output and the step condition.
- [x] `BRPF-EX6`: `Makefile` (`test-instance` and `test-instance-render` only); reason: C13b `render.mjs` reads `packages/artifacts/nginx/nginx.conf` and `private-files.conf`, which those two targets did not mount; impact: one extra read-only mount `packages/artifacts/nginx:/workspace/packages/artifacts/nginx:ro` in those two targets only, no other target or compose file changes; rollback: remove that mount line (form B rendering then has no generic files in those targets).

## AI Flaky tests
- [x] No model call in this branch.
- [x] Never stretch a wait to make a test pass.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [x] Rationale: one server change on top of the follow branch; the bench files of lot 0 are already green.

## UAT Management (in orchestration context)
- [x] **Mono-branch**: no new screen; the bench and the unit tests are the gates of this part.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Bench files (C1 to C6b)**
  - [x] C1: `nginx.conf`, `private-files.conf`, `installation.example.conf` (T1)
  - [x] C2: `contract-vectors.json`, `README.md` (T6)
  - [x] C3: `bench.mk`, `bench/run.sh`, `bench/installation.conf` (T1, T5)
  - [x] C4a to C4d: `bench/sigv4.mjs`, `certs.mjs`, `lib.mjs`, `logs.test.mjs`, `pages.mjs`, `load.test.mjs`, `app.mjs`, `expect.mjs` (T1, T9)
  - [x] C5: `bench/store.mjs`, `files.test.mjs`, `contract.test.mjs` (T2, T3, T4, T6)
  - [x] C6a, C6b: `store.test.mjs`, `pages.test.mjs`, `browser.test.mjs`, `limits.test.mjs`, `ceilings.test.mjs`, `stop.test.mjs` (T2, T4, T5, T7, T8, T10)
- [x] **Lot 1 — CI lane (C7)**
  - [x] `private-files` lane of `artifacts-qualification`, run by `bench.mk` on the nginx tree, its contract modules, or a global change
  - [x] Packed list contains `nginx/`
  - [x] Weakening corrections: 499 store code asserts no leaked header line; kept public header asserted by value; memory peak above 200 MiB fails the bench
- [x] **Lot 2 — Signed GET (C8)**
  - [x] `signGet`: store host check, key alphabet, signed range, 60 seconds, path and query only
  - [x] Tests: signed output matches the nginx contract pattern, range is signed, wrong host and bad keys refused
- [x] **Lot 3 — Proxy answer (C9)**
  - [x] `proxy-answer`: renames type, cache and disposition to private names, drops length and ranges, CSP as input, refuses the six copied names and any other rule break
  - [x] Tests: every contract vector, cache whitelist, generated weakened forms all refused
- [x] **Lot 4 — Insertion mark (C10)**
  - [x] `insertion-mark`: longest usable text ending at the place, ASCII-only case folding, UTF-8 BOM skipped, UTF-16 refused by its first bytes
  - [x] Tests: corpus places, repeated text, accents, leading space, empty page
- [x] **Lot 5 — Report, survey and file check (C11b, C11c, C11a)**
  - [x] C11b: fixed `report` shapes from Pages to one JSON line on stdout; `log() {}` stays
  - [x] C11b tests: real instance wiring with a stand-in Pages server (`products.test.ts`)
  - [x] C11c survey module: totals, per-page reasons, header names only, one read at a time, stop
  - [x] C11c wiring: starts after the import check in the background, stops with the server, store header names by `deserialize`
  - [x] C11c tests: one page per case, totals, stop, one read at a time, seeded text and values never reported (`page-survey.test.ts`)
  - [x] C11a: full read through `pacedBody` shared by waiting callers, 24 h success, 1 min wrong content, 20 000 files in memory
  - [x] C11a tests (1): 24 h boundary with the mark, one shared read, a sole visitor who leaves
  - [x] C11a tests (2): wrong digest and length kept one minute, storage down not kept, every way out gives its place back, 20 000 files
- [x] **Lot 6 — Doors and relay (C12a, C12b)**
  - [x] C12a: second listener `files.sock` beside `socketPath` only when the service gives `files`; one stop, one close, one drain
  - [x] C12a tests: both sockets mode 0660, probe ordinary at the files door, no socket without `files`, failed second socket stops the start, drain (`worker.test.ts`)
  - [x] C12b: the host relay answers 503 and closes a worker answer carrying `X-Accel-Redirect` or any `X-Object*`
  - [x] C12b tests: every contract name and an `x-object-extra` name (`relay.test.ts`)
- [x] **Lot 7 — Rollout ceiling (C13a)**
  - [x] C13a: `rollout` accepts the nginx part as an argument; a pod above 1000m of CPU limits is refused
  - [x] C13a tests: without the argument the same documents as today in both tiers, 1001m refused, invalid part refused (`render.test.mjs`)
- [x] **Lot 8 — Content handler (C14a, C14b)**
  - [x] C14a: size, range, 416 and headers of compatibility and pinned serving become one plan without I/O; no behaviour change, existing suites unchanged
  - [x] C14b: `describe(request)` with the checks of `handle` gives status, headers, key, size and range, and opens nothing; a ticket is never redeemed
  - [x] C14b tests (1): same headers as `handle` for every type, range, 416 and HEAD, with a read counter at zero (`content-describe.test.ts`)
  - [x] C14b tests (2): missing and anonymous refusals, a ticket is never redeemed, a pinned file is described without opening its stream
- [x] **Lot 8b — Renderer of the third container (C13b)**
  - [x] C13b: `files.mjs` (container, ConfigMap with its computed name, Service, policy); `render.mjs` reads `files/<tier>/installation.conf` and the two generic nginx files; without the tier file the rendered bytes are unchanged; no tier file added
  - [x] C13b tests: every field of STP-APPS.md section 1, computed ConfigMap name, `emerg`, `sndbuf=32k`, no `command` or `args`; form B with an invented tier file, exact form A bytes after its removal
  - [x] `BRPF-EX6`: one read-only `packages/artifacts/nginx` mount for `test-instance` and `test-instance-render` only
- [ ] **Lot 9 — Server 2 review corrections (B1 to B6, other findings)**
  - [x] B1/B2: survey starts on the sweep timer and is retried each minute, bounded prefix read, current release first, deleted pages excluded, unusable entries counted unread
  - [x] B3: file check visitor signals, silence bound, per-variant cache keys, reader places, digest line, insertion mark copy
  - [x] B4/B5/B6: worker test cleanup, describe counter per grounds, local deferred helper (ES2023)
  - [x] C13a/C14: nginx cpu limit compared with its container, HEAD refusals without body, legacy describe test, changelog
  - [x] Real artifacts-host survey test on PostgreSQL with a store double
- [ ] **Lot 10 — Repairs, then the door of nginx (C16 to C18b)**
  - [x] Manifest digest of artifacts 0.2.38, file check tests, scripts of a page on one line, two type errors
  - [x] C16: `address` in `reader.ts` gives a signed address after the right, the file check and the right again; no byte of the file
  - [x] C17a: `router.ts` builds the yes with `proxyAnswerHeaders`; a page without a place for its scripts is refused with 422
  - [x] C17b: `app.ts` gives the signer to `files.sock` alone, unknown site host there, 64 requests at once and 32 for one page
  - [x] C18a, C18b: `test-pages-nginx` with Pages, relay, nginx, MinIO and PostgreSQL
  - [ ] `test-pages-nginx` green on the packed artifacts 0.2.38, before its publication
  - [ ] Artifacts 0.2.38 published, then the pin of Pages and its lock
- [ ] **Lot N — Final validation**
  - [ ] `make scope-check` green for this branch file
  - [ ] Typecheck and lint of artifacts and pages in CI
  - [ ] Bench lane green in CI (`test-private-files`), artifacts and pages suites green
