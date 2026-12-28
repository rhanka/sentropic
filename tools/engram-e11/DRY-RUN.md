# E11b candidate generation receipt — 2026-10-29 UTC

- Branch: `feat/cluster-mesh-engram-e11b`, base integration `fa900e335`; worktree `tmp/worktrees/mem-e11b`. Merge only; no rebase, merge, publication or ACK.
- Source snapshot: `2d9d5da97669199091700e138de638ca28b559c9`, tree `4f9ef09088d2fd28a451196c23151146bdd6bc64`. Original dev.7 pack source: `d1726c3092895d105eb1b56fe3357228b634760e`; source/assets/package diff is empty.
- Retained tuple: `.tmp/engram-e2-host-tuple/e11b-current/e2-host-tuple.v1.json`.
- Tuple SHA-256: `29c83333e34363c515dec2e92c00129f5a0d411df2a4d1be368c7a4531fc7a0a`.
- All 21 input slots are VERIFIED-CANDIDATE. No input slot is PENDING. Five profile qualifications are QUALIFIED; overall tuple remains PENDING for the six release/ACK gates.
- Engram 0.21.3 SHA-256: `32d47df1880cf5c43b0f16145f75aebeda5fd341d8b1317f3b89acc428bbd05b`.
- Mesh dev.7 SHA-256: `7aeb92cfb97ef013ee0d6d50162f5b8dedebd51a44af2018c2e24ada2395e271`; archive and adjacent SHA-256 file copied to the shared `e10-artifacts/`.
- Standalone C6 declaration SHA-256: `5a8c13c51eb00b350fae0b271d5357f54bdb01c930d607f679372bebff773229`. Included in the archive, checked against compiler output without its source-map comment, and independently compiled in the clean consumer.
- Installed receipt SHA-256: `b1285247c2d09aea062a62f6e43e50fcb50714566b0ad8b57e411dd7d8b110b3`.
- Consumer package SHA-256: `efbc3a4250c5b02efd5f18475c06d258fda85755a111224ed379d740b7a78b65`.
- Consumer lock SHA-256: `39e3ef868fb71444667c6cb7045b10f5eca12b6887b76eb9ff9769e5393de872`.
- Workspace lock SHA-256: `6d39c4459246f5870225d560b43bf744b700b4b6d99206780b2ddc3213f86ff0`.
- E10 campaign log SHA-256: `7141f11a654ed09d385d7b8290a4352381274ecb3fb8ef8e0703df57dd993599`; exit=0, cleanup=0. Fresh retained-lock npm ci, before/after lock comparison, strict declaration compilation, real PostgreSQL capture/completion/admission/read, two-process reopen/replay, seven typed refusals and four K7 hydration-fault cases pass.
- Installed Stage B JSON SHA-256: `911a1d530e0dfe64a5f023e4e25435d999a044d017d4487e400b1692777ad671`. All 23 behaviors plus inventory pass, zero skips/todo; campaign exit=0, cleanup=0. Includes real SIGKILL before/after COMMIT, second-holder/bijection/revocation/final-guard/C7, bounded reads, maintenance and u64 boundaries.
- Node v24.21.0, npm 11.19.0, PostgreSQL 17.11, pg 8.22.0. Exact images, ten migration hashes, host history and installed runtime/type closure are bound in the tuple.
- Contract JCS: 3,990 bytes, SHA-256 `726dea02bc7d8ae54fcd0be726a37a3d09df35f93637c293ef8e78c616965368`; digest `sha256:56225f52c736ecc90ffe25dca7fee7cce144f75bf43bed4c7ab5190b79dd3cd9`. Producer and mesh canonical manifests compare exactly.
- Generation/check exit 0 with the identical tuple hash; 10 E11 tests pass, zero failures/skips/todo. Negative qualification tests reject skipped, missing, repeated or failed cases and a different installed archive.
- Local typecheck and lint pass. Full memory run: 220 pass plus one obsolete C6 null-hash expectation; corrected focused contract suite: 17/17 pass. Exact-head CI must rerun the complete suite.
- E10 historical exact-head CI remains bound as slot 21. E11b exact-head CI is recorded externally after push to avoid a self-reference. CI runs both installed campaigns and E11 tooling, retaining its own tuple/logs/locks over the same candidate bytes.
- Shared Docker flock used throughout; owned stack cleaned with make down. No new peer consensus is claimed; this is the code-author delivery.

## Five qualified profile identities

All versions are `1`. Each QUALIFIED claim binds its named passing cases, installed mesh SHA-256 and Stage B report SHA-256.

| Profile | Semantic digest |
| --- | --- |
| atomic-units-v1 | `sha256:b693758035bee0eb761fc66ba67a236f2aa54eaf59039ef6bf8ffd0bb2f5308a` |
| immutable-chains-v1 | `sha256:f350fedc006fdc88b52cae455d1cc444d4093f00530a8a5b0c3cfc0438ce21c7` |
| immutable-boundaries-v1 | `sha256:e29e434809bbec10d4985f6dedfe40ff10982c3007e11a0f4f25fdb0ece478a2` |
| scope-outbox-v1 | `sha256:cb3217cabdac9a70312840988e8cbe2bd9a8d0c715facf9d97bd93f829e3078b` |
| fenced-writers-v1 | `sha256:5a283271de303a77028e0f16f220a58238526122774adfb36f6926aaa9f4dbee` |

## Remaining handoff

Qualify reserved stable bytes/locks; conductor integration → main PR and exact-head CI; CI-only cluster-mesh@0.24.0 publication under the reservation; published-byte recheck; explicit producer C9 ACK; independent receiving ACK. C9 must name this tuple and explicitly acknowledge the `dff737ce…` → `dd0cccbd…` digest supersession (additive intentHash, #821), then the `dd0cccbd…` → `56225f52…` rename, under unchanged neutral contract `1.0.0`. The separate L4 MCP 0.22.0 candidate is excluded from this E2 tuple.
