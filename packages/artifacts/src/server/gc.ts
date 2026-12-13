/**
 * L-5c — garbage collection (spec-v8 §9 5c).
 *
 * Blobs stay alive while referenced (per-digest holder sets) or pinned
 * (explicit retention against concurrent GC). Collection deletes only
 * unreferenced, unpinned blobs and reports per-key failures without
 * throwing, so revoked access, pending purge and actual erasure stay
 * distinguishable. Reference updates serialize per digest (in-process
 * mutex); the memory double yields mid-update to simulate store latency so
 * races are genuinely exercised. Collection claims and re-checks each
 * digest under the exclusion shared with reference and pin creation.
 */
import { createKeyMutex } from './ports.js';
import type { CommitExecutor, FinalizeTxClient } from './commit/types.js';
import { blobDigestOfKey, type PublicationBlobStore } from './publication.js';
import { ORPHAN_STAGING_GRACE_MS, ORPHAN_SWEEP_MAX_KEYS, STAGED_FILE_TTL_MAX_MS, STAGED_FILE_TTL_MS,
  stagingKey, stagingPrefix, type StagingStore, type UploadSessionStore } from './uploads.js';
import type { ArtifactsMetrics } from './metrics.js';
import type { UploadPageStore } from './upload-page.js';

export interface RefcountStore {
  addRef(digest: string, holder: string): Promise<void>;
  releaseRef(digest: string, holder: string): Promise<void>;
  pin(digest: string, reason: string): Promise<void>;
  unpin(digest: string, reason: string): Promise<void>;
  count(digest: string): Promise<number>;
  isPinned(digest: string): Promise<boolean>;
}

/** In-memory RefcountStore double (yields mid-update to expose races). */
export function createMemoryRefcountStore(): RefcountStore {
  const holders = new Map<string, Set<string>>();
  const pins = new Map<string, Set<string>>();
  const mutex = createKeyMutex();
  return {
    async addRef(digest: string, holder: string): Promise<void> {
      await mutex.runSerialized(digest, async () => {
        const set = holders.get(digest) ?? new Set<string>();
        await Promise.resolve();
        set.add(holder);
        holders.set(digest, set);
      });
    },
    async releaseRef(digest: string, holder: string): Promise<void> {
      await mutex.runSerialized(digest, async () => {
        const set = holders.get(digest);
        await Promise.resolve();
        if (set === undefined || !set.has(holder)) {
          throw new Error(`refcount not held: ${digest} by ${holder}`);
        }
        set.delete(holder);
      });
    },
    async pin(digest: string, reason: string): Promise<void> {
      const set = pins.get(digest) ?? new Set<string>();
      if (set.has(reason)) throw new Error(`duplicate pin: ${digest} (${reason})`);
      set.add(reason);
      pins.set(digest, set);
    },
    async unpin(digest: string, reason: string): Promise<void> {
      const set = pins.get(digest);
      if (set === undefined || !set.has(reason)) {
        throw new Error(`not pinned: ${digest} (${reason})`);
      }
      set.delete(reason);
    },
    async count(digest: string): Promise<number> {
      return holders.get(digest)?.size ?? 0;
    },
    async isPinned(digest: string): Promise<boolean> {
      return (pins.get(digest)?.size ?? 0) !== 0;
    },
  };
}

export interface GcReport {
  deleted: string[];
  retained: string[];
  failures: { key: string; error: string }[];
}

export interface GcService {
  collect(
    blobs: PublicationBlobStore,
    prefix: string,
    claims: DeletionClaimStore,
    transaction?: FinalizeTxClient,
  ): Promise<GcReport>;
}

/**
 * Durable exclusive deletion claims (spec r2 A4/A6). Purge claims a digest
 * before dereferencing it; reference creation MUST check the claim and
 * refuse new references to claimed digests; erasure acknowledges the claim.
 */
export interface DeletionClaimStore {
  /** Share this exclusion across claims, reference/pin creation and erasure. */
  withDigestLock<T>(digest: string, action: (locked: DeletionClaimAccess) => Promise<T>): Promise<T>;
  /** Exclusive claim; throws when the digest is already claimed. */
  claim(digest: string, holder: string, blobKey?: string): Promise<void>;
  /** Bounded recovery independent of the physical object listing. */
  listPendingKeys?(prefix: string, limit: number): Promise<string[]>;
  /** Release the claim after the blob is gone (or the purge aborts). */
  releaseClaim(digest: string): Promise<void>;
  isClaimed(digest: string): Promise<boolean>;
}

type DeletionClaimAccess = Pick<DeletionClaimStore, 'claim' | 'releaseClaim' | 'isClaimed'> & {
  /**
   * E3 — reference reads and unpin on the SAME transaction that holds the
   * lock. A caller that used a shared pool here would need a second
   * connection while the lock holds the first (pool self-deadlock); a host
   * that can provide it must, and `withDigestLock` callers prefer it.
   */
  readonly refs?: RefcountStore;
};

export interface DeletionClaimRecord {
  readonly claimId: string;
  readonly digest: string;
  readonly holder: string;
  readonly state: 'pending' | 'done';
}
export interface InspectableDeletionClaimStore extends DeletionClaimStore {
  listClaims(): Promise<DeletionClaimRecord[]>;
}

/** GC keeps the advisory lock's transaction open through deletion and claim completion. */
export function createPostgresGcService(
  executor: CommitExecutor,
  refsForTransaction: (client: FinalizeTxClient) => RefcountStore,
): { collect(blobs: PublicationBlobStore, prefix: string): Promise<GcReport> } {
  return {
    async collect(blobs, prefix) {
      const client = await executor.beginFinalization();
      let failure: unknown;
      try {
        const refs = refsForTransaction(client);
        const claims = createPostgresDeletionClaimStore(client);
        const report = await createGcService(refs).collect(blobs, prefix, claims, client);
        await client.commit();
        return report;
      } catch (error) {
        failure = error;
        try { await client.rollback(); } catch (rollbackError) { failure = rollbackError; }
        throw error;
      } finally { client.release(failure); }
    },
  };
}

/**
 * Short preparation transactions; no leased connection spans blob I/O.
 *
 * E3 — the lock's action receives the reference store over the same
 * transaction, so a digest re-check and unpin never lease a second pooled
 * connection while the claim holds one.
 */
export function createPostgresExecutorDeletionClaimStore(executor: CommitExecutor,
  refsForTransaction: (client: FinalizeTxClient) => RefcountStore): DeletionClaimStore {
  const run = async <T>(action: (claims: DeletionClaimStore) => Promise<T>): Promise<T> => {
    const client = await executor.beginFinalization();
    let failure: unknown;
    try {
      const result = await action(createPostgresDeletionClaimStore(client, refsForTransaction(client)));
      await client.commit();
      return result;
    } catch (error) {
      failure = error;
      try { await client.rollback(); } catch (rollbackError) { failure = rollbackError; }
      throw error;
    } finally { client.release(failure); }
  };
  return {
    withDigestLock: (digest, action) => run((claims) => claims.withDigestLock(digest, action)),
    claim: (digest, holder, blobKey) => run((claims) => claims.claim(digest, holder, blobKey)),
    releaseClaim: (digest) => run((claims) => claims.releaseClaim(digest)),
    isClaimed: (digest) => run((claims) => claims.isClaimed(digest)),
  };
}

/** Short preparation transactions; no leased connection spans blob I/O. */
export function createPostgresClaimGuardedRefs(refs: RefcountStore, executor: CommitExecutor): RefcountStore {
  const insert = async (digest: string, holder: string, sql: string) => {
    const client = await executor.beginFinalization();
    try {
      await createPostgresDeletionClaimStore(client).withDigestLock(digest, async (claims) => {
        if (await claims.isClaimed(digest)) throw new Error(`blob scheduled for deletion: ${digest}`);
        await client.query(sql, [digest, holder]);
      });
      await client.commit();
    } catch (error) { await client.rollback(); throw error; }
    finally { client.release(); }
  };
  return { ...refs,
    addRef: (digest, holder) => insert(digest, holder,
      'INSERT INTO artifacts.blob_ref_holders (digest, holder) VALUES ($1, $2) ON CONFLICT DO NOTHING'),
    pin: (digest, reason) => insert(digest, reason,
      'INSERT INTO artifacts.blob_pins (digest, reason) VALUES ($1, $2)'),
  };
}

/** Transaction-scoped claims; callers commit the claim before external deletion. */
export function createPostgresDeletionClaimStore(client: FinalizeTxClient,
  refs?: RefcountStore): InspectableDeletionClaimStore {
  const predicate = `kind = 'delete-blob' AND state = 'pending'
    AND payload->>'deletionClaim' = 'true' AND payload->>'digest' = $1`;
  const access: DeletionClaimAccess = {
    ...(refs === undefined ? {} : { refs }),
    async isClaimed(digest) {
      const { rows } = await client.query<{ present: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM artifacts.object_intents WHERE ${predicate}) AS present`, [digest]);
      return rows[0]?.present === true;
    },
    async claim(digest, holder, blobKey) {
      if (await access.isClaimed(digest)) throw new Error(`deletion already claimed: ${digest}`);
      await client.query(`INSERT INTO artifacts.object_intents (id, kind, payload)
        VALUES ($1, 'delete-blob', $2::jsonb)`,
      [crypto.randomUUID(), JSON.stringify({ deletionClaim: true, digest, holder, blobKey })]);
    },
    async releaseClaim(digest) {
      const { rowCount } = await client.query(
        `UPDATE artifacts.object_intents SET state = 'done', updated_at = now() WHERE ${predicate}`, [digest]);
      if (rowCount === 0) throw new Error(`deletion not claimed: ${digest}`);
    },
  };
  const withDigestLock: DeletionClaimStore['withDigestLock'] = async (digest, action) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`artifacts-blob:${digest}`]);
    // Always acquire the digest lock before locking a reservation row.
    // Re-check pending state here and persist retry rotation under that lock.
    await client.query(`UPDATE artifacts.object_intents SET updated_at = clock_timestamp()
      WHERE ${predicate}`, [digest]);
    return action(access);
  };
  return { ...access, withDigestLock,
    async listPendingKeys(prefix, limit) {
      // Enumeration must not lock rows: physical listing can reach the same keys.
      const { rows } = await client.query<{ key: string }>(
        `SELECT payload->>'blobKey' AS key FROM artifacts.object_intents
         WHERE kind = 'delete-blob' AND state = 'pending' AND payload->>'deletionClaim' = 'true'
         AND starts_with(payload->>'blobKey', $1)
         ORDER BY updated_at, id LIMIT $2`, [prefix, limit]);
      return rows.map(row => row.key);
    },
    async listClaims() {
      const { rows } = await client.query<{ id: string; state: 'pending' | 'done'; digest: string; holder: string }>(
        `SELECT id, state, payload->>'digest' AS digest, payload->>'holder' AS holder
         FROM artifacts.object_intents WHERE kind = 'delete-blob'
         AND payload->>'deletionClaim' = 'true' ORDER BY created_at, id`, []);
      return rows.map((row) => ({ claimId: row.id, digest: row.digest, holder: row.holder, state: row.state }));
    },
    claim: (digest, holder, blobKey) => withDigestLock(digest, (locked) => locked.claim(digest, holder, blobKey)),
    releaseClaim: (digest) => withDigestLock(digest, (locked) => locked.releaseClaim(digest)) };
}

export function createMemoryDeletionClaimStore(refs?: RefcountStore): InspectableDeletionClaimStore {
  const holders = new Map<string, string>();
  const history: Array<DeletionClaimRecord & { state: 'pending' | 'done' }> = [];
  const mutex = createKeyMutex();
  const access: DeletionClaimAccess = {
    ...(refs === undefined ? {} : { refs }),
    async claim(digest: string, holder: string): Promise<void> {
      if (holders.has(digest)) throw new Error(`deletion already claimed: ${digest}`);
      holders.set(digest, holder);
      history.push({ claimId: crypto.randomUUID(), digest, holder, state: 'pending' });
    },
    async releaseClaim(digest: string): Promise<void> {
      if (!holders.has(digest)) throw new Error(`deletion not claimed: ${digest}`);
      holders.delete(digest);
      const claim = history.find((entry) => entry.digest === digest && entry.state === 'pending');
      if (claim !== undefined) claim.state = 'done';
    },
    async isClaimed(digest: string): Promise<boolean> {
      return holders.has(digest);
    },
  };
  return {
    ...access,
    listClaims: async () => structuredClone(history),
    claim: (digest, holder) => mutex.runSerialized(digest, () => access.claim(digest, holder)),
    releaseClaim: (digest) => mutex.runSerialized(digest, () => access.releaseClaim(digest)),
    withDigestLock: (digest, action) => mutex.runSerialized(digest, () => action(access)),
  };
}

/**
 * A RefcountStore that refuses new references to claimed digests. Purge
 * claims first, so racing publications cannot pin a blob scheduled for
 * deletion; already-held references still protect the blob in collect.
 */
export function createClaimGuardedRefs(
  refs: RefcountStore,
  claims: DeletionClaimStore,
): RefcountStore {
  return {
    addRef: async (digest: string, holder: string): Promise<void> => {
      await claims.withDigestLock(digest, async (locked) => {
        if (await locked.isClaimed(digest)) throw new Error(`blob scheduled for deletion: ${digest}`);
        await refs.addRef(digest, holder);
      });
    },
    releaseRef: (digest: string, holder: string): Promise<void> =>
      refs.releaseRef(digest, holder),
    count: (digest: string): Promise<number> => refs.count(digest),
    isPinned: (digest: string): Promise<boolean> => refs.isPinned(digest),
    pin: (digest: string, holder: string): Promise<void> => claims.withDigestLock(digest, async (locked) => {
      if (await locked.isClaimed(digest)) throw new Error(`blob scheduled for deletion: ${digest}`);
      await refs.pin(digest, holder);
    }),
    unpin: (digest: string, holder: string): Promise<void> => refs.unpin(digest, holder),
  };
}

/** Create a GC service over an injected refcount store (no driver imports). */
export function createGcService(refs: RefcountStore): GcService {
  return {
    async collect(
      blobs: PublicationBlobStore,
      prefix: string,
      claims: DeletionClaimStore,
      transaction?: FinalizeTxClient,
    ): Promise<GcReport> {
      const report: GcReport = { deleted: [], retained: [], failures: [] };
      const pending = await claims.listPendingKeys?.(prefix, 100) ?? [];
      const candidates: { key: string; digest: string }[] = [];
      for (const key of new Set([...pending, ...await blobs.listKeys(prefix)])) {
        try {
          candidates.push({ key, digest: blobDigestOfKey(key) });
        } catch {
          report.retained.push(key);
        }
      }
      // Transactional digest locks survive each deletion: order the entire union,
      // independent of reservation priority, physical listing order and scope.
      candidates.sort((a, b) => a.digest < b.digest ? -1 : a.digest > b.digest ? 1 : 0);
      for (const { key, digest } of candidates) {
        if ((await refs.count(digest)) !== 0 || (await refs.isPinned(digest))) {
          report.retained.push(key);
          continue;
        }
        try {
          await claims.withDigestLock(digest, async (locked) => {
            const alreadyClaimed = await locked.isClaimed(digest);
            if (!alreadyClaimed) await locked.claim(digest, 'gc', key);
            let deleted = false;
            let deleting = false;
            try {
              if ((await refs.count(digest)) !== 0 || (await refs.isPinned(digest))) {
                report.retained.push(key);
                return;
              }
              deleting = true;
              // Retry a lost DELETE response even when neither placement has bytes left.
              if (!alreadyClaimed || (await blobs.listKeys(key)).includes(key)) {
                await blobs.deleteBlob(key, transaction);
              }
              deleted = true;
              report.deleted.push(key);
            } finally {
              // Failed erasure keeps durable debt for the next collection.
              if (deleted || (!alreadyClaimed && !deleting)) await locked.releaseClaim(digest);
            }
          });
        } catch (error) {
          report.failures.push({ key, error: String(error) });
        }
      }
      return report;
    },
  };
}

// ---------------------------------------------------------------------------
// Files parity LOT 1 — staging sweeper (review finding 2: gc.ts had no
// staging sweeper; migration 0007 adds uploads.expires_at and this enforces
// it). Sessions still open past expires_at are expired: their staging object
// is deleted and the ledger row moves to 'expired'. Per-session failures are
// reported without throwing, exactly like blob collection, so one bad key
// never blocks the sweep. Hosts schedule sweep() alongside collect().
// ---------------------------------------------------------------------------

export interface UploadSweepReport {
  expired: string[];
  deletedKeys: string[];
  failures: { uploadId: string; error: string }[];
  /** LOT 2 §D.1: staged rows past the staged-file TTL (deleted + unpinned). */
  stagedExpired: string[];
  /** LOT 2 §D.1: digests whose consumed upload pin the sweeper released. */
  unpinned: string[];
  /** LOT 2 §D.1: orphan staging keys deleted past the grace (bounded per run). */
  orphanKeys: string[];
  /** LOT 2 §A.3: page rows past expires_at (flipped to expired, kept for audit). */
  pagesExpired: string[];
}

export interface UploadSweeper {
  sweep(now?: Date, options?: { scopes?: string[] }): Promise<UploadSweepReport>;
}

/**
 * Create the enforced staging sweeper over the injected session/staging
 * ports. LOT 2 adds staged-file TTL, orphan staging keys, page expiry and
 * sweep summaries; refs/pages/metrics are optional (absent ⇒ the pass that
 * needs them is skipped, except summaries which simply have no sink).
 */
export function createUploadSweeper(deps: {
  sessions: UploadSessionStore;
  staging: Pick<StagingStore, 'delete' | 'listKeys'> & Pick<StagingStore, 'listEntries'>;
  refs?: RefcountStore;
  pages?: UploadPageStore;
  metrics?: ArtifactsMetrics;
}, options?: { now?: () => Date; stagedFileTtlMs?: number; orphanGraceMs?: number;
  orphanKeyLimit?: number }): UploadSweeper {
  const stagedFileTtlMs = options?.stagedFileTtlMs ?? STAGED_FILE_TTL_MS;
  const orphanGraceMs = options?.orphanGraceMs ?? ORPHAN_STAGING_GRACE_MS;
  const orphanKeyLimit = options?.orphanKeyLimit ?? ORPHAN_SWEEP_MAX_KEYS;
  if (!Number.isSafeInteger(stagedFileTtlMs) || stagedFileTtlMs < 1 ||
    stagedFileTtlMs > STAGED_FILE_TTL_MAX_MS) {
    throw new Error('invalid staged file TTL');
  }
  const emitSummary = (name: string, value: number): void => {
    if (deps.metrics !== undefined) deps.metrics.emit({ name, value });
  };
  return {
    async sweep(at = options?.now?.() ?? new Date(), sweepOptions?: { scopes?: string[] }) {
      const report: UploadSweepReport = { expired: [], deletedKeys: [], failures: [],
        stagedExpired: [], unpinned: [], orphanKeys: [], pagesExpired: [] };
      for (const session of await deps.sessions.listExpiredOpen(at)) {
        const key = stagingKey(session.storageScopeId, session.uploadId);
        try {
          await deps.staging.delete(key);
          await deps.sessions.markExpired(session.uploadId);
          report.expired.push(session.uploadId);
          report.deletedKeys.push(key);
        } catch (error) {
          report.failures.push({ uploadId: session.uploadId, error: String(error) });
        }
      }
      // Pass 2: staged files past the TTL. Unpin first, then delete the row;
      // an unpin failure keeps the row for the next run and is reported.
      for (const record of await deps.sessions.listExpiredStaged(at, stagedFileTtlMs)) {
        try {
          if (deps.refs !== undefined) {
            await deps.refs.unpin(record.digest, `upload:${record.uploadId}`);
            report.unpinned.push(record.digest);
          }
          await deps.sessions.deleteStagedFile(record.uploadId);
          report.stagedExpired.push(record.uploadId);
        } catch (error) {
          report.failures.push({ uploadId: record.uploadId, error: String(error) });
        }
      }
      emitSummary('staged_files_expired', report.stagedExpired.length);
      // Pass 3: orphan staging keys (no session row in open|committed) past
      // the grace, bounded per run. Stores without listEntries skip the pass.
      if (deps.staging.listEntries !== undefined && sweepOptions?.scopes !== undefined) {
        let remaining = orphanKeyLimit;
        for (const scope of sweepOptions.scopes) {
          if (remaining <= 0) break;
          const entries = await deps.staging.listEntries(stagingPrefix(scope));
          for (const entry of entries) {
            if (remaining <= 0) break;
            const uploadId = entry.key.slice(entry.key.lastIndexOf('/') + 1);
            const session = await deps.sessions.get(uploadId);
            if (session !== undefined && (session.state === 'open' || session.state === 'committed')) {
              continue;
            }
            if (new Date(entry.lastModified).getTime() + orphanGraceMs > at.getTime()) continue;
            try {
              await deps.staging.delete(entry.key);
              report.orphanKeys.push(entry.key);
              remaining -= 1;
            } catch (error) {
              report.failures.push({ uploadId, error: String(error) });
            }
          }
        }
      }
      emitSummary('staging_orphans_deleted', report.orphanKeys.length);
      // Pass 4: browser pages past expires_at (rows kept for audit).
      if (deps.pages !== undefined) {
        for (const row of await deps.pages.listExpiredPages(at)) {
          try {
            await deps.pages.markExpired(row.pageSessionId);
            report.pagesExpired.push(row.pageSessionId);
          } catch (error) {
            report.failures.push({ uploadId: row.pageSessionId, error: String(error) });
          }
        }
      }
      emitSummary('upload_pages_expired', report.pagesExpired.length);
      return report;
    },
  };
}
