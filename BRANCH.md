# Feature: Two openings of one private page from one browser

## Objective
- [x] Each page opening receives its own nonce cookie, so a second opening in the same browser does not refresh the first opening's nonce.
- [x] Both openings redeem their ticket and read the page, in the pages raw host and in the artifact content host.
- [x] A successful artifact-host activation clears exactly the nonce cookie that matched, so openings do not accumulate in the browser jar.

## Scope / Guardrails
- [x] Work only in `tmp/docs-architecture` on branch `fix/pages-two-tabs`.
- [x] Scope limited to the nonce cookie naming and clearing in the two content hosts, their activation checks, and the tests and words that describe them.
- [x] No container and no package installation in this environment; tests run one file at a time with the pinned Node binary.
- [x] All new text in English.
- [x] Code and test words say what the code does.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `package-lock.json`
  - [x] `api/src/services/artifacts/reader-activation.ts`
  - [x] `api/tests/api/artifacts-reader-activation.test.ts`
  - [x] `apps/artifact-content/README.md`
  - [x] `apps/artifact-content/src/host.ts`
  - [x] `apps/artifact-content/tests/application-mode.test.ts`
  - [x] `apps/artifact-content/tests/concurrent-tabs-activation.test.ts`
  - [x] `apps/artifact-content/tests/host.test.ts`
  - [x] `packages/pages/package.json`
  - [x] `packages/pages/package-lock.json`
  - [x] `packages/pages/server/router.ts`
  - [x] `packages/pages/tests/artifacts-host.test.ts`
  - [x] `packages/pages/tests/fixtures/static-page/hosts.ts`
  - [x] `packages/pages/tests/fixtures/v0/server-http.ts`
  - [x] `packages/pages/tests/pages-service.test.ts`
  - [x] `packages/pages/tests/reader-two-tabs.test.ts`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `plan/NN-BRANCH_*.md` (except this branch file)
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [ ] `api/drizzle/*.sql` (none changed)
  - [ ] `.github/workflows/**` (none changed)
- [x] **Exception process**:
  - [x] Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.

## Feedback Loop
- [x] No `BRxx-EXn` exception declared; no conditional or forbidden path changed.

## AI Flaky tests
- [x] No AI test touched.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- [x] Rationale: one correction with its tests in a single branch.

## UAT Management (in orchestration context)
- [ ] Mono-branch UAT on the integrated branch only after each lot, when UI changes exist (no UI change in this branch).

## Plan / Todo (lot-based)
- [x] **Lot 1 — Per-nonce cookie in the production hosts**
  - [x] `packages/pages/server/router.ts`: nonce cookie named from the nonce digest; redemption clears that one cookie.
  - [x] `apps/artifact-content/src/host.ts`: nonce cookie named from the nonce digest; activation accepts the presented nonce whose digest matches the flow.
  - [x] `api/src/services/artifacts/reader-activation.ts`: a presented nonce candidate is used only when its digest matches the flow.
  - [x] `packages/pages/tests/fixtures/v0/server-http.ts` and `packages/pages/tests/pages-service.test.ts`: read the per-nonce cookie name.
  - [x] `apps/artifact-content/tests/host.test.ts`: expect the per-nonce cookie name.
- [x] **Lot 2 — Tests for two openings from one browser**
  - [x] `packages/pages/tests/reader-two-tabs.test.ts`: nonce of the first opening, nonce of the second, redemption of the first, redemption of the second, both read the page; then the first nonce presented with the second ticket is refused and a redeemed ticket is refused.
  - [x] `apps/artifact-content/tests/concurrent-tabs-activation.test.ts`: same assertions in the app vitest suite (155 lines after the Lot 4 review fixes).
  - [x] `packages/pages/tests/fixtures/static-page/hosts.ts`: the static-page fixture names its nonce cookie the same way, so the fixture serves the same cookie behaviour as the production raw host.
- [x] **Lot 3 — Words**
  - [x] `apps/artifact-content/README.md`: the nonce cookie sentence names the digest-derived suffix.
  - [x] `BRANCH.md`: this plan.
- [x] **Lot 4 — Review fixes (I1 matched-cookie clearing, M1 real duplicate, M2 reverse order and jar reads)**
  - [x] `api/src/services/artifacts/reader-activation.ts`: `consumeForContentOrigin` returns the consumed ticket beside the nonce candidate that matched the flow; the signed grant is unchanged.
  - [x] `apps/artifact-content/src/host.ts`: a successful activation answers with the grant cookie and a `Max-Age=0` clearing of exactly the matched nonce cookie; the other opening keeps its cookie; a failed activation clears nothing.
  - [x] `apps/artifact-content/src/runtime.ts`: no change needed — the wiring types already match the new result shape exactly.
  - [x] `apps/artifact-content/tests/host.test.ts`: the activation mock returns the new result shape; the duplicate case presents a real duplicated per-nonce cookie with a valid value; the success case asserts the matched cookie is the only nonce cookie cleared.
  - [x] `apps/artifact-content/tests/application-mode.test.ts`: the activation mock returns the new result shape (port type consequence, no behaviour change).
  - [x] `apps/artifact-content/tests/concurrent-tabs-activation.test.ts`: after the first activation the first cookie is gone from the jar and the second opening still succeeds; sixty openings one after another in the same jar all succeed.
  - [x] `api/tests/api/artifacts-reader-activation.test.ts`: several candidates — the matching one is chosen and returned beside the ticket, none matching is refused and the ticket stays usable.
  - [x] `packages/pages/tests/reader-two-tabs.test.ts`: the other redemption order (second opening redeemed first) and page reads with the cookies of the jar (145 lines).
- [ ] **Lot 5 — Final validation**
  - [x] Pin `@sentropic/artifacts` 0.2.41 for Pages and align the lockfiles and host test.
  - [x] `apps/artifact-content/tests/host.test.ts` run alone with the app vitest config: 28 tests passed.
  - [x] `apps/artifact-content/tests/concurrent-tabs-activation.test.ts` run alone with the app vitest config: 3 tests passed.
  - [x] `apps/artifact-content/tests/application-mode.test.ts` and `apps/artifact-content/tests/live-assertion.test.ts` run alone with the app vitest config: 4 and 65 tests passed.
  - [x] `tsc --project apps/artifact-content/tsconfig.json` with the temporary link and build in place: error set identical to the pre-change baseline (only pre-existing `pg`/`@aws-sdk` resolution errors in this environment); the link and the build were removed afterwards.
  - [ ] `apps/artifact-content/tests/runtime.test.ts` run alone (could not run here: `pg` is not installed; traced: it extracts the grant with `headers.get('set-cookie')`, which still reads the grant because the grant cookie is appended first).
  - [ ] `api/tests/api/artifacts-reader-activation.test.ts` run alone (could not run here: `pg` is not installed and no PostgreSQL is reachable; containers are forbidden).
  - [ ] `packages/pages/tests/reader-two-tabs.test.ts` run alone with the pinned Node binary in an environment with the pages dependencies installed (could not run here: `pg` is not installed).
  - [ ] `packages/pages/tests/reader-two-tabs.test.ts` against `packages/pages/server/router.ts` at `HEAD`, then the correction restored with an identical `git diff` (could not run here for the same reason).
  - [ ] `packages/pages/tests/static-page.test.ts` run with a browser in an environment with its dependencies installed (could not run here: `playwright-core` is not installed).
  - [ ] Typecheck and lint for the changed packages in CI (the local app typecheck matches the baseline; the pages and api typechecks need their dependencies).
  - [ ] Commit, push and merge in a later step (not part of this working-tree change).
