# Branch Plan Stub: BR-28 Engram Fusion

Current coordination source:

- `spec/SPEC_STUDY_ARCHITECTURE_BOUNDARIES.md` (§1 cartography, §13 harness ↔ engram integration)
- `spec/SPEC_VOL_ENGRAM.md` (to be authored in BR-23 PR #148 scope)

Branch:

- BR-28 `feat/engram-fusion`
- Worktree (when launched): `tmp/feat-engram-fusion`

Ordering rule:

- BR-28 is **standalone** — it has no runtime dependency on any other in-flight branch.
- BR-28 may be scheduled in parallel with BR-26/BR-27/BR-29/BR-30 as capacity allows; the only coupling is that `@sentropic/harness` (BR-25) declares `@sentropic/engram` as `peerDependency`.

Scope summary:

- Fuse the existing upstream `engram@0.7.10` package under the `@sentropic/engram` namespace.
- Deliverables: knowledge graph extraction CLI binary (`engram`), ESM+CJS dual build, cross-CLI skill format (Claude Code, Codex, Gemini, Aider, OpenCode), and HTML+JSON+audit publication artifacts.
- Decision required as Lot 0: npm registry transfer of `engram` vs new publication of `@sentropic/engram` + upstream deprecation. Rationale documented in the future `BRANCH.md`.
- Surface consumed by harness: `harness graph extract`, `harness graph query`, `harness graph publish`.
- Boundary rule preserved: engram is a dev/exploration tool, **not** a runtime dependent of chat-core/flow.

Before implementation:

- Create a full `BRANCH.md` from `plan/BRANCH_TEMPLATE.md`.
- Inventory `engram@0.7.10` upstream code, license, npm ownership, current consumers.
- Capture the registry-transfer-vs-republish decision with rollback plan.
