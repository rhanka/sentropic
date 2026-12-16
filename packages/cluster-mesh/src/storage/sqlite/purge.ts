// Row 17 (S3) — Durable SQLite physical disposal (secure_delete + WAL truncate +
// VACUUM + temp-file scrubbing) and L6b m12 terminal progress compaction with
// retained durable idempotence receipts (SPEC_L3A §§10.3-10.4, 14.1, 16.1).

import { randomUUID } from 'node:crypto';
import { existsSync, openSync, closeSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { backendScopeKey, type BackendChainRecord } from '../backend.js';
import { IndexedHistory } from '../indexed-history.js';
import type { QualifiedAuthorityCommitContext, StorageScope } from '../contracts.js';
import { StorageIdempotencyConflictError, StorageInvalidCommandError } from '../errors.js';
import { CanonicalOwnershipError } from '../instance-ownership.js';
import type { SqliteStateBackend } from './backend.js';
import type { SqliteBarrierStore } from './barriers.js';
import type { SqliteEngine } from './engine.js';
import type { SqliteGenerationBackend } from './generations.js';
import type { SqliteJournalStore } from './journal.js';
import type { SqliteWriterScheduler } from './scheduler.js';

export type SqlitePurgeJobState = 'pending' | 'held' | 'complete' | 'failed';
export type SqlitePayloadDisposition = 'pending' | 'erased' | 'held' | 'failed';

export interface SqlitePurgeJobRow {
  readonly intentId: string;
  readonly target: string;
  readonly privacy: 'committed' | 'private';
  readonly state: SqlitePurgeJobState;
  readonly outcomeId: string | null;
  readonly payloadDisposition: SqlitePayloadDisposition;
  readonly authorizedBy?: string | null;
  readonly createdAt: string;
  readonly completedAt: string | null;
}

export interface ExecutePhysicalDisposalInput {
  readonly scope: StorageScope;
  readonly intentId: string;
  readonly moduleId: string;
  readonly storeIncarnation: string;
  readonly targetViews: readonly string[];
  readonly targetChains: readonly string[];
  readonly privacy: 'committed' | 'private';
  readonly mandatoryOnly?: boolean;
  readonly generations?: SqliteGenerationBackend;
  readonly backend: SqliteStateBackend;
  readonly ctx: QualifiedAuthorityCommitContext;
}

export interface DurableIdempotenceReceipt {
  readonly operationKey: string;
  readonly inputDigest: string;
  readonly resultReceipt: string;
  readonly recordedAt: string;
}

export interface RecordProgressInput {
  readonly operationKey: string;
  readonly status: 'pending' | 'in_progress' | 'terminal';
  readonly cursor: string;
  readonly idempotencyReceipt?: {
    readonly operationKey: string;
    readonly inputDigest: string;
    readonly resultReceipt: string;
  };
}

export interface DurableProgressEntry {
  readonly operationKey: string;
  readonly seq: number;
  readonly status: 'pending' | 'in_progress' | 'terminal';
  readonly cursor: string;
  readonly updatedAt: string;
}

export interface CompactionResult {
  readonly removedTerminal: number;
  readonly retainedTerminal: number;
  readonly retainedActive: number;
  readonly retainedReceipts: number;
}

const isBusyError = (error: unknown): boolean => /busy|locked/i.test((error as Error)?.message ?? '');

const checkName = (value: string, what: string): void => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) {
    throw new StorageInvalidCommandError(`invalid ${what}`);
  }
};

const scrubAndUnlink = (filePath: string): void => {
  if (!existsSync(filePath)) return;
  try {
    const stat = statSync(filePath);
    if (stat.isFile() && stat.size > 0) {
      const fd = openSync(filePath, 'r+');
      try {
        const chunk = Buffer.alloc(Math.min(stat.size, 65_536), 0);
        let remaining = stat.size;
        let position = 0;
        while (remaining > 0) {
          const toWrite = Math.min(remaining, chunk.length);
          writeSync(fd, chunk, 0, toWrite, position);
          position += toWrite;
          remaining -= toWrite;
        }
      } finally {
        closeSync(fd);
      }
    }
    unlinkSync(filePath);
  } catch {
    try {
      unlinkSync(filePath);
    } catch {
      /* best effort cleanup */
    }
  }
};

export class SqlitePurgeStore {
  private journal?: SqliteJournalStore;

  constructor(
    private readonly engine: SqliteEngine,
    private readonly barriers: SqliteBarrierStore,
    private readonly clock: () => string = () => new Date().toISOString(),
    private readonly scheduler?: SqliteWriterScheduler,
  ) {}

  setJournalStore(journal: SqliteJournalStore | undefined): void {
    this.journal = journal;
  }

  #withImmediateTx<T>(operation: () => T, inTx = false): T {
    if (inTx) {
      this.engine.assertOwnership();
      const result = operation();
      this.engine.assertOwnership();
      return result;
    }
    const db = this.engine.db;
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (!isBusyError(error)) throw error;
      throw new CanonicalOwnershipError('instance-busy', `SQLite purge tx could not start: ${(error as Error).message}`);
    }
    try {
      this.engine.assertOwnership();
      const result = operation();
      this.engine.assertOwnership();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* already rolled back */
      }
      throw error;
    }
  }

  #isHeld(scope: StorageScope, target: string): boolean {
    const scopeKey = backendScopeKey(scope);
    const ancestors = this.barriers.ancestryOf(scope, target);
    const check = this.engine.db.prepare('SELECT 1 AS held FROM cm_purge_holds WHERE scope_key = ? AND target = ?');
    for (const candidate of ancestors) {
      if (check.get(scopeKey, candidate) !== undefined) return true;
    }
    return false;
  }

  setHold(scope: StorageScope, target: string, reason: string | null): void {
    checkName(target, 'hold target');
    if (reason !== null) checkName(reason, 'hold reason');
    const scopeKey = backendScopeKey(scope);
    this.#withImmediateTx(() => {
      if (reason === null) {
        this.engine.db.prepare('DELETE FROM cm_purge_holds WHERE scope_key = ? AND target = ?').run(scopeKey, target);
      } else {
        this.engine.db
          .prepare(
            `INSERT INTO cm_purge_holds(scope_key, target, reason)
             VALUES(?, ?, ?)
             ON CONFLICT(scope_key, target) DO UPDATE SET reason = excluded.reason`,
          )
          .run(scopeKey, target, reason);
      }
    });
  }

  registerTempFile(scope: StorageScope, filePath: string): void {
    checkName(filePath, 'temp file path');
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    this.#withImmediateTx(() => {
      this.engine.db
        .prepare(
          `INSERT INTO cm_purge_temp_files(scope_key, file_path, registered_at)
           VALUES(?, ?, ?)
           ON CONFLICT(scope_key, file_path) DO UPDATE SET registered_at = excluded.registered_at`,
        )
        .run(scopeKey, filePath, nowIso);
    });
  }

  createPurgeJob(
    scope: StorageScope,
    intentId: string,
    target: string,
    privacy: 'committed' | 'private',
    authorizedBy: string | null = null,
    inTx = false,
  ): SqlitePurgeJobRow {
    checkName(intentId, 'purge intentId');
    checkName(target, 'purge target');
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    return this.#withImmediateTx(() => {
      const existing = this.inspectPurgeJob(scope, intentId);
      if (existing) {
        if (
          existing.target !== target ||
          existing.privacy !== privacy ||
          (authorizedBy !== null && existing.authorizedBy !== null && existing.authorizedBy !== undefined && existing.authorizedBy !== authorizedBy)
        ) {
          throw new StorageIdempotencyConflictError(`purge intent conflict for ${intentId}`);
        }
        return existing;
      }
      this.engine.db
        .prepare(
          `INSERT INTO cm_purge_jobs(
             scope_key, intent_id, target, privacy, state, outcome_id,
             payload_disposition, authorized_by, created_at, completed_at
           ) VALUES(?, ?, ?, ?, 'pending', NULL, 'pending', ?, ?, NULL)`,
        )
        .run(scopeKey, intentId, target, privacy, authorizedBy, nowIso);
      return Object.freeze({
        intentId,
        target,
        privacy,
        state: 'pending',
        outcomeId: null,
        payloadDisposition: 'pending',
        authorizedBy,
        createdAt: nowIso,
        completedAt: null,
      });
    }, inTx);
  }

  inspectPurgeJob(scope: StorageScope, intentId: string): SqlitePurgeJobRow | null {
    this.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const row = this.engine.db
      .prepare(
        `SELECT intent_id AS intentId, target, privacy, state, outcome_id AS outcomeId,
                payload_disposition AS payloadDisposition, authorized_by AS authorizedBy,
                created_at AS createdAt, completed_at AS completedAt
         FROM cm_purge_jobs
         WHERE scope_key = ? AND intent_id = ?`,
      )
      .get(scopeKey, intentId) as SqlitePurgeJobRow | undefined;
    return row ? Object.freeze({ ...row }) : null;
  }

  /** Executes physical disposal for a durable purge job:
   * - Respects holds (marks job 'held' without erasing).
   * - Enables PRAGMA secure_delete = ON.
   * - Purges target views & target ordinary chain payloads.
   * - Scrubs private view names from barriers, coverage edges and purge metadata.
   * - Overwrites and removes registered temporary files.
   * - Runs PRAGMA wal_checkpoint(TRUNCATE) + VACUUM + PRAGMA wal_checkpoint(TRUNCATE)
   *   so zero disposed bytes remain in the database, WAL or SHM. */
  async executePhysicalDisposal(input: ExecutePhysicalDisposalInput): Promise<SqlitePurgeJobRow> {
    const run = async (): Promise<SqlitePurgeJobRow> => this.#executePhysicalDisposalInternal(input);
    return this.scheduler ? this.scheduler.schedule('hot', run) : run();
  }

  async #executePhysicalDisposalInternal(input: ExecutePhysicalDisposalInput): Promise<SqlitePurgeJobRow> {
    this.engine.assertOwnership();
    const scopeKey = backendScopeKey(input.scope);
    const job = this.inspectPurgeJob(input.scope, input.intentId);
    if (!job) throw new StorageInvalidCommandError(`unknown purge intent: ${input.intentId}`);
    if (job.state === 'complete') return job;

    const held =
      this.#isHeld(input.scope, job.target) ||
      input.targetViews.some((v) => this.#isHeld(input.scope, v)) ||
      input.targetChains.some((c) => this.#isHeld(input.scope, c));
    if (held) {
      this.#withImmediateTx(() => {
        this.engine.db
          .prepare("UPDATE cm_purge_jobs SET state = 'held', payload_disposition = 'held' WHERE scope_key = ? AND intent_id = ?")
          .run(scopeKey, input.intentId);
      });
      return this.inspectPurgeJob(input.scope, input.intentId)!;
    }

    // 1. Enable secure_delete so freed pages are zeroed immediately on DELETE
    this.engine.db.exec('PRAGMA secure_delete = ON');

    // 2. Purge target generation views (temporarily suspending barrier check only for
    //    this privileged disposal inside the coordinated single writer)
    if (input.generations && input.targetViews.length > 0) {
      await input.generations.runPrivilegedDisposal(async () => {
        for (const view of input.targetViews) {
          if (input.mandatoryOnly) {
            await input.generations!.disposeGenerationsMandatory(input.ctx, view);
          } else {
            await input.generations!.purgeViewGenerations(input.ctx, view, input.privacy);
          }
        }
      });
    }

    // 3. Physically erase target ordinary chain payloads from scope state & SQLite cm_scopes
    if (input.targetChains.length > 0) {
      const state = input.backend.scopeState(input.scope);
      for (const chainId of input.targetChains) {
        const existing = state.chains.get(chainId);
        if (existing) {
          // Retain minimal allocation/disposed sentinel; erase all payload bytes!
          existing.records = new IndexedHistory<BackendChainRecord>();
          existing.disposed = true;
          existing.head = null;
        }
      }
      input.backend.flushScope(input.scope);
    }

    // 3b. Scrub disposed target payloads from durable resync snapshots
    if (this.journal) {
      const disposedTargets = new Set<string>([...input.targetViews, ...input.targetChains, job.target]);
      this.journal.purgeSnapshotPayloads(input.scope, disposedTargets, false);
    }

    // 4. For private disposal: scrub private view names from barriers, coverage edges & job metadata
    if (input.privacy === 'private') {
      this.barriers.scrubPrivateReferences(input.scope, input.targetViews);
      // Also scrub any registered temp files for this scope
      const tempRows = this.engine.db
        .prepare('SELECT file_path AS filePath FROM cm_purge_temp_files WHERE scope_key = ?')
        .all(scopeKey) as unknown as readonly { filePath: string }[];
      for (const row of tempRows) {
        scrubAndUnlink(row.filePath);
      }
      this.#withImmediateTx(() => {
        this.engine.db.prepare('DELETE FROM cm_purge_temp_files WHERE scope_key = ?').run(scopeKey);
      });
    }

    // 5. Mark job complete with single verified outcome id (redacting private target name)
    const outcomeId = `purge-outcome-${randomUUID()}`;
    const completedAt = this.clock();
    const storedTarget = input.privacy === 'private' ? 'private-purged' : job.target;
    this.#withImmediateTx(() => {
      this.engine.db
        .prepare(
          `UPDATE cm_purge_jobs
           SET target = ?, state = 'complete', outcome_id = ?, payload_disposition = 'erased', completed_at = ?
           WHERE scope_key = ? AND intent_id = ?`,
        )
        .run(storedTarget, outcomeId, completedAt, scopeKey, input.intentId);
    });

    // 6. Physically compact and zero out free pages & WAL frames so zero residual bytes survive on disk
    this.engine.assertOwnership();
    this.engine.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    this.engine.db.exec('VACUUM');
    this.engine.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');

    return this.inspectPurgeJob(input.scope, input.intentId)!;
  }

  // ---- L6b m12: Durable progress tracking + terminal compaction retaining idempotence receipts ----

  recordProgress(
    scope: StorageScope,
    input: RecordProgressInput,
  ): { readonly replayed: boolean; readonly receipt?: DurableIdempotenceReceipt } {
    checkName(input.operationKey, 'operationKey');
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();

    return this.#withImmediateTx(() => {
      if (input.idempotencyReceipt) {
        const rec = input.idempotencyReceipt;
        checkName(rec.operationKey, 'idempotencyReceipt.operationKey');
        const existing = this.engine.db
          .prepare(
            `SELECT operation_key AS operationKey, input_digest AS inputDigest,
                    result_receipt AS resultReceipt, recorded_at AS recordedAt
             FROM cm_idempotence_receipts
             WHERE scope_key = ? AND operation_key = ?`,
          )
          .get(scopeKey, rec.operationKey) as DurableIdempotenceReceipt | undefined;
        if (existing) {
          if (existing.inputDigest !== rec.inputDigest) {
            throw new StorageIdempotencyConflictError(`idempotence receipt digest conflict for ${rec.operationKey}`);
          }
          return { replayed: true, receipt: Object.freeze({ ...existing }) };
        }
        this.engine.db
          .prepare(
            `INSERT INTO cm_idempotence_receipts(scope_key, operation_key, input_digest, result_receipt, recorded_at)
             VALUES(?, ?, ?, ?, ?)`,
          )
          .run(scopeKey, rec.operationKey, rec.inputDigest, rec.resultReceipt, nowIso);
      }

      const maxRow = this.engine.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM cm_progress_entries WHERE scope_key = ?')
        .get(scopeKey) as { maxSeq: number };
      const nextSeq = Number(maxRow.maxSeq) + 1;

      this.engine.db
        .prepare(
          `INSERT INTO cm_progress_entries(scope_key, operation_key, seq, status, cursor, updated_at)
           VALUES(?, ?, ?, ?, ?, ?)
           ON CONFLICT(scope_key, operation_key) DO UPDATE SET
             seq = excluded.seq,
             status = excluded.status,
             cursor = excluded.cursor,
             updated_at = excluded.updated_at`,
        )
        .run(scopeKey, input.operationKey, nextSeq, input.status, input.cursor, nowIso);

      return { replayed: false };
    });
  }

  /** Compacts terminal progress entries down to at most maxRetainedTerminal while
   * keeping ALL pending/in_progress rows and ALL durable idempotence receipts (m12). */
  compactTerminalProgress(
    scope: StorageScope,
    options: { readonly maxRetainedTerminal: number },
  ): CompactionResult {
    if (!Number.isSafeInteger(options.maxRetainedTerminal) || options.maxRetainedTerminal < 0) {
      throw new StorageInvalidCommandError('invalid maxRetainedTerminal bound');
    }
    const scopeKey = backendScopeKey(scope);
    return this.#withImmediateTx(() => {
      const removed = this.engine.db
        .prepare(
          `DELETE FROM cm_progress_entries
           WHERE scope_key = ?
             AND status = 'terminal'
             AND operation_key NOT IN (
               SELECT operation_key FROM cm_progress_entries
               WHERE scope_key = ? AND status = 'terminal'
               ORDER BY seq DESC
               LIMIT ?
             )`,
        )
        .run(scopeKey, scopeKey, options.maxRetainedTerminal) as { changes?: number };

      const stats = this.progressStats(scope);
      return Object.freeze({
        removedTerminal: Number(removed.changes ?? 0),
        retainedTerminal: stats.terminalCount,
        retainedActive: stats.activeCount,
        retainedReceipts: stats.receiptCount,
      });
    });
  }

  listPendingProgress(scope: StorageScope): readonly DurableProgressEntry[] {
    this.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const rows = this.engine.db
      .prepare(
        `SELECT operation_key AS operationKey, seq, status, cursor, updated_at AS updatedAt
         FROM cm_progress_entries
         WHERE scope_key = ? AND status IN ('pending', 'in_progress')
         ORDER BY seq ASC`,
      )
      .all(scopeKey) as unknown as readonly DurableProgressEntry[];
    return Object.freeze(rows.map((r) => Object.freeze({ ...r, seq: Number(r.seq) })));
  }

  findIdempotenceReceipt(scope: StorageScope, operationKey: string): DurableIdempotenceReceipt | null {
    this.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const row = this.engine.db
      .prepare(
        `SELECT operation_key AS operationKey, input_digest AS inputDigest,
                result_receipt AS resultReceipt, recorded_at AS recordedAt
         FROM cm_idempotence_receipts
         WHERE scope_key = ? AND operation_key = ?`,
      )
      .get(scopeKey, operationKey) as DurableIdempotenceReceipt | undefined;
    return row ? Object.freeze({ ...row }) : null;
  }

  progressStats(scope: StorageScope): { readonly terminalCount: number; readonly activeCount: number; readonly receiptCount: number } {
    this.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const terminalCount = Number(
      (
        this.engine.db
          .prepare("SELECT COUNT(*) AS c FROM cm_progress_entries WHERE scope_key = ? AND status = 'terminal'")
          .get(scopeKey) as { c: number }
      ).c,
    );
    const activeCount = Number(
      (
        this.engine.db
          .prepare("SELECT COUNT(*) AS c FROM cm_progress_entries WHERE scope_key = ? AND status IN ('pending', 'in_progress')")
          .get(scopeKey) as { c: number }
      ).c,
    );
    const receiptCount = Number(
      (
        this.engine.db
          .prepare('SELECT COUNT(*) AS c FROM cm_idempotence_receipts WHERE scope_key = ?')
          .get(scopeKey) as { c: number }
      ).c,
    );
    return Object.freeze({ terminalCount, activeCount, receiptCount });
  }
}
