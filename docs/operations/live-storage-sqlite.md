# Live Git Indexing — Durable SQLite Qualification Record (L3b-S)

**Scope:** Row 24 (`L3b-S`) hardening gate for `@sentropic/cluster-mesh/storage/sqlite` and `@sentropic/cluster-mesh/engram-live` (SPEC_L3A §14.1, §16.1; SPEC_LIVE §§9–10; plan/09 L3b-S).

## 1. Engine Predicate (D-9 A)

Every SQLite open validates `SELECT sqlite_version()` **before** enabling WAL or creating `-wal`/`-shm` sidecars (`packages/cluster-mesh/src/storage/sqlite/engine.ts`, `evaluateSqliteEnginePredicate`):

- **Minimum version floor:** `SQLite >= 3.51.3` (`SQLITE_MIN_ENGINE`)
- **Documented corrected backports:** `3.44.6` or `3.50.7` (`SQLITE_QUALIFIED_BACKPORT_VERSIONS`), accepted **only** when accompanied by explicit `qualifiedBackport` metadata (`version`, non-empty `imageDigest`, non-empty `note`).
- **Unlisted versions:** Any version below `3.51.3` outside `{3.44.6, 3.50.7}` (including `3.46.1`) is unconditionally refused with `CanonicalOwnershipError('open-refused')`, even if backport metadata is supplied.

## 2. Driver & Advertised Node Lines (Q7 A)

- **Selected driver:** `node:sqlite` (Q7 A). Zero external native addon, zero `node-gyp` / Python compilation fallback, zero automatic runtime driver switch.
- **Q7 B disposition:** A prebuilt `better-sqlite3` fallback is admitted only after a recorded Q7 A failure and explicit conductor disposition (SPEC_L3A §16.5).

| Node Major Line | Advertisement Status | Embedded SQLite / Qualification Basis |
|---|---|---|
| **Node 24** (`node:24-bookworm-slim`) | `advertised` | Reference Q7 A line; measured `v24.24.0` embeds SQLite `3.54.1` (`>= 3.51.3`) and passes `probeCurrentNodeSqliteLine()` |
| **Node 22** | `not-advertised` | Measured Node `v22.22.1` embeds SQLite `3.46.1`, which fails the D-9 A predicate; explicitly withheld from local SQLite advertisement |

## 3. Filesystem, Durability & Process Isolation

- **Platform & filesystem:** Qualified Linux local filesystem with POSIX `fcntl` lock visibility via `/proc/locks` (`lockLiveness: 'procfs'`). Hard-linked database files (`nlink !== 1`) and `:memory:` paths are refused for durable storage.
- **Database placement:** One database file per module per local host storage instance, strictly outside observed worktrees and Git directories. Module ownership is persisted in `cm_meta` (`sqlite_module_id`) and verified on every reopen.
- **Effective PRAGMAs (verified by read-back on every open):**
  - `PRAGMA busy_timeout = 0`
  - `PRAGMA locking_mode = EXCLUSIVE`
  - `PRAGMA journal_mode = WAL`
  - `PRAGMA synchronous = FULL`
  - `PRAGMA temp_store = MEMORY` (enforced by `openSqliteEngine` before bootstrap/migrations so temp B-trees/sorts never spill local plaintext)
  - `PRAGMA secure_delete = ON` (enforced by `openSqliteEngine` before bootstrap/migrations, and by `SqlitePurgeStore` at disposal, so freed pages are zeroed immediately)
- `journal_mode=MEMORY` and `synchronous=OFF` are forbidden at all times, including bootstrap.

## 4. Inter-Process Single Coordinated Writer (L6b m13)

- Each SQLite store opens an isolated owner child process (`packages/cluster-mesh/src/storage/sqlite/connection.ts`, `owner-source.ts`) holding SQLite's POSIX `EXCLUSIVE` lock.
- Before and inside every mutating transaction, `assertOwnership()` verifies:
  1. Store inode/device/link-count identity (`statSync`)
  2. Kernel POSIX write lock liveness via `/proc/locks` (read-only procfs check without touching the DB fd)
  3. Monotonic `storageEpoch` and `instanceId` in `cm_ownership`
- When a database file is empty, a short-lived Linux abstract Unix socket keyed by device and inode elects one process to enable WAL. This prevents simultaneous shared-lock upgrades from refusing both initializers in the same network namespace. The socket leaves no filesystem entry. SQLite retains responsibility for writer exclusion across namespaces and after initialization.
- Two processes racing or contending on the same module database cannot both hold the writer: the loser fails explicitly with `CanonicalOwnershipError('instance-busy')`, leaving zero partial writes or corruption. Handover after clean close or `SIGKILL` advances `storageEpoch` monotonically.

## 5. Durably Advertised `local-live` Profiles

When `createSqliteKernel` is opened with `durable: { journal: true, fences: true, generations: true, lifecycle: true }`, SQLite durably advertises all five `local-live` profiles (plus `leased-snapshots-v1`, `visibility-barriers-v1`, `purge-jobs-v1`):

1. `atomic-units-v1`
2. `scope-outbox-v1` (S1b)
3. `generations-v1` (S2g, ratified K5b-2 exact claim)
4. `leased-snapshots-v2` (S2g, ratified K5b-2 exact claim)
5. `fenced-writers-v1` (S1b)

## 6. Verification Gate Matrix

All suites run via Docker (`node:24-bookworm-slim`, zero Python, zero skips):

- **K5 / K5b kernel & SQLite full corpus:** `tests/storage/kernel.spec.ts`, `tests/storage/sqlite-k5b2-corpus.spec.ts`
- **S1b durable journal & writer fences:** `tests/storage/sqlite-journal.spec.ts`, `tests/storage/sqlite-fences.spec.ts`
- **S2g durable generations, leased pins v1/v2, engine predicate & scheduler:** `tests/storage/sqlite-generations.spec.ts`, `tests/storage/sqlite-scheduler.spec.ts`
- **S3 barriers, physical disposal, m12 compaction, migrations & crash windows + inter-process exclusivity:** `tests/storage/sqlite-lifecycle.spec.ts`, `tests/storage/sqlite-crashes.spec.ts`
- **L3a-L1 / P1-S / L3a-L2 live adapter (m8 fencing & m12 compaction):** `tests/live-batches.spec.ts`, `tests/live-generation-race.spec.ts`, `tests/live-authority.spec.ts`, `tests/live-pr-mapping.spec.ts`, `tests/live-readers.spec.ts`, `tests/live-private-lifecycle.spec.ts`, `tests/live-transfer.spec.ts`
- **L4b-S content protection on real SQLite (external key-provider seam; no content-decryption key in SQLite; Row 22 L4b-H in `rhanka/h2a`):** `tests/live-content-protection.spec.ts`

## 7. Key Custody Boundary (Engram L4b Ruling)

Disposable per-view generation keys (for private E2/E3/metadata sealing) and local snapshot payload protection keys belong to L4b and remain strictly outside SQLite:

- `@sentropic/cluster-mesh` exposes the `SqlitePrivateKeyProvider` and `ContentProtectionKeyPort` seams with ephemeral in-memory test providers only (`createInMemoryPrivateKeyProvider`, `createInMemoryKeyProtectionPort`).
- No content-decryption key or raw content-key table exists in SQLite or in SQLite backups: the legacy `cm_gen_private_keys` table is dropped by forward asset `003-drop-private-keys` on upgraded databases (asset `001` is immutable and byte-identical to its shipped form), the generations bootstrap never resurrects it, and `createBackup` refuses while it is present instead of asserting `keysIncluded: false` uninspected.
- **Narrowed claim (GL4-FIX1 F7):** a key-adjacent secret does remain in SQLite — the leased-pin HMAC secret `token_secret` in `cm_gen_incarnations` (pre-existing, Row 16). It is a pin/lease authorization secret, not a content key, but backups containing that table are sensitive. Moving it behind the same provider seam is an open Row 16 follow-up; until then the record claims only that no *content-decryption* key is stored.
- Production local key custody and revocation are supplied by **Row 22 (`L4b-H`)** in `rhanka/h2a`. Without an injected provider, private sealing refuses fail-closed (`StorageUnavailableError`); cluster-mesh never fabricates an ephemeral default key.

*Note:* This record qualifies the SQLite storage layer and hardening gate only. Full 100,001-commit + 1,501-commit-PR indicative measurement (Q0) and fixed-threshold numerical qualification (Q) remain separate conductor operations under class D disk floors.

## 8. Scope Amendment — GL4 Files Outside Rows 21/23/24 Allowed Lists (GL4-FIX1 F5, completed by GL4-FIX2 F2)

GL4 grouped rows 21 → 24 (+ row 23 harness) on one branch by conductor order (15 Dec), with no file cap for the grouping; GL4-FIX1 records here, per file, the owning lot a defect returns to under plan/09 line 373. Lower stack PRs are not rebased in GL4-FIX1: the conductor restacks, and the seam removal plus forward `003` asset must land in GL2 (the lot that introduced the in-DB key table, Row 16) or be merged only inside this ordered stack — GL2/GL3 must not reach `main` without them. GL4-FIX2 F2 adds the three test files the GL4 diff also touches, so the amendment covers all 13 out-of-scope files (10 source/asset/packaging + 3 tests).

| File | Owning lot | Why GL4 touches it | Rollback |
|---|---|---|---|
| `src/storage/sqlite/engine.ts` | S3 (row 17) engine surface | Row 24 gate cases (engine predicate, procfs exclusivity) are exported here; F9 pragmas must precede bootstrap | Revert GL4 engine hunks with their row-24 tests |
| `src/storage/sqlite/fences.ts`, `journal.ts` | S1b (row 15) | Atomic single-transaction bootstrap (row 24 K5b-2 corpus timing, zero timeouts raised) | Revert bootstrap hunks to owning lot |
| `src/storage/sqlite/generations.ts` | S2g (row 16) | External key-provider seam is row 21's dependency surface; F1/F2/F8 hardening | Revert seam hunks to row 16 lot |
| `assets/storage/sqlite/001-generations.sql` | S2g (row 16) | **Restored byte-identical by F2 — no longer in the GL4 diff** | n/a |
| `assets/storage/sqlite/003-drop-private-keys.sql`, `manifest.json` | S3 (row 17, manifest owner) | F2 forward migration dropping the legacy raw-key table | Drop asset 003 + manifest entry (001 checksum already shipped) |
| `src/live/adapter.ts` | L3a-L1 (row 18) | Membership/relationship reads moved to indexed published entries; GL3-on-GL2 defect blocked rows 21/24 gates | Revert to row 18 lot with its regression case |
| `src/live/private-lifecycle.ts` | L3a-L2 (row 20) | Row 21 blind-indexed derived search necessarily lives here (not in `protected-payload.ts` alone); F3/F6 | Split blind-index hunks to row 21 lot on restack |
| `src/live/index.ts` | L3a-L1 (row 18) | Mechanical re-exports of row 21 additions from `protected-payload.ts`/`private-lifecycle.ts` | Revert export lines with their sources |
| `CHANGELOG.md` | Companion to the common files | Release record for the 0.30.22 common-file bump (`package.json`, `package-lock.json`) | Revert with the version bump |
| `tests/packaging/fixtures/selected/package.json`, `package-lock.json` | Companion to the common files | Mechanical tarball-name alignment with the 0.30.22 bump | Revert with the version bump |
| `tests/live-authority.spec.ts` | L3a-L1 (row 18) | F1: the live-authority fence cases must inject the explicit key provider now that no default is fabricated; the file is outside row 21's Allowed list | Revert with the row 18 lot (test-only, provider injection) |
| `tests/live-private-lifecycle.spec.ts` | L3a-L2 (row 20) | F3/F6: red cases for the GL3 derived-index upgrade and the closed diagnostic codes, plus the F1 provider injection; outside row 21's Allowed list | Revert with the row 20 lot; the F3/F6 cases move to row 21 with their source hunks |
| `tests/storage/sqlite-k5b2-corpus.spec.ts` | S2g (row 16) | F1/F8: kernel corpus cases set `observationFrontier` and inject the explicit key provider instead of relying on a fabricated default | Revert with the row 16 lot (test-only) |

Rows 15–17 file ownership above is recorded here for the conductor's plan/09 amendment; this repository record does not itself amend the engram plan.

### Restack and plan/09 amendment owed by the conductor (GL4-FIX2 F2)

GL4-FIX2 does not rebase lower stack PRs. The conductor applies this record's owning-lot mapping as follows:

1. Into **GL2** (Row 16 lot that shipped `cm_gen_private_keys`): the key-provider seam hunks of `src/storage/sqlite/generations.ts` (including the bootstrap drop of the legacy table), forward asset `assets/storage/sqlite/003-drop-private-keys.sql` with its `manifest.json` entry, and the `tests/storage/sqlite-k5b2-corpus.spec.ts` provider/`observationFrontier` fixtures that depend on them.
2. Into **GL3**: `src/live/adapter.ts` and `src/live/index.ts` (row 18), `src/live/private-lifecycle.ts` F3/F6 hunks with `tests/live-private-lifecycle.spec.ts`, and `tests/live-authority.spec.ts`.
3. Into the **row 17 S3 surface**: `src/storage/sqlite/engine.ts`, `src/storage/sqlite/fences.ts`, `src/storage/sqlite/journal.ts`, and the `manifest.json` ownership entry.
4. **`plan/09` line 373 amendment** (engram plan, not this repository): record rows 15–17 file ownership for the files above, record `L3a-L1` for `tests/live-authority.spec.ts` and `src/live/adapter.ts`/`src/live/index.ts`, `L3a-L2` for `tests/live-private-lifecycle.spec.ts` and the `private-lifecycle.ts` blind-index/F3/F6 hunks, and `S2g` for `tests/storage/sqlite-k5b2-corpus.spec.ts`.
5. Until that restack lands, GL2 and GL3 reach `main` only inside this ordered stack, never alone.
