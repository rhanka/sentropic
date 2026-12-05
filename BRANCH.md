# Memory Row 20 — 6A-S1b mandate trust root and verifier

## Objective

- [ ] Deliver plan10 row 20 (`6A-S1b`, `S6A:748`, delta `S6A-c`): the `H2AMandateTrustRootPort` and the fail-closed verifier of the signed `H2AEnvelope<H2AMandate>` in `@sentropic/cluster-mesh` (structure and JCS digest, issuer role matrix, Ed25519 signatures for the `instance` and `quorum` authorities, key revocation, header vs `_meta` carrier equality), plus the shared golden vector **V-mandate** consumed byte for byte by h2a row 41.

## Scope / Guardrails

- [x] Build in `tmp/mem-row20` on `feat/memory-6a-s1b-mandate-verifier`, from `origin/main` `6dcd3d9515` (row 19b merged, cluster-mesh `0.28.4`).
- [x] Follow plan10 row 20 (graphify `origin/main:plan/10-BRANCH_MEMORY_SESSION_JOURNAL.md`), `S6A` §2.3 Layer 2 and lot `6A-S1b`. Verification sets `V-S`, `V-S-CM`, `V-S-PACK`.
- [x] Vector rule: V-mandate is one fixture file, generated in this repository with `node:crypto` Ed25519 over RFC 8785 + NFC bytes from documented test seeds; its SHA-256 is pinned in the spec; it never changes in place.
- [x] Make-only, `ENV=test-mem-row20` last, ports `API_PORT=9081 UI_PORT=5281 MAILDEV_UI_PORT=1181`; no Python; no publication; commits at 150 lines or below.
- [x] Out of scope: rows 21+ (caller binding checks 5-7 of `S6A` §2.3, the `/memory` wiring, the durable Postgres trust root), all h2a-side work.

## Branch Scope Boundaries (MANDATORY)

- [x] **Allowed Paths (implementation scope)**
  - [x] `packages/cluster-mesh/src/runtime/h2a-mandate-verifier.ts` (new)
  - [x] `packages/cluster-mesh/src/nhi.ts`
  - [x] `packages/cluster-mesh/src/integrations/llm-mesh/decision.ts` (listed by the plan; see Feedback Loop, expected untouched)
  - [x] `packages/cluster-mesh/tests/runtime/h2a-mandate-verifier.spec.ts` (new)
  - [x] `packages/cluster-mesh/tests/fixtures/h2a-mandate.vector.json` (new, V-mandate)
  - [x] `packages/cluster-mesh/package.json`
  - [x] `package-lock.json`
  - [x] `BRANCH.md`
  - [x] **Version-rule companions (BR20-EX1)**
  - [x] `packages/cluster-mesh/CHANGELOG.md`
  - [x] `api/package-lock.json`
  - [x] `ui/package-lock.json`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package.json`
  - [x] `packages/cluster-mesh/tests/packaging/fixtures/selected/package-lock.json`
- [x] **Forbidden Paths (must not change in this branch)**
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md`
- [x] **Conditional Paths (allowed only with explicit exception)**
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
  - None expected this row.
- [x] **Exception process**: declared in `## Feedback Loop` before touching any conditional/forbidden path.

## Feedback Loop

- [x] BR20-EX1 — Version rule (`0.28.4` → `0.28.5`): the row changes `packages/cluster-mesh/src/**`, so the hosted version check requires a bump. The launch packet allows `packages/cluster-mesh/**` and `BRANCH.md`; the plan's common files add `package-lock.json`; the API/UI locks and the selected packaging fixture carry the same version bytes (pattern of rows 19 and 19b). Impact: version bytes only. Rollback: revert the version commit.
- [ ] `attention` — RED 2 (`fast-llm and extraction calls route through llm-mesh only`) has no call site at this head; it is delivered as a GUARD with a discriminating mutation. The `decision.ts` injection port (`VerifiedRoutingSubject`, `RouteMeteringSink`) is not specified; `decision.ts` must keep the exact `@sentropic/llm-mesh/decision` namespace (`tests/integrations/llm-surface.spec.ts`). Left for the conductor.
- [ ] `attention` — CI `validate-cluster-mesh (source)` fails only on `tests/remote/contract-receipt.spec.ts` (6 cases): it pins the WET-2.1 hash of section 6 of `spec/SPEC_EVOL_REMOTE_FASTLANE.md`, which main commit `35bc6ec441` (spec r16, WET-2.2) replaced. Not caused by this row; owner: remote fast-lane workstream.

## AI Flaky tests

- [x] None expected: deterministic Ed25519, no network, no model calls.

## Orchestration Mode (AI-selected)

- [x] **Mono-branch + cherry-pick**
- [x] Rationale: one package, one spec file, one CI cycle; cluster-mesh serial queue.

## UAT Management (in orchestration context)

- [x] No UI surface; no UAT.

## Plan / Todo (lot-based)

- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify branch and clean tree; read row 20, the V-mandate row, `S6A:748`, `S6A:759`, `S6A` §2.3, delta `S6A-c`, and h2a `origin/main` `canonical.ts`, `envelope.ts`, `signature.ts`, `authority.ts`, `types.ts`, `nhi-export.ts`, `nhi.ts`.
- [x] **Lot 1 — V-mandate vector**
  - [x] Spec builder: deterministic test keys from documented seeds, h2a-style canonical bytes, signed cases; the committed file must equal the rebuilt bytes.
  - [x] `tests/fixtures/h2a-mandate.vector.json` written from the builder output (11587 bytes, SHA-256 `e220d7e09a1f60362a4718e4b37f262fcd9c9099942b5bdbacb311e94f00e498`, pinned in the spec); scoped run: vector case passes.
- [x] **Lot 2 — RED verifier**
  - [x] Verifier stub and RED `tests/runtime/h2a-mandate-verifier.spec.ts > the shared golden vector passes for the instance and quorum authorities and fails closed on AGENTS or MANDATAIRE self-signing, on a revoked kid, and on a header that differs from _meta`.
  - [x] RED evidence (`make test-cluster-mesh SCOPE="tests/runtime/h2a-mandate-verifier.spec.ts" ENV=test-mem-row20`): 1 failed / 1 passed, `AssertionError: expected [ { …(3) }, …(6) ] to deeply equal [ { …(3) }, …(6) ]` (the stub refuses every case with `INVALID_CARRIER`); the vector case stays green.
- [x] **Lot 3 — GREEN verifier**
  - [x] `nhi.ts`: H2A NHI trust bundle parser and SPIFFE id mapping (h2a `nhi-export.ts` contract). In-memory trust root hydrated from parsed bundles, with immediate revocation.
  - [x] `h2a-mandate-verifier.ts`: trust root port, in-memory trust root with revocation, carrier reader, checks 1-4 of `S6A` §2.3.
  - [x] GREEN evidence (`make test-cluster-mesh SCOPE="tests/runtime/h2a-mandate-verifier.spec.ts" ENV=test-mem-row20`): 3 passed, no type errors (vector, golden-vector RED, refusals: forged digest or signature, unknown authority, unmet or duplicated quorum, non-member signer, expiry, fresh revocation).
- [x] **Lot 4 — GUARD llm-mesh invariant**
  - [x] `… > fast-llm and extraction calls route through llm-mesh only` with a discriminating mutation.
  - [x] Evidence: scoped run 4 passed; the scanner flags a synthetic `openai` / `@google/genai` import (mutation), finds no provider SDK import in `src/**` and the decision leaf re-exports only `@sentropic/llm-mesh/decision`.
- [x] **Lot 5 — Version**
  - [x] Bump `0.28.4` → `0.28.5` (npm latest `0.28.4`) with BR20-EX1 companions: package manifest, changelog, root/API/UI locks, selected fixture.
  - [x] `make -f packages/cluster-mesh/packaging.mk refresh-lazy-package-lock ENV=test-mem-row20` fails locally with `EINTEGRITY` on the locally rebuilt `@sentropic/mcp-platform` 0.4.3 sibling archive (committed lock integrity from the CI build); the fixture is aligned by the candidate name and version strings only, the pattern of `e5b6238d22` (0.28.3).
- [ ] **Lot 6 — Gate (ENV last)**
  - [x] `make scope-check ENV=test-mem-row20` (PASS C2)
  - [x] `make test-cluster-mesh SCOPE="tests/runtime/h2a-mandate-verifier.spec.ts" ENV=test-mem-row20` (4 passed; CI `validate-cluster-mesh (source)`: 4 passed)
  - [x] `tests/integrations/llm-surface.spec.ts` unchanged and green in CI (12 passed)
  - [x] `make typecheck-cluster-mesh ENV=test-mem-row20` and `make lint-cluster-mesh ENV=test-mem-row20` pass; root typecheck covered by CI `typecheck-lint-api`, `typecheck-lint-ui`
  - [x] Pack covered by CI `package-candidates` and `enforce-package-bump` (pass)
  - [x] Lazy package covered by CI `validate-cluster-mesh (lazy)` (pass)
  - [x] `make check-no-python ENV=test-mem-row20`
  - [x] PR #1135 opened with this file as body; no merge by this agent.
  - [ ] CI green: blocked only by the main regression in `contract-receipt.spec.ts` (Feedback Loop).
