# Fix: publish fields for any MCP client

## Objective
- [ ] `artifacts_publish`, `artifacts_publish_bundle` and `artifacts_publish_bundle_v2` stay readable by Codex and Vibe: no top-level `oneOf`/`anyOf`, fields visible, combination rule in the field descriptions.
- [ ] Every input refusal names the field and the rule, without echoing a value, in the HTTP and MCP answers.
- [ ] `@sentropic/artifacts` moves to 0.2.38.

## Branch Scope Boundaries (MANDATORY)
- [ ] **Allowed Paths (implementation scope)**:
  - [ ] `packages/artifacts/src/mcp-core.ts`
  - [ ] `packages/artifacts/src/profile/schemas.ts`
  - [ ] `packages/artifacts/src/profile/validation.ts`
  - [ ] `packages/artifacts/src/server/failures.ts`
  - [ ] `packages/artifacts/src/server/outcome-projection.ts`
  - [ ] `packages/artifacts/src/http.ts`
  - [ ] `packages/artifacts/package.json`
  - [ ] `packages/artifacts/CHANGELOG.md`
  - [ ] `packages/artifacts/tests/publish-fields-cli.test.ts`
  - [ ] `packages/artifacts/tests/snapshots/tools-list-catalogue.json` (regenerated, see Lot 3)
  - [ ] `packages/pages/server/v1/comments-tool.ts`
  - [ ] `packages/pages/tests/artifact-comments-list.test.ts`
  - [ ] `packages/pages/docs/mcp.md`
  - [ ] `BRANCH.md`
- [ ] **Forbidden Paths (must not change in this branch)**:
  - [ ] `Makefile`
  - [ ] `docker-compose*.yml`
  - [ ] `.cursor/rules/**`
  - [ ] `plan/NN-BRANCH_*.md` (except this branch file)
  - [ ] Every other tool definition (Claude hosts re-ask for "always allow" when a definition changes)
  - [ ] Lock files (listed in REPORT.md with their Make recipe instead)
- [ ] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [ ] `api/src/services/mcp/cluster-registry.ts` (APP-P1 digest refresh at adoption, see Lot 3)

## Plan / Todo (lot-based)
- [ ] **Lot 0 — Baseline and constraints**
  - [ ] Branch `fix/artifacts-publish-fields` in `tmp/phone-questions`, clean at `origin/main` `f3ae04db82`.
  - [ ] Read proof: `validation.ts` refuses neither/both/neither-assets; both entry points validate before dispatch.
- [ ] **Lot 1 — Definitions and version**
  - [ ] Remove the top-level `oneOf`/`anyOf` from the three publish definitions and profile schemas; state the rule on `files`, `edits` and `assets`.
  - [ ] Bump `@sentropic/artifacts` to 0.2.38 in `package.json` and `ARTIFACTS_PROVIDER_VERSION`, with the changelog.
- [ ] **Lot 2 — Named input refusals**
  - [ ] `profile.validate` names the field and the rule for every tool; no value is echoed.
  - [ ] The failure projection keeps only `details.field` and `details.reason`; the MCP message names both.
  - [ ] Pages comment tools name the field; `comments_unavailable` says it can be retried (the code knows no fixed delay).
- [ ] **Lot 3 — Tests, docs and final validation**
  - [ ] `make test-artifacts SCOPE=tests/publish-fields-cli.test.ts ENV=test-publish-fields`
  - [ ] Regenerate `tests/snapshots/tools-list-catalogue.json` (delete it, run the snapshot test twice, same commit).
  - [ ] `make test-artifacts SCOPE=tests/tools-list-snapshot.test.ts ENV=test-publish-fields`
  - [ ] `make test-artifacts SCOPE=tests/mcp-core-version.test.ts ENV=test-publish-fields`
  - [ ] `make lint-artifacts ENV=test-publish-fields`
  - [ ] `make test-pages SCOPE=tests/artifact-comments-list.test.ts ENV=test-publish-fields`
  - [ ] `make lock-root ENV=test-publish-fields` and `make lock-api ENV=test-publish-fields` (lock files themselves stay out of the patches).
  - [ ] Refresh the APP-P1 manifest digest in `api/src/services/mcp/cluster-registry.ts` and its tests at adoption (digest = `computeManifestDigest` over the manifest, which includes the provider version and the tool definitions).
  - [ ] Pages pin `@sentropic/artifacts` 0.2.34 and Instance: no pin to change in this branch (adoption after publish, as for 0.2.35-0.2.37).
