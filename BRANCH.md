# Feature: Enroll and call Claude and Mistral Vibe directly with llm-mesh

## Objective
- [x] Use llm-mesh alone for browser enrollment, encrypted account selection and direct HTTP calls to Anthropic Messages and Mistral Chat Completions. Share the Node SDK and optional probe across providers. No provider CLI is required.
- [ ] Confirm provider entitlements with live grants. Claude requires a dedicated OAuth application authorized for renewable inference.

## Scope / Guardrails
- [x] Use the existing owner-bound authorization, encrypted keyring, acquisition and refresh. No client impersonation, credential extraction, automatic retry, paid API fallback or shared seats.
- [x] BR-77 slot 0, `tmp/mesh-levels`, `feat/llm-mesh-claude-direct`. Use Make with API 9385, UI 5585, Maildev UI 1485 and `ENV=test-llm-mesh-claude-direct` last. Reserve `ENV=e2e-llm-mesh-claude-direct` for E2E. Keep dev untouched.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/llm-mesh/**`
  - [x] `spec/SPEC_EVOL_LLM_MESH_CLAUDE_SEAT.md`
  - [x] `package-lock.json`
  - [x] `api/package-lock.json`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
  - [x] `packages/cluster-mesh/tests/fixtures/train.ts`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
  - [x] `.github/workflows/**`
- [x] **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - [x] `Makefile`
- [x] **Exception process**:
  - [x] Obtain approval and record reason, impact and rollback under BR77-EXn before touching conditional paths.

## Feedback Loop
- [x] No dedicated provider grant supplied. Use a real temporary encrypted keyring and fake provider responses for automated qualification.
- [x] BR77-Q1 (owner, 2026-12-28). Use llm-mesh alone for browser PKCE, token renewal and Messages. Require an authorized application client ID and user:inference. No external binary at any stage.
- [x] BR77-Q2 (conductor, 2026-12-28). Publish on the compatible 0.38.x line required by llm-gateway, cluster-mesh and the release invariants. Latest 0.38.21 verified through Make.
- [x] BR77-Q3 (owner, 2026-12-28). Extend the SDK and optional mesh probe to Mistral Vibe using its browser PKCE provider and direct runtime. Keep the historical Claude Code bridge separate.
- [x] BR77-Q4 (implementation, 2026-12-28). The default local Docker runner denied process termination with `kill EACCES`. Both full suites passed using the existing CI container init process. No test filters, timeout increases or CI changes.
- [x] BR77-EX1 (conductor approved, 2026-12-28). CI job 161788739945 rejected the selected consumer's frozen 0.38.21 pin against the 0.38.22 sibling. Update only that fixture's exact manifest and lock entry. Runtime dependencies and integrity checks stay unchanged. Revert both pins with a rollback to 0.38.21. Verify the sibling SHA-512 and run `test-lazy-package` with the same-commit receipts.
- [x] BR77-EX2 (conductor approved, 2026-12-28). CI job 161799159864 failed `tests/integrations/llm-surface.spec.ts:81` because the loader reported 0.38.22 against the independent 0.38.21 fixture. Align only `TRAIN_LLM_MESH_VERSION`. Preserve historical fixtures, version ranges and runtime behavior. Restore 0.38.21 on rollback. Verify with `make test-cluster-mesh SCOPE=tests/integrations/llm-surface.spec.ts`.

## AI Flaky tests
- [x] No flaky allowance. Never increase timeouts.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick**. One SDK and CLI change. No dependency on historical PLAN.md branches.

## UAT Management (in orchestration context)
- [x] Qualify the same pushed revision. No changes to application API, browser, Chrome or VS Code.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline**
  - [x] Read rules, README, TODO, PLAN, enrollment and egress specs. Verify branch, isolated ports and registry versions via harness and Make.
  - [x] Check Muse, Cloud Code and Vibe. Vibe uses Mistral enrollment and direct MistralRuntimeClient.
- [x] **Lot 1 — Enrollment**
  - [x] Remove subprocess sign-in and storage in provider profiles. Derive a fail-closed inference profile from an authorized public OAuth client ID.
  - [x] Keep one encrypted mesh keyring for Claude and Vibe and reuse their enrollment providers.
  - [x] Bind owner and authorized application to PKCE with a bounded masked return, encrypted persistence and redacted receipt.
  - [x] Cover `tests/node/enroll-cli-claude-code.test.ts` and retain the provider and service regression tests.
- [x] **Lot 2 — Direct SDK**
  - [x] Project canonical Messages requests, tools, prior results and reasoning controls.
  - [x] Validate the direct application profile, approved scope and expiry before each direct Messages API request.
  - [x] Validate assistant messages, tool calls, stop reasons and token counts.
  - [x] Decode bounded Messages SSE frames, cancel readers and reject incomplete turns.
  - [x] Support generation and streaming, cancellation and safe errors without an inference subprocess.
  - [x] Cover `tests/transport/claude-direct-runtime-client.test.ts` including cancellation, malformed streams and refusals. Rerun `tests/transport/claude-code-runtime-client.test.ts` with the final suite.
- [x] **Lot 3 — Probe**
  - [x] Acquire only the selected owner, provider and account. Bind the same grant profile on refresh and release every reservation.
  - [x] Share the enrollment, owner-filtered list and minimal probe receipt between the two transports.
  - [x] Exercise enrollment, restart, list, probe, refresh and wrong owner/provider in `tests/node/enroll-cli-claude-code.test.ts`.
  - [x] Exercise Vibe browser login, encrypted restart and HTTP in `tests/node/enroll-cli-mistral-vibe.test.ts`.
- [ ] **Lot 4 — Live UAT on pushed revision**
  - [ ] Verify Vibe browser login and direct HTTP after restart with a dedicated grant.
  - [ ] Approve a dedicated authorized account in the browser. Verify that list reports its public id only and that the keyring is encrypted.
  - [ ] Probe that id and issue one streamed SDK request. Verify usage or a sanitized refusal, and no API fallback.
  - [ ] Check wrong owner, revoked access and cancellation.
- [x] **Lot 5 — Documentation and publication**
  - [x] Bump the package to 0.38.22 with release notes and refresh the two workspace locks via Make.
  - [x] Update the README and Claude seat spec.
  - [x] Keep `tests/decision-public-surface.test.ts` pinned to the new exact package version.
- [ ] **Lot 6 — Automated validation and release**
  - [x] Pass `make typecheck-llm-mesh lint-llm-mesh build-llm-mesh check-llm-model-equivalences`.
  - [x] Pass `make cluster-mesh-workspace CM_ACTION=mesh-check CI_PACKAGE_CANDIDATES=` with the CI runner on code revision `1caac62b84` (2,297 tests in 141 files).
  - [x] Pass `make test-llm-mesh 'ARTIFACTS_RUN=$(CM_RUN)'` (2,297 tests in 141 files), including release invariants, account enrollment and transport coverage for Claude, Vibe, Muse and Cloud Code.
  - [x] Check scope, clean test resources and verify no running branch services.
  - [x] Open draft PR #1402.
  - [x] Match the selected consumer fixture to the llm-mesh 0.38.22 archive verified against CI (BR77-EX1).
  - [x] Verify CI lazy on `83bcae5872` and align the independent typed loader fixture to 0.38.22 (BR77-EX2).
  - [ ] Conductor monitors CI and removes BRANCH.md after UAT and CI pass.
