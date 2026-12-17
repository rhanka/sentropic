# Feature: CLI5-1 product discovery, doctor and member apps

## Objective
- [x] Deliver interfaces 1–3 of the CLI5 specification with the round 4 dispatcher amendment.

## Scope / Guardrails
- [x] Use the isolated cli5-1 clone and Make with API_PORT=9251 UI_PORT=5451 MAILDEV_UI_PORT=1251 ENV=test-cli5-1.
- [x] Preserve artifact and memory contracts, the client subject allowlist and separate audiences. Leave integration to the conductor.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `api/src/app.ts`
  - `api/src/routes/namespaces/product*.ts`
  - `api/src/routes/namespaces/mcp.ts`
  - `api/src/routes/namespaces/oauth-ingress.ts`
  - `api/src/scripts/oauth-register-client.ts`
  - `api/src/services/product/**`
  - `api/src/services/artifacts/instance.ts`
  - `api/src/services/artifacts/transport.ts`
  - `api/src/services/catalog/request-authority.ts`
  - `api/src/services/mcp/*.ts`
  - `api/tests/api/product-*.test.ts`
  - `api/tests/api/cluster-mesh-catalog.test.ts`
  - `api/tests/services/catalog/host-registry-turn.integration.test.ts`
  - `api/tests/unit/oauth-register-client.test.ts`
  - `api/drizzle/control/0025_product_cli_resources.sql`
  - `api/drizzle/control/meta/_journal.json`
  - `spec/CLI5_PRODUCT.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `packages/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`
- **Exception process**:
  - [x] Record reason, impact and rollback before expanding scope.

## Feedback Loop
- [x] CLI5-1 retains the pinned artifact provider and leaves memory unbound.
- [x] Hydrogen LOW — Preserve valid registrations, reject unreadable documents and exclude hidden workspaces in the shared member reads. Cover mixed registrations and visibility in `product-mounted.test.ts`.
- [x] Hydrogen LOW — Share cluster ID validation, require live health in `product-server-snapshot.test.ts` and pin the intentional 401 challenge and unconfigured metadata 503 in `product-mounted.test.ts`.
- [x] BRCLI5-1-EX1 — The shared host now compiles two providers. Check both search terms in the mounted catalog test. Test-only impact. Revert with the product registration.
- [x] BRCLI5-1-EX2 — The first-party catalog invokes the artifact transport. Keep MCP-only tools out of HTTP discovery and model turns. Revisit the provider filter and turn integration test if chat gains a product runner.

## AI Flaky tests
- [x] No live AI calls or exceptions required.

## Orchestration Mode (AI-selected)
- [x] Mono-branch in the CLI5 delivery plan.

## Plan / Todo (lot-based)
- [x] Lot 0 — Confirm the existing lane, previous work, port allocation and revised contract.
- [x] Lot 1 — Reproduce unmet discovery, metadata, doctor, apps and tool contracts.
  - [x] Pin one failing case per route in `product-discovery-doctor-apps-contract.test.ts`.
  - [x] Test envelopes and freshness in `product-envelope.test.ts`.
  - [x] Test bounded pagination and pins in `product-cursor.test.ts`.
  - [x] Implement shared version and deterministic status helpers.
  - [x] Implement the complete LiveFreshnessV1 projection.
  - [x] Authenticate and validate CursorPageV1 positions.
- [x] Lot 2 — Expose cluster v0.4 and product OAuth metadata.
  - [x] Cover the public documents in `product-discovery.test.ts`.
  - [x] Validate deployment origins and build the service descriptors.
  - [x] Update the preset and tier-specific registrations with `oauth-register-client.test.ts`.
  - [x] Verify upgrades in `product-registration.test.ts` for each tier.
  - [x] Retain verified credential identifiers and enforce a single product audience.
  - [x] Check product bearer verification and refusals in `product-auth.test.ts`.
- [x] Lot 3 — Serve shared member reads over HTTP and MCP.
  - [x] Test doctor and pagination in `product-doctor-apps.test.ts`.
  - [x] Project the six backend checks and runtime generation.
  - [x] Filter the catalog by tenant and current workspace membership.
  - [x] Validate shared input and enforce workspace roles.
  - [x] Mount the HTTP routes and discovery in the application.
- [x] Lot 4 — Compile and dispatch the additive product provider.
  - [x] Check manifest and policy in `product-mcp-provider.test.ts`.
  - [x] Verify real registry calls in `product-dispatch.test.ts`.
  - [x] Implement the closed schemas and provider registration.
  - [x] Wire the runner to the shared reads.
  - [x] Keep artifact availability independent of discovery and invocation.
  - [x] Enforce workspace agreement and apply read-only policy.
- [x] Lot 5 — Run API typecheck, lint, focused tests and naming checks.
  - [x] Guard CLI5 code and fixtures in `product-naming.test.ts`.
  - [x] Record operator settings in `spec/CLI5_PRODUCT.md` and verify the initial 246 API checks.
  - [x] Exercise public pairing and authenticated diagnostics in `product-mounted.test.ts`. No UI or extension changes.
  - [x] Document deployment settings, open PR #1241 against main and monitor checks.
  - [x] Verify the full registry and exact executable subsets in `cluster-mesh-catalog.test.ts` and `host-registry-turn.integration.test.ts`.
