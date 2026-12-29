# Fix: switch off one OAuth client

## Objective
- [ ] Let an operator switch off one registered OAuth client, with its refresh tokens, without touching the other clients.

## Scope / Guardrails
- [x] One more mode of the existing registration program. No migration, no new Job, no route.
- [x] An access token already issued stays valid at resource servers until it expires, one hour at most.

## Branch Scope Boundaries (MANDATORY)
- [x] **Allowed Paths (implementation scope)**:
  - [x] `api/src/scripts/oauth-register-client.ts`
  - [x] `api/tests/api/auth/oauth-client-switch-off.test.ts`
  - [x] `docs/oauth-client-rotation.md`
  - [x] `BRANCH.md`
- [x] **Forbidden Paths (must not change in this branch)**:
  - [x] `Makefile`
  - [x] `docker-compose*.yml`
  - [x] `.cursor/rules/**`
- [x] **Conditional Paths**: none

## Plan / Todo (lot-based)
- [x] **Lot 1 - Switch-off mode**
  - [x] `OAUTH_CLIENT_MODE=disable` empties the client, refuses every subject and revokes its refresh token families.
  - [x] A normal registration restores the client, not its old refresh tokens.
- [ ] **Lot 2 - Checks**
  - [ ] `make test-api-endpoints SCOPE=tests/api/auth/oauth-client-switch-off.test.ts ENV=test-ci-api` in CI
  - [ ] Review by another model family
