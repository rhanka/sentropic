# Feature: Keep file content as bytes in `@sentropic/artifacts`

## Objective
Keep the content of a published file as bytes from the validation to the storage, with the same command hash and the same refusals, so that one publication no longer blocks the event loop for seconds nor adds about 100 bytes of heap per byte of content (Track `01MADZNGCGTXX2EHCMCHW9EJB7`, `01MAE4MX9QQVGQF8A5MGWFHNPA`, `01MAE5QCQR2XT65ADAHJSS65A5`).

## Scope / Guardrails
- Scope limited to the content path of `packages/artifacts` and its release entries.
- No migration.
- Make-only workflow, no direct Docker commands.
- Root workspace `~/src/sentropic` is reserved for user dev/UAT (`ENV=dev`) and must remain stable.
- Branch development happens in the isolated clone `tmp/clones/artifacts-bytes`.
- Automated test campaigns run on `ENV=test-artifacts-bytes`, never on `ENV=dev`.
- In every `make` command, `ENV=<env>` is the last argument.
- All new text in English.
- One heavy run at a time on the workstation, behind the shared lock.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/artifacts/**`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `.github/**`
  - `packages/pages/**`, `packages/remote/**`, `packages/cluster-mesh/src/**`
  - `apps/**`
  - `api/**` (except AB-EX1 and AB-EX2)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `package-lock.json`, `api/package-lock.json` (AB-EX1)
  - `packages/cluster-mesh/tests/packaging/fixtures/selected/**` (AB-EX1)
  - `api/src/services/mcp/cluster-registry.ts`, `api/tests/api/{app-mcp-installed,app-mcp-registry,mcp-workspaces-list-dispatch}.test.ts`, `packages/cluster-mesh/tests/packaging/artifacts-tuple.spec.ts` (AB-EX2)
- **Exception process**:
  - Declare exception ID `AB-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
- [x] AB-EX1 `acknowledge`: version of `@sentropic/artifacts` in both locks and in the selected packaging fixture. Reason: release train. Impact: version, URL and integrity only. Rollback: revert the release commit.
- [x] AB-EX2 `acknowledge`: five pins outside the package, allowed by the conductor on 22 December for version, digest and integrity values only. Reason: the version enters the provider manifest digest that the API pins, and the archive integrity is asserted by the packaging suite (as in `adb23127c`, `c7e8fd239`). Impact: constants only; the digest with the version string 0.2.35 must equal the pinned one. Rollback: revert the release commit.
- [x] AB-EX3 `acknowledge`: the commit that replaces the previous `BRANCH.md` exceeds 150 lines, because it removes the plan of a merged branch.
- [x] AB-FB1 `closed`: `main` fb6b4016f is merged here, with PR #1320 (cluster-mesh 0.47.0) and PR #1321 (Pages upload limits).
- [x] AB-FB2 `clarification`: on this workstation AppArmor refuses the signal that ends a vitest worker (`kill EACCES`). The whole unit suite then stops after 111 of 119 files, none red. CI proves it.

## AI Flaky tests
- Not applicable: no AI test in this branch.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: one package, one pull request; the `edits` fix is its own commit and can be released alone.

## UAT Management (in orchestration context)
- No UAT here: the only change of interface is the message and the retry of the upload page, covered by unit tests. Pages measures its limits again after it takes the released version.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Read the rules and the note, check its claims in the code.
  - [x] Define the environment: `ENV=test-artifacts-bytes`, `API_PORT=8846 UI_PORT=5246 MAILDEV_UI_PORT=1146`.
  - [x] Pin fixed command hashes on the unchanged code: `tests/command-hash-fixed.test.ts` (new).
  - [x] Measure the unchanged code: 3, 8, 16 MB of text, 2 and 8 MB of inline bytes, `edits` on a release of 16 MB.
- [x] **Lot 1 — `edits` limits without lists**
  - [x] `src/http.ts`: check counts, paths and types with the schema, sizes from the bytes.
  - [x] `tests/edits-release-limits.test.ts` (new): refusal codes on file count, file size and total size; no list of the release.
  - [x] `src/http.ts`: on a pointer conflict, read only the edited files, within `sourceTotalBytesMax` of `artifacts_get_source`; above it the conflict has no `currentSource`, because the published result schema has no form for an omitted file.
  - [x] `tests/edits-conflict-source.test.ts` (new): a heavy current release, the total limit and one byte above it.
- [x] **Lot 2 — Bytes from validation to storage**
  - [x] `src/profile/json.ts`: package-owned bytes at `files[].bytes`, hash fed in pieces, freeze without typed arrays.
  - [x] `src/profile/{validation,validators}.ts`, `src/server/command-identity.ts`, `src/http.ts`, `src/mcp-core.ts`: use them, reuse the validated value.
  - [x] `tests/content-bytes.test.ts` (new): refusals, ownership, mutation, memory per byte of content.
  - [x] `tests/{command-identity,capability-profile,parameters}.test.ts` (updated): the normalized content is a `Uint8Array`.
  - [x] Lot gate: `make typecheck-artifacts lint-artifacts test-artifacts ENV=test-artifacts-bytes`
- [x] **Lot 3 — Release entries**
  - [x] `package.json`, `CHANGELOG.md`, `ARTIFACTS_PROVIDER_VERSION`, locks, selected fixture, the five pins of AB-EX2.
- [x] **Lot 4 — Corrections of the review and of CI**
  - [x] `src/profile/json.ts`: a digest accepts the bytes of the package at any depth, so `tests/publication-authorization.integration.test.ts` passes unchanged; a list longer than 64 MiB is refused before it is packed.
  - [x] `src/server/command-identity.ts`: a wrong key derivation is reported before the arguments, as before.
  - [x] `tests/command-hash-forms-fixed.test.ts` (new): number forms, digest computed again, lone surrogates; green on the code of `9849ebcb4` first.
  - [x] `src/server/upload-page.ts`: up to 12 retries on 503 `upload_busy`, a new path only on `path_already_staged`, true reason for the other failures; `tests/upload-page-busy.test.ts` (new).
  - [x] `src/http.ts`, `src/server/{uploads,failures}.ts`: `artifacts_commit_upload` names a path that is already staged; `tests/upload-path-staged.test.ts` (new), `tests/postgres-uploads.integration.test.ts` (updated).
  - [x] `CHANGELOG.md`, `README.md`, guide: conflict without source, one process for commands.
- [ ] **Lot N — Final validation**
  - [x] Measure again with the same script.
  - [x] Final gate step 1: create the draft pull request.
  - [ ] Final gate step 2: verify branch CI, one cause for each red job.
  - [ ] Final gate step 3: once CI is `OK`, commit removal of `BRANCH.md`, push, and merge (conductor).
