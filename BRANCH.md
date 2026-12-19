# feat(remote): finish review of live chat projection on PR 1276

## Objective
- [x] Integrate origin/main through 59c70f8fe without changing upstream work.
- [x] Enforce one-shot permission decisions on the shared trunk.
- [x] Retire unauthorized subscriptions and prevent further grants.
- [x] Resume the authorized SSE reader without loss during reconnect.

## Scope / Guardrails
- [x] Preserve the original projection checklist on PR 1276 and restore the base plan on completion.
- [x] Use API_PORT=9963 UI_PORT=6163 MAILDEV_UI_PORT=1963 ENV=test-rcc-projection.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `BRANCH.md`
  - `packages/cluster-mesh/src/trunk/**`
  - `packages/cluster-mesh/tests/remote/**`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `packages/cluster-mesh/tests/packaging/remote-consumer.spec.ts`
  - `packages/remote/src/chat/**`
  - `packages/remote/src/server/chat*.ts`
  - `packages/remote/src/server/remote.ts`
  - `packages/remote/src/broker/**`
  - `packages/remote/tests/chat/**`
  - `packages/remote/tests/chat-watch.test.ts`
  - `packages/remote/tests/trunk-v1-static.test.ts`
  - `packages/remote/equivalence.json`
  - `spec/SPEC_EVOL_REMOTE_FASTLANE.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `.github/workflows/**`

## Feedback Loop
- [x] BR1276-EX3. Integrate #1277 at ea204a8c2 including the packed consumer probe and changelog. Revert the merge to roll back.
- [ ] Check sx.spec.ts, sx-consumer.spec.ts, sx-packed.mjs and trunk-v1-static.test.ts against both decisions.
- [ ] Exercise expiry and overlapping SSE requests in chat-watch.test.ts and chat/stream.test.ts.
