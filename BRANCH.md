# Feature: RM-C — `@sentropic/cluster-mesh/trunk` (WET-2.2 Golden Suites 1–7)

## Objective
Implement the `WET-2.2` trunk wire and signing contract as a new `@sentropic/cluster-mesh/trunk`
subpath (JCS framing, channels and credit, catalogue pager, authority sync, Clause 17/24/25 signing,
terminal segmentation) with the Golden Suites 1–7 from `spec/SPEC_EVOL_REMOTE_FASTLANE.md` §7.7.

## Scope / Guardrails
- Scope limited to `packages/cluster-mesh/src/trunk/**`, its eight test files under
  `packages/cluster-mesh/tests/remote/**`, `packages/cluster-mesh/package.json` (one `./trunk` export)
  and `packages/cluster-mesh/CHANGELOG.md` (one `Unreleased` entry).
- Make-only workflow, no direct Docker commands.
- Branch development happens in the isolated worktree `tmp/rm-c`.
- Tests run on `ENV=test-rm-c`, never `ENV=dev`.
- In every `make` command, `ENV=<env>` is passed as the last argument.
- No version bump and no publication: the conductor sets the version at merge and the joint
  `0.30.0` release waits on RM-0 (g) and RM-E.
- All new text in English.

## Branch Scope Boundaries (MANDATORY)
- **Allowed Paths (implementation scope)**:
  - `packages/cluster-mesh/src/trunk/**`
  - `packages/cluster-mesh/tests/remote/**`
  - `packages/cluster-mesh/package.json`
  - `packages/cluster-mesh/CHANGELOG.md`
  - `BRANCH.md`
- **Forbidden Paths (must not change in this branch)**:
  - `Makefile`
  - `docker-compose*.yml`
  - `.cursor/rules/**`
  - `api/**`
  - `ui/**`
  - `plan/NN-BRANCH_*.md` (except this branch file)
- **Conditional Paths (allowed only with explicit exception when not already listed in Allowed Paths)**:
  - none
- **Exception process**:
  - Declare exception ID `BRxx-EXn` in `## Feedback Loop` before touching any conditional/forbidden path.
  - Include reason, impact, and rollback strategy.

## Feedback Loop
(none)

## AI Flaky tests
- Acceptance rule:
  - Accept only non-systematic provider/network/model nondeterminism as `flaky accepted`.
  - Never amend tests with additive timeouts.
  - These suites are pure in-memory wire-vector tests with no network or provider dependency.

## Orchestration Mode (AI-selected)
- [x] **Mono-branch + cherry-pick** (single workstream, one final test cycle)
- Rationale: one package, one subpath, self-contained wire vectors.

## UAT Management (in orchestration context)
- No UI change: UAT is the conformance run of Golden Suites 1–7 plus the package export check.

## Plan / Todo (lot-based)
- [ ] **Lot 0 — Baseline & constraints**
  - [ ] Read `rules/MASTER.md`, the brief and `spec/SPEC_EVOL_REMOTE_FASTLANE.md` §6–§7.
  - [ ] Confirm worktree `tmp/rm-c`, branch `feat/cluster-mesh-trunk` (`harness check branch`).
  - [ ] Capture baseline `make typecheck-cluster-mesh ENV=test-rm-c`.
  - [ ] Define environment mapping: `ENV=test-rm-c`.

- [ ] **Lot 1 — JCS codec and Suite 1**
  - [ ] `src/trunk/jcs-codec.ts`: RFC 8785 canonical JSON, 4-byte big-endian framing, size guards.
  - [ ] `tests/remote/trunk-codec.spec.ts`: 8 192/8 193, 32 768/32 769, `sx.event` 24 576/24 577,
        monolithic `cat.snapshot` refused.
  - [ ] Lot gate: `make test-cluster-mesh SCOPE=packages/cluster-mesh/tests/remote/trunk-codec.spec.ts ENV=test-rm-c`.

- [ ] **Lot 2 — Channels and two-domain credit**
  - [ ] `src/trunk/channels-and-credit.ts`: channel allocator, per-hop `s`, two-domain ledger.
  - [ ] `tests/remote/credit.spec.ts`: Suite 3 cross-node `catSeq = 9`, reconnect reset, Suite 5 isolation.
  - [ ] Lot gate: `make test-cluster-mesh SCOPE=packages/cluster-mesh/tests/remote/credit.spec.ts ENV=test-rm-c`.

- [ ] **Lot 3 — Catalogue pager**
  - [ ] `src/trunk/catalogue-wire.ts`: label sanitizer/truncator, 512-row projector, stager.
  - [ ] `tests/remote/catalogue.spec.ts`: Suites 2–5.
  - [ ] Lot gate: `make test-cluster-mesh SCOPE=packages/cluster-mesh/tests/remote/catalogue.spec.ts ENV=test-rm-c`.

- [ ] **Lot 4 — Authority sync**
  - [ ] `src/trunk/authority-sync.ts`: bounded pager and incremental SHA-256 verifier.
  - [ ] `tests/remote/state-sync.spec.ts`: Suite 6.
  - [ ] Lot gate: `make test-cluster-mesh SCOPE=packages/cluster-mesh/tests/remote/state-sync.spec.ts ENV=test-rm-c`.

- [ ] **Lot 5 — Signing and handshake**
  - [ ] `src/trunk/signing-and-handshake.ts`: Clause 17/24/25 sign and verify.
  - [ ] `tests/remote/enrolment-lifecycle-wire.spec.ts`: Suite 7 wire vectors.
  - [ ] Lot gate: `make test-cluster-mesh SCOPE=packages/cluster-mesh/tests/remote/enrolment-lifecycle-wire.spec.ts ENV=test-rm-c`.

- [ ] **Lot 6 — Terminal wire**
  - [ ] `src/trunk/terminal-wire.ts`: segmentation, UTF-8 reassembly, sync schemas, ports.
  - [ ] `tests/remote/terminal-wire.spec.ts`.
  - [ ] Lot gate: `make test-cluster-mesh SCOPE=packages/cluster-mesh/tests/remote/terminal-wire.spec.ts ENV=test-rm-c`.

- [ ] **Lot 7 — Barrel, vectors, export**
  - [ ] `src/trunk/vectors.ts` `wet2TextHash`-stamped manifest, `src/trunk/index.ts`.
  - [ ] `package.json` `./trunk` export and `CHANGELOG.md` `Unreleased` entry.
  - [ ] `tests/remote/package.spec.ts`.
  - [ ] Lot gate: `make pack-cluster-mesh ENV=test-rm-c`.

- [ ] **Lot 8 — Final validation**
  - [ ] `make typecheck-cluster-mesh ENV=test-rm-c`
  - [ ] `make lint-cluster-mesh ENV=test-rm-c`
  - [ ] `make test-cluster-mesh SCOPE=packages/cluster-mesh/tests/remote ENV=test-rm-c`
  - [ ] `make pack-cluster-mesh ENV=test-rm-c`
  - [ ] Drop `BRANCH.md` from the final tree before merge.
