# Feature: Fence Remote broker authority on loss of production clock evidence

## Objective
- [x] Implement the production broker side of condition 5, rulings Q3 and Q4.

## Scope / Guardrails
- [x] Stack on feat/remote-r2 (#1228). Preserve preprod's verified static bound.
- [x] Use test-remote-clock with API 9391, UI 5591, Maildev UI 1391.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/remote/src/**`
  - `packages/remote/tests/**`
  - `packages/remote/scripts/candidate-gate.sh`
  - `packages/remote/deploy/k8s/overlays/prod/**`
  - `packages/remote/deploy/requests/sentropic-remote.md`
  - `packages/remote/equivalence.json`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`
  - `api/drizzle/*.sql`

## Orchestration Mode
- [x] Multi-branch with the preprod lane.

## Plan / Todo
- [x] Lot 1 — Validate the production identity and authenticated watcher transport.
- [x] Lot 2 — Enforce evidence freshness, continuity and projected error limits.
- [x] Lot 3 — Exercise timeout, replay, red events and thresholds in qualified-clock.test.ts.
- [x] Lot 4 — Reset generation authority and reject stale claims and heartbeats.
- [x] Lot 5 — Fence watermark completions and test broker-generation-r4.test.ts.
- [x] Lot 6 — Gate trunk admission, renewal and link closure in trunk-v1-static.test.ts.
- [x] Lot 7 — Connect monitoring, emergency startup, durable recovery and diagnostics.
- [x] Lot 8 — Verify runtime loss, kill and explicit recovery in main-startup.test.ts.
- [x] Lot 9 — Exercise queued control and the strict interop gate.
- [x] Lot 9a — Wire the broker-only prod overlay and assert projected identity and egress.
- [x] Lot 9b — Exercise projected credentials and refresh relocation hashes.
- [x] Lot 9c — Reject a stale owner recovery reply and suppress repeat loss during requalification.
- [x] Lot 9d — Match the platform team’s Remote PROD namespace and validate probe identity.
- [x] Lot 9e — Bind the HTTPS test certificate and listener to one loopback address.
- [x] Lot 9f — Clear the injected clock fault before each interop run.
- [x] Lot 9g — Verify cert-manager Secret keys against the PROD credential projection.
- [x] Lot 9h — Reload mTLS files per probe and fence control on failed reads or renewal.
- [x] Lot 9i — Enforce the rev 3 request size, anchor sequence and zero allowance.
- [x] Lot 10 — Run the Remote build and suite, publish and check CI and reviews.

## Feedback Loop
- [x] Platform team owns watcher deployment, node inventory and live fleet drills.
- [x] BR2-EX1 — Q3 requires PROD broker identity, credentials and scoped egress. Revert the prod overlay and request inventory together to undo the wiring.
- [ ] Strict workstation interop depends on the published v2 client and updated pin from the preprod lane. The current 0.98.12 offers only revision 1.
- [ ] Independent consensus review requires the h2a_run MCP tool. It is unavailable in this session.
