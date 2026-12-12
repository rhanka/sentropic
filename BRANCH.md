# Feature: Cluster-mesh CM-VAULT V1a core human vault, first slice

## Objective
First slice of V1a "core human vault" (design r3 section 11, erratum r4 section 3-4; owner rulings 2026-12-10): default locking at startup, refusal of scope-specific unlock configuration, size-limit atomicity and padding boundaries, each RED-first. V1b (witness) and V1c (trusted UI, key release) are out of scope and not started.

## Scope / Guardrails
- Scope limited to `packages/cluster-mesh/**` and this `BRANCH.md`; worktree `tmp/cm-vault-v1a`, branch `feat/cluster-mesh-vault-v1a` from `feat/cluster-mesh-vault-v0` (HEAD `69c3c8f0af`).
- Make-only workflow, no direct npm/docker; `ENV=test-vault-v1a` passed as the LAST argument of every `make` command; no Python.
- RED test first and committed before its implementation; commits under 150 lines via `git add <files>` then separately `make commit MSG=...`, with BRANCH.md checkboxes ticked inside each commit.
- Never raise a test timeout; never weaken an assertion; no push from this branch.
- No secret values anywhere: secrets are referenced by name only, never printed or logged; tests use synthetic identifiers and lengths only.
- Pure core predicates and count/length state transitions only: no daemon endpoint, no storage, no encryption envelope, no witness (V1b) and no UI or key-release (V1c) surface in this slice.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/cluster-mesh/**`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - any other package (`packages/<other>/**`)
  - `.cursor/rules/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - `api/drizzle/*.sql` (max 1 file)
  - `.github/workflows/**`
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.
  - Mirror the same exception in this file under `## Feedback Loop` (or `## Questions / Notes` if not yet migrated).

## Feedback Loop
- None recorded at branch creation; no conditional or forbidden path is touched.

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Non-systematic means at least one success on the same commit and same command.
  - Never amend tests with additive timeouts.
  - If flaky, analyze impact vs `main`: if unrelated, accept and record command + failing test file + signature in `BRANCH.md`; if related, treat as blocking.
  - Capture explicit user sign-off before merge.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (default for orthogonal tasks; single final test cycle)
- [ ] **Multi-branch** (only if sub-workstreams require independent CI or long-running validation)
- Rationale: single-builder first slice (AGENT_SIG in brief) on one branch; V1b and V1c stay unstarted per the brief.

## UAT Management (in orchestration context)
- **Mono-branch**: UAT is performed on the integrated branch only (after each lot, when UI changes exist).
- **Multi-branch**: no UAT on sub-branches; UAT happens only after integration on the main branch.
- No UI change in this slice: no UAT checkpoint applies.

## Plan / Todo (lot-based)
- [x] **Lot 0 — Baseline & constraints**
  - [x] Verify branch `feat/cluster-mesh-vault-v1a`, clean tree, no leftover `*.bundle`, `*.patch` or `tmp/*-git` from a previous run.
  - [x] Read `rules/MASTER.md`, `plan/BRANCH_TEMPLATE.md`, owner rulings, design r3 (sections 3.4, 5.1, 5.3) and erratum r4 (sections 3, 4) V1a parts, and the V0 qualification report.
  - [x] Confirm `make` command style with `ENV=test-vault-v1a` last and gates `test-cluster-mesh`, `typecheck-cluster-mesh`, `check-no-python`.

- [x] **Lot 1a — Default locking at startup**
  - [x] RED: `tests/vault/v1a-core.spec.ts` default-locking cases (no input locks; desktop keyring presence still locks; authorized unattended locks only with ORK plus 2FA).
  - [x] GREEN: startup resolution in `src/vault/core.ts` reusing the V0 safe-default policy, exported from the package index.
  - [x] Lot gate: `make test-cluster-mesh SCOPE=tests/vault/v1a-core.spec.ts ENV=test-vault-v1a`

- [x] **Lot 1b — Scope-specific unlock configuration refused**
  - [x] RED: scope-specific unlock configuration refused with a distinct code; instance domain and scope escalation remain accepted without claiming cryptographic isolation.
  - [x] GREEN: unlock-configuration validation in `src/vault/core.ts` (one cryptographic unlock domain per vault instance, erratum section 3).
  - [x] Lot gate: `make test-cluster-mesh SCOPE=tests/vault/v1a-core.spec.ts ENV=test-vault-v1a`

- [x] **Lot 1c — Size-limit atomicity**
  - [x] RED: each V1 ceiling (16 KiB secret, 32 wallets, 512 retained versions, 16 MiB snapshot) enforced at and beyond its boundary; a refused multi-part mutation leaves prior state unchanged.
  - [x] GREEN: limit constants and checked mutation transition in `src/vault/core.ts`, refused before any commit.
  - [x] Lot gate: `make test-cluster-mesh SCOPE=tests/vault/v1a-core.spec.ts ENV=test-vault-v1a`

- [x] **Lot 1d — Padding boundaries**
  - [x] RED: fixed buckets 1, 4, 16, 32 KiB with the authenticated internal length field; exact bucket boundaries, oversized refusal, tampered padding refusal, round-trip.
  - [x] GREEN: padding classifier and pad/unpad in `src/vault/core.ts` (padding before encryption; no envelope cryptography in this slice).
  - [x] Lot gate: `make test-cluster-mesh SCOPE=tests/vault/v1a-core.spec.ts ENV=test-vault-v1a`

- [x] **Lot N — Final validation**
  - [x] `make typecheck-cluster-mesh ENV=test-vault-v1a`
  - [x] `make test-cluster-mesh SCOPE=tests/vault/v1a-core.spec.ts ENV=test-vault-v1a` (plus existing V0 vault specs unchanged)
  - [x] `make check-no-python ENV=test-vault-v1a`
  - [x] Bump `packages/cluster-mesh/package.json` (semver) with a CHANGELOG entry for the new `src/vault/core.ts` surface.
  - [x] Report written to `tmp/v1a-s1-report.md`; everything committed; no push.

- [ ] **Lot R — Review s1 CHANGES-REQUIRED (fix1)**
  - [x] R1 BLOCKER `scopeEscalation` is a closed record: RED.
  - [x] R1 BLOCKER `scopeEscalation` is a closed record: GREEN.
  - [ ] R2 MAJOR `unpadVaultPlaintext` accepts only the canonical smallest bucket: RED.
  - [ ] R2 MAJOR `unpadVaultPlaintext` accepts only the canonical smallest bucket: GREEN.
  - [ ] R3 MAJOR padding classification exposes the bucket size only: RED.
  - [ ] R3 MAJOR padding classification exposes the bucket size only: GREEN.
  - [ ] R4 MAJOR `isCoreState` enforces the V1 state ceilings and plain records: RED.
  - [ ] R4 MAJOR `isCoreState` enforces the V1 state ceilings and plain records: GREEN.
  - [ ] R5 MINOR constant-time padding check, safe-integer counts, refusal coverage: RED.
  - [ ] R5 MINOR constant-time padding check, safe-integer counts, refusal coverage: GREEN.
  - [ ] Lot gate: `make typecheck-cluster-mesh`, scoped vault tests, `make check-no-python` (`ENV=test-vault-v1a`).
