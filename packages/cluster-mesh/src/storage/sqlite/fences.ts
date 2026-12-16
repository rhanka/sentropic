// Row 15 (S1b) — Durable writer fences on SQLite (SPEC_L3A §§13.4, 14.1, 17.1).
// Every lane persists owner, epoch, store incarnation and optional lease expiry
// in cm_writer_fences. Coordinated mutations verify the durable fence before
// waiting, again after lock wait, and inside BEGIN IMMEDIATE before COMMIT.

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { backendScopeKey } from '../backend.js';
import { isIsoDateString, validateWriterFence, type StorageScope, type WriterFence } from '../contracts.js';
import { StorageDeniedError, StorageInvalidCommandError } from '../errors.js';
import { CanonicalOwnershipError } from '../instance-ownership.js';
import type { SqliteEngine } from './engine.js';
import type { SqliteWriterScheduler } from './scheduler.js';

export interface DurableWriterFenceRow {
  readonly scopeKey: string;
  readonly fenceId: string;
  readonly ownerId: string;
  readonly epoch: string;
  readonly incarnation: string;
  readonly expiresAt: string | null;
  readonly updatedAt: string;
}

export interface DurableJournalFence extends WriterFence {
  readonly incarnation: string;
  readonly ownerId: string;
  readonly expiresAt: string | null;
}

const isBusyError = (error: unknown): boolean =>
  /busy|locked|cannot start a transaction within a transaction/i.test((error as Error)?.message ?? '');

export class SqliteFenceStore {
  private readonly scopeQueues = new Map<string, Promise<void>>();
  private readonly txContext = new AsyncLocalStorage<{ savepointSeq: number }>();

  constructor(
    private readonly engine: SqliteEngine,
    private readonly clock: () => string = () => new Date().toISOString(),
    private readonly scheduler?: SqliteWriterScheduler,
  ) {
    this.#ensureSchema();
  }

  #ensureSchema(): void {
    this.engine.db.exec('BEGIN IMMEDIATE');
    try {
      this.engine.db.exec(`
        CREATE TABLE IF NOT EXISTS cm_writer_fences (
          scope_key TEXT NOT NULL,
          fence_id TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          epoch TEXT NOT NULL,
          incarnation TEXT NOT NULL,
          expires_at TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (scope_key, fence_id)
        );
        CREATE TABLE IF NOT EXISTS cm_journal_lanes (
          scope_key TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          fence_id TEXT NOT NULL,
          PRIMARY KEY (scope_key, owner_id)
        );
      `);
      this.engine.db.exec('COMMIT');
    } catch (error) {
      try {
        this.engine.db.exec('ROLLBACK');
      } catch {
        /* already rolled back */
      }
      throw error;
    }
  }

  #withImmediateTx<T>(inTx: boolean, operation: () => T): T {
    if (inTx) {
      this.engine.assertOwnership();
      const result = operation();
      this.engine.assertOwnership();
      return result;
    }
    const activeTx = this.txContext.getStore();
    if (activeTx !== undefined) {
      this.engine.assertOwnership();
      const sp = `cm_fence_sp_${++activeTx.savepointSeq}`;
      this.engine.db.exec(`SAVEPOINT ${sp}`);
      try {
        const result = operation();
        this.engine.assertOwnership();
        this.engine.db.exec(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (error) {
        try {
          this.engine.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          this.engine.db.exec(`RELEASE SAVEPOINT ${sp}`);
        } catch {
          /* savepoint already released */
        }
        throw error;
      }
    }
    const db = this.engine.db;
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (!isBusyError(error)) throw error;
      throw new CanonicalOwnershipError('instance-busy', `SQLite fence tx could not start: ${(error as Error).message}`);
    }
    return this.txContext.run({ savepointSeq: 0 }, () => {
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
    });
  }

  async #serializeScope<T>(scopeKey: string, work: () => Promise<T>): Promise<T> {
    const previous = this.scopeQueues.get(scopeKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(
      () => next,
      () => next,
    );
    this.scopeQueues.set(scopeKey, tail);
    await previous.catch(() => undefined);
    try {
      return await work();
    } finally {
      release();
      if (this.scopeQueues.get(scopeKey) === tail) {
        this.scopeQueues.delete(scopeKey);
      }
    }
  }

  inspectFence(scope: StorageScope, fenceId: string): DurableWriterFenceRow | null {
    this.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const row = this.engine.db
      .prepare(
        `SELECT scope_key AS scopeKey, fence_id AS fenceId, owner_id AS ownerId,
                epoch, incarnation, expires_at AS expiresAt, updated_at AS updatedAt
         FROM cm_writer_fences
         WHERE scope_key = ? AND fence_id = ?`,
      )
      .get(scopeKey, fenceId) as DurableWriterFenceRow | undefined;
    return row ? Object.freeze({ ...row }) : null;
  }

  provisionFence(
    scope: StorageScope,
    ownerId: string,
    fence: WriterFence,
    incarnation: string,
    expiresAt: string | null = null,
    inTx = false,
  ): DurableWriterFenceRow {
    const valid = validateWriterFence(fence);
    if (!valid.ok || typeof ownerId !== 'string' || ownerId.length === 0 || (expiresAt !== null && !isIsoDateString(expiresAt))) {
      throw new StorageInvalidCommandError('invalid writer fence or lease');
    }
    if (typeof incarnation !== 'string' || incarnation.length === 0) {
      throw new StorageInvalidCommandError('writer fence requires a store incarnation');
    }
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    return this.#withImmediateTx(inTx, () => {
      const existing = this.engine.db
        .prepare(
          `SELECT scope_key AS scopeKey, fence_id AS fenceId, owner_id AS ownerId,
                  epoch, incarnation, expires_at AS expiresAt, updated_at AS updatedAt
           FROM cm_writer_fences
           WHERE scope_key = ? AND fence_id = ?`,
        )
        .get(scopeKey, fence.fenceId) as DurableWriterFenceRow | undefined;
      if (existing) {
        if (existing.ownerId !== ownerId || existing.epoch !== fence.epoch || existing.incarnation !== incarnation) {
          throw new StorageInvalidCommandError('fence lane already has another owner, epoch or incarnation');
        }
        return Object.freeze({ ...existing });
      }
      this.engine.db
        .prepare(
          `INSERT INTO cm_writer_fences(scope_key, fence_id, owner_id, epoch, incarnation, expires_at, updated_at)
           VALUES(?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(scopeKey, fence.fenceId, ownerId, fence.epoch, incarnation, expiresAt, nowIso);
      return Object.freeze({
        scopeKey,
        fenceId: fence.fenceId,
        ownerId,
        epoch: fence.epoch,
        incarnation,
        expiresAt,
        updatedAt: nowIso,
      });
    });
  }

  rotateFence(
    scope: StorageScope,
    fence: WriterFence,
    incarnation: string,
    ownerId?: string,
    expiresAt: string | null = null,
    inTx = false,
  ): DurableWriterFenceRow {
    const valid = validateWriterFence(fence);
    if (!valid.ok || (expiresAt !== null && !isIsoDateString(expiresAt))) {
      throw new StorageInvalidCommandError('fence rotation must advance an existing lane');
    }
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    return this.#withImmediateTx(inTx, () => {
      const previous = this.engine.db
        .prepare(
          `SELECT scope_key AS scopeKey, fence_id AS fenceId, owner_id AS ownerId,
                  epoch, incarnation, expires_at AS expiresAt, updated_at AS updatedAt
           FROM cm_writer_fences
           WHERE scope_key = ? AND fence_id = ?`,
        )
        .get(scopeKey, fence.fenceId) as DurableWriterFenceRow | undefined;
      if (!previous || BigInt(fence.epoch) <= BigInt(previous.epoch)) {
        throw new StorageInvalidCommandError('fence rotation must advance an existing lane');
      }
      const nextOwner = ownerId ?? previous.ownerId;
      if (typeof nextOwner !== 'string' || nextOwner.length === 0) {
        throw new StorageInvalidCommandError('fence rotation requires an owner');
      }
      this.engine.db
        .prepare(
          `UPDATE cm_writer_fences
           SET owner_id = ?, epoch = ?, incarnation = ?, expires_at = ?, updated_at = ?
           WHERE scope_key = ? AND fence_id = ?`,
        )
        .run(nextOwner, fence.epoch, incarnation, expiresAt, nowIso, scopeKey, fence.fenceId);
      return Object.freeze({
        scopeKey,
        fenceId: fence.fenceId,
        ownerId: nextOwner,
        epoch: fence.epoch,
        incarnation,
        expiresAt,
        updatedAt: nowIso,
      });
    });
  }

  /** Verifies the live SQLite fence row for writer/generation commits (§13.4).
   * Throws StorageDeniedError (reason undefined) on stale/foreign/expired fences. */
  verifyFence(
    scope: StorageScope,
    ownerId: string,
    fence: WriterFence,
    incarnation: string,
    nowIso: string = this.clock(),
  ): DurableWriterFenceRow {
    this.engine.assertOwnership();
    const valid = validateWriterFence(fence);
    if (!valid.ok) {
      throw new StorageDeniedError('invalid writer fence');
    }
    const row = this.inspectFence(scope, fence.fenceId);
    if (
      !row ||
      row.ownerId !== ownerId ||
      row.epoch !== fence.epoch ||
      row.incarnation !== incarnation ||
      (row.expiresAt !== null && Date.parse(row.expiresAt) <= Date.parse(nowIso))
    ) {
      throw new StorageDeniedError('stale writer fence');
    }
    return row;
  }

  /** Verifies a journal fence binding (replay corpus contract: invalid-command on mismatch). */
  assertJournalFence(
    scope: StorageScope,
    ownerId: string,
    fence: { readonly fenceId: string; readonly epoch: string; readonly incarnation: string; readonly ownerId: string },
    incarnation: string,
    nowIso: string = this.clock(),
  ): DurableWriterFenceRow {
    this.engine.assertOwnership();
    if (!fence || fence.incarnation !== incarnation || fence.ownerId !== ownerId) {
      throw new StorageInvalidCommandError('journal fence binding mismatch');
    }
    const valid = validateWriterFence(fence);
    if (!valid.ok) {
      throw new StorageInvalidCommandError(valid.errors.join('; '));
    }
    const row = this.inspectFence(scope, fence.fenceId);
    if (
      !row ||
      row.ownerId !== ownerId ||
      row.epoch !== fence.epoch ||
      row.incarnation !== incarnation ||
      (row.expiresAt !== null && Date.parse(row.expiresAt) <= Date.parse(nowIso))
    ) {
      throw new StorageInvalidCommandError('writer fence is not current for this owner');
    }
    return row;
  }

  acquireJournalFence(
    scope: StorageScope,
    ownerId: string,
    incarnation: string,
    expiresAt: string | null = null,
    nowIso: string = this.clock(),
  ): DurableJournalFence {
    const scopeKey = backendScopeKey(scope);
    const row = this.#withImmediateTx(false, () => {
      const lane = this.engine.db
        .prepare('SELECT fence_id AS fenceId FROM cm_journal_lanes WHERE scope_key = ? AND owner_id = ?')
        .get(scopeKey, ownerId) as { fenceId: string } | undefined;
      if (lane) {
        const existing = this.engine.db
          .prepare(
            `SELECT scope_key AS scopeKey, fence_id AS fenceId, owner_id AS ownerId,
                    epoch, incarnation, expires_at AS expiresAt, updated_at AS updatedAt
             FROM cm_writer_fences
             WHERE scope_key = ? AND fence_id = ?`,
          )
          .get(scopeKey, lane.fenceId) as DurableWriterFenceRow | undefined;
        if (existing) {
          if (
            existing.ownerId !== ownerId ||
            existing.incarnation !== incarnation ||
            (existing.expiresAt !== null && Date.parse(existing.expiresAt) <= Date.parse(nowIso))
          ) {
            throw new StorageInvalidCommandError('writer fence is not current for this owner');
          }
          return existing;
        }
      }
      const fenceId = `journal-fence-${randomUUID()}`;
      const provisioned = this.provisionFence(scope, ownerId, { fenceId, epoch: '1' }, incarnation, expiresAt, true);
      this.engine.db
        .prepare(
          `INSERT INTO cm_journal_lanes(scope_key, owner_id, fence_id)
           VALUES(?, ?, ?)
           ON CONFLICT(scope_key, owner_id) DO UPDATE SET fence_id = excluded.fence_id`,
        )
        .run(scopeKey, ownerId, fenceId);
      return provisioned;
    });
    return Object.freeze({
      fenceId: row.fenceId,
      epoch: row.epoch,
      ownerId: row.ownerId,
      incarnation: row.incarnation,
      expiresAt: row.expiresAt,
    });
  }

  async rotateFenceScheduled(
    scope: StorageScope,
    fence: WriterFence,
    incarnation: string,
    ownerId?: string,
    expiresAt: string | null = null,
  ): Promise<DurableWriterFenceRow> {
    if (this.scheduler) {
      return this.scheduler.schedule('hot', async () =>
        this.rotateFence(scope, fence, incarnation, ownerId, expiresAt, false),
      );
    }
    return this.#serializeScope(backendScopeKey(scope), async () =>
      this.rotateFence(scope, fence, incarnation, ownerId, expiresAt, false),
    );
  }

  /** Serialized fenced write (§13.4): verifies the fence before waiting, again
   * immediately after acquiring the scope lock, and again inside BEGIN IMMEDIATE
   * right before COMMIT so a superseded writer can never commit. */
  async withFencedWrite<T>(
    scope: StorageScope,
    ownerId: string,
    fence: WriterFence,
    incarnation: string,
    work: () => Promise<T>,
  ): Promise<T> {
    // 1. Pre-wait check
    this.verifyFence(scope, ownerId, fence, incarnation);
    const scopeKey = backendScopeKey(scope);
    const runSerialized = async (): Promise<T> => {
      // 2. Post-lock-wait revalidation before executing work
      this.verifyFence(scope, ownerId, fence, incarnation);
      const db = this.engine.db;
      try {
        db.exec('BEGIN IMMEDIATE');
      } catch (error) {
        if (!isBusyError(error)) throw error;
        throw new CanonicalOwnershipError('instance-busy', `SQLite fenced write could not start: ${(error as Error).message}`);
      }
      return this.txContext.run({ savepointSeq: 0 }, async () => {
        try {
          this.verifyFence(scope, ownerId, fence, incarnation);
          const result = await work();
          // 3. Final commit-time revalidation inside the active SQLite transaction
          this.verifyFence(scope, ownerId, fence, incarnation);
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
      });
    };
    return this.scheduler ? this.scheduler.schedule('hot', runSerialized) : this.#serializeScope(scopeKey, runSerialized);
  }
}
