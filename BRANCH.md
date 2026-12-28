# Feature: Enroll and call Claude directly in llm-mesh

## Objective
- [ ] Enroll a personal Claude account with browser consent and call Anthropic Messages directly through the SDK and CLI probe.

## Scope / Guardrails
- [x] Require explicit Claude Console workspace billing. Keep sign-in and renewal in the official ant CLI. Use the encrypted keyring for owner binding. No client impersonation, credential extraction, automatic retry, paid API fallback or shared seats.
- [x] BR-77 slot 0, `tmp/mesh-levels`, `feat/llm-mesh-claude-direct`. Use Make with API 9385, UI 5585, Maildev UI 1485 and `ENV=test-llm-mesh-claude-direct` last. Reserve `ENV=e2e-llm-mesh-claude-direct` for E2E. Keep dev untouched.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `BRANCH.md`
  - [x] `packages/llm-mesh/**`
  - [x] `spec/SPEC_EVOL_LLM_MESH_CLAUDE_SEAT.md`
  - [x] `package-lock.json`
  - [x] `api/package-lock.json`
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
- [x] BR77-Q1 (conductor, 2026-12-28). Use documented Claude Console browser login and direct Messages, with explicit workspace billing consent. Keep Claude.ai subscription credentials isolated. See [Anthropic CLI scripting](https://platform.claude.com/docs/en/cli-sdks-libraries/cli/scripting).
- [x] BR77-Q2 (conductor, 2026-12-28). Publish on the compatible 0.38.x line required by llm-gateway, cluster-mesh and the release invariants. Latest 0.38.21 verified through Make.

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
  - [x] Delegate browser login and renewable credential custody to ant with bounded execution and private output.
  - [x] Bind the selected workspace and owner to an isolated profile with encrypted persistence.
  - [x] Expose library enrollment and the CLI with a redacted receipt.
  - [x] Cover enrollment and refusals in `tests/node/enroll-cli-claude-code.test.ts`. Retain `tests/enrollment/claude-code.test.ts` and `tests/service/local-account-transport-service-claude.test.ts`.
- [x] **Lot 2 — Direct SDK**
  - [x] Project canonical Messages requests, tools, prior results and reasoning controls.
  - [x] Validate Claude Console access before each direct Messages API request.
  - [x] Validate assistant messages, tool calls, stop reasons and token counts.
  - [x] Decode bounded Messages SSE frames, cancel readers and reject incomplete turns.
  - [x] Support generation and streaming, cancellation and safe errors without an inference subprocess.
  - [x] Cover `tests/transport/claude-direct-runtime-client.test.ts` including cancellation, malformed streams and refusals. Rerun `tests/transport/claude-code-runtime-client.test.ts` with the final suite.
- [x] **Lot 3 — Probe**
  - [x] Acquire only the selected owner, workspace and account. Emit a minimal receipt with no response text.
  - [x] Exercise enrollment, restart, list, probe, refresh and wrong owner/provider in `tests/node/enroll-cli-claude-code.test.ts`.
- [ ] **Lot 4 — UAT on pushed revision**
  - [ ] Approve a dedicated authorized account in the browser. Verify that list reports its public id only and that the keyring is encrypted.
  - [ ] Probe that id and issue one streamed SDK request. Verify usage or a sanitized refusal, and no API fallback.
  - [ ] Check wrong owner, revoked access and cancellation. Confirm Muse, Cloud Code and Vibe regression tests.
- [ ] **Lot 5 — Documentation and publication**
  - [ ] Update the README, Claude seat spec and package release notes, bump the package and refresh locks via Make.
- [ ] **Lot 6 — Final validation**
  - [ ] Run `make typecheck-llm-mesh lint-llm-mesh build-llm-mesh test-llm-mesh`. Include `tests/node/mesh-release-invariants.test.ts` and existing account and transport suites.
  - [ ] Check scope, clean test resources and verify no running branch services.
  - [ ] Conductor creates the PR, monitors CI and removes BRANCH.md after UAT and CI pass.
