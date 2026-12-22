# Feature: Remote empty page tells the truth

## Objective
When no workstation is connected, the Remote page shows the commands of PATH §2.3 that really connect one, built from the site's non-secret configuration values.

## Scope / Guardrails
- Scope limited to the Remote empty page and the authenticated site-connection values it consumes.
- Make-only workflow, no direct Docker/npm/Python commands.
- Branch work happens in this clone only (`feat/remote-empty-page`, baseline `fb7e72744`).
- Automated tests run on `ENV=test-remote-empty-page` (last argument), never on `dev`.
- Heavy make targets run one at a time under the prescribed `flock`.
- All new text in English; user-facing copy kept equal in meaning in French and English.
- No preprod value hard-coded in source; no secret and no owner id exposed to the page.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/remote/src/**`
  - `packages/remote/tests/**` except `packages/remote/tests/interop-gate/**` and `packages/remote/tests/browser-gate/**`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.github/**`
  - `packages/cluster-mesh/**`
  - `packages/auth-hono/**`
  - `packages/remote/deploy/**`
  - `packages/remote/tests/interop-gate/**`
  - `packages/remote/tests/browser-gate/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `packages/remote/package.json` (version bump only, see `BR01-EX1`)
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- `BR01-EX1` / `attention`: reason — `rules/workflow.md` Package Publication requires a `packages/remote/package.json` version bump for any `src/**` change (CI `enforce-package-bump`); impact — one-line patch bump `0.1.0` to `0.1.1`; rollback — revert the bump commit, publication gate then blocks merge until re-applied.
- `BR01-F1` / `acknowledge`: the enrolment command endpoint needs the client profile, which preprod does not have (PATH §2.5); the site-connection values come from the existing server configuration instead (`endpoint`, `meshId`, `tenantId`, `enrolmentRef`).

## AI Flaky tests
- Acceptance rule: only non-systematic provider/network/model nondeterminism may be accepted as flaky, with command, failing file and signature recorded here plus explicit user sign-off.
- No AI flaky suite is in scope for this branch.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: one lot (PATH lot D) on its own branch; the interop-gate lane works in another clone and stays untouched.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- **Multi-branch**: no UAT on sub-branches; UAT happens only after integration on the main branch.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify branch `feat/remote-empty-page` at baseline `fb7e72744` (`origin/main`), clean tree.
  - [x] Read `rules/MASTER.md`, `rules/workflow.md`, `rules/subagents.md`, `rules/testing.md`, `plan/BRANCH_TEMPLATE.md`.
  - [x] Read PATH §2.3, §4 gap 9, §6 lot D (read-only file outside this clone).
  - [x] Trace `setCommand`/`update` callers and the sources of endpoint, mesh id, tenant id, enrolment reference.

- [ ] **Lot 1 — Red tests for the truthful empty page**
  - [ ] Update `packages/remote/tests/live-shell-ui.test.ts`: no-workstation state shows the §2.3 commands in English and French, copied exactly.
  - [ ] Update `packages/remote/tests/live-shell-ui.test.ts`: connected workstation with no session shows only the share command.
  - [ ] Add unit tests: shell quoting escapes a quote breakout, refuses control characters, names each missing value.
  - [ ] Add `packages/remote/tests/site-connection.test.ts` for the typed server values (no secret, no owner id).
  - [ ] Run the scoped tests and record the red evidence.

- [ ] **Lot 2 — Server: typed non-secret site-connection values**
  - [ ] Expose the enrolment reference from the existing enrollment store configuration.
  - [ ] Serve `{ endpoint, meshId, tenantId, enrolmentRef }` on the authenticated site-connection endpoint, without requiring the client profile.
  - [ ] Bump `packages/remote/package.json` patch version (`BR01-EX1`).

- [ ] **Lot 3 — UI: empty page builds the real commands**
  - [ ] `packages/remote/src/ui/catalogue/empty.ts`: build the §2.3 commands from the site values with safe shell quoting; name missing values and show no broken command.
  - [ ] `packages/remote/src/ui/catalogue/index.ts` and `packages/remote/src/ui/shell/app.ts`: pass the typed values through.
  - [ ] Keep the copy button, its failure message and the existing design-system classes.

- [ ] **Lot 4 — Final validation**
  - [ ] `make -f packages/remote/Makefile test-remote ENV=test-remote-empty-page`
  - [ ] Typecheck and lint for the remote package through the same Makefile.
  - [ ] Record exact make results and unverified items here.
  - [ ] Push `feat/remote-empty-page` and open ONE draft pull request (never merge, never force-push).
