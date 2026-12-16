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
- **L4b-S content protection on real SQLite (external key-provider seam; zero SQLite key store; Row 22 L4b-H in `rhanka/h2a`):** `tests/live-content-protection.spec.ts`

## 7. Key Custody Boundary (Engram L4b Ruling)

Disposable per-view generation keys (for private E2/E3/metadata sealing) and local snapshot payload protection keys belong to L4b and remain strictly outside SQLite:

- `@sentropic/cluster-mesh` exposes the `SqlitePrivateKeyProvider` and `ContentProtectionKeyPort` seams with ephemeral in-memory test providers only (`createInMemoryPrivateKeyProvider`, `createInMemoryKeyProtectionPort`).
- No key store or raw key table (no `cm_gen_private_keys`) exists in SQLite or in SQLite backups.
- Production local key custody and revocation are supplied by **Row 22 (`L4b-H`)** in `rhanka/h2a`.

*Note:* This record qualifies the SQLite storage layer and hardening gate only. Full 100,001-commit + 1,501-commit-PR indicative measurement (Q0) and fixed-threshold numerical qualification (Q) remain separate conductor operations under class D disk floors.
