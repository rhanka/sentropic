// Row 15 (S1b) — Durable scope journal, watermarks, fenced checkpoints, poison
// handling and snapshot-bound resync on SQLite (SPEC_L3A §§13.1-13.2, 17.1).

import { randomUUID } from 'node:crypto';
import { backendScopeKey } from '../backend.js';
import type { StorageScope } from '../contracts.js';
import { StorageCasConflictError, StorageInvalidCommandError } from '../errors.js';
import { CanonicalOwnershipError } from '../instance-ownership.js';
import type { SqliteEngine } from './engine.js';
import type { DurableJournalFence, SqliteFenceStore } from './fences.js';

export interface DurableJournalSegment {
  readonly operationKey: string;
  readonly from: number;
  readonly to: number;
}

export interface DurableJournalEvent {
  readonly seq: number;
  readonly eventId: string;
  readonly scope: StorageScope;
  readonly commitId: string;
  readonly committedAt: string;
  readonly operationKey?: string;
  readonly segment?: DurableJournalSegment;
}

export interface DurableJournalConsumerState {
  readonly cursor: number;
  readonly status: 'running' | 'stalled' | 'paused';
  readonly failedEvent: string | null;
  readonly failedReason: string | null;
  readonly lag: number;
}

export interface DurableSnapshotRow {
  readonly kind: 'chain' | 'index' | 'record' | 'aggregate' | 'genesis';
  readonly key: string;
  readonly value: unknown;
}

export interface DurableSnapshotPage {
  readonly rows: readonly DurableSnapshotRow[];
  readonly watermark: number;
  readonly next: number | null;
}

export interface AppendJournalSegmentInput {
  readonly commitId: string;
  readonly committedAt: string;
  readonly operationKey?: string;
  readonly segmentCount?: number;
}

const DEFAULT_MAX_RECORDS = 1000;
const DEFAULT_MAX_ENCODED_BYTES = 1_048_576;
const isBusyError = (error: unknown): boolean => /busy|locked/i.test((error as Error)?.message ?? '');

interface ConsumerDbRow {
  cursor: number;
  scanned: number;
  status: 'running' | 'stalled' | 'paused';
  failed_event: string | null;
  failed_reason: string | null;
  failed_seq: number | null;
  retry_authorized: number;
  delivered_poison: number;
  actions_json: string;
}

export class SqliteJournalStore {
  constructor(
    private readonly engine: SqliteEngine,
    private readonly fences: SqliteFenceStore,
    private readonly moduleId: string,
    private readonly clock: () => string = () => new Date().toISOString(),
    private readonly limits: { readonly maxRecords: number; readonly maxEncodedBytes: number } = {
      maxRecords: DEFAULT_MAX_RECORDS,
      maxEncodedBytes: DEFAULT_MAX_ENCODED_BYTES,
    },
  ) {
    this.#ensureSchema();
  }

  #ensureSchema(): void {
    this.engine.db.exec(`
      CREATE TABLE IF NOT EXISTS cm_journal_watermarks (
        scope_key TEXT PRIMARY KEY,
        incarnation TEXT NOT NULL,
        stream_incarnation TEXT NOT NULL,
        watermark INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cm_journal_events (
        scope_key TEXT NOT NULL,
        seq INTEGER NOT NULL,
        event_id TEXT NOT NULL,
        commit_id TEXT NOT NULL,
        operation_key TEXT,
        segment_from INTEGER,
        segment_to INTEGER,
        payload_json TEXT NOT NULL,
        committed_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, seq)
      );
      CREATE TABLE IF NOT EXISTS cm_journal_consumers (
        scope_key TEXT NOT NULL,
        consumer TEXT NOT NULL,
        cursor INTEGER NOT NULL,
        scanned INTEGER NOT NULL,
        status TEXT NOT NULL,
        failed_event TEXT,
        failed_reason TEXT,
        failed_seq INTEGER,
        retry_authorized INTEGER NOT NULL,
        delivered_poison INTEGER NOT NULL,
        actions_json TEXT NOT NULL,
        PRIMARY KEY (scope_key, consumer)
      );
      CREATE TABLE IF NOT EXISTS cm_journal_snapshots (
        scope_key TEXT NOT NULL,
        snapshot_root TEXT NOT NULL,
        consumer TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        journal_seq INTEGER NOT NULL,
        rows_json TEXT NOT NULL,
        PRIMARY KEY (scope_key, snapshot_root)
      );
    `);
  }

  #withImmediateTx<T>(inTx: boolean, operation: () => T): T {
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
      throw new CanonicalOwnershipError('instance-busy', `SQLite journal tx could not start: ${(error as Error).message}`);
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

  #validateConsumerName(consumer: string): void {
    if (typeof consumer !== 'string' || consumer.length === 0 || consumer.length > 1024) {
      throw new StorageInvalidCommandError('invalid consumer identity');
    }
  }

  #validateWindow(after: number, limit: number): void {
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      !Number.isSafeInteger(limit) ||
      limit <= 0 ||
      limit > this.limits.maxRecords
    ) {
      throw new StorageInvalidCommandError('journal reader requires a bounded window');
    }
  }

  #watermarkOf(scopeKey: string): number {
    const row = this.engine.db
      .prepare('SELECT watermark FROM cm_journal_watermarks WHERE scope_key = ?')
      .get(scopeKey) as { watermark: number } | undefined;
    return row ? Number(row.watermark) : 0;
  }

  #ensureConsumer(scopeKey: string, consumer: string): ConsumerDbRow {
    this.#validateConsumerName(consumer);
    const existing = this.engine.db
      .prepare(
        `SELECT cursor, scanned, status, failed_event, failed_reason, failed_seq,
                retry_authorized, delivered_poison, actions_json
         FROM cm_journal_consumers
         WHERE scope_key = ? AND consumer = ?`,
      )
      .get(scopeKey, consumer) as ConsumerDbRow | undefined;
    if (existing) return existing;
    const initial: ConsumerDbRow = {
      cursor: 0,
      scanned: 0,
      status: 'running',
      failed_event: null,
      failed_reason: null,
      failed_seq: null,
      retry_authorized: 0,
      delivered_poison: 0,
      actions_json: '[]',
    };
    this.engine.db
      .prepare(
        `INSERT INTO cm_journal_consumers(
           scope_key, consumer, cursor, scanned, status, failed_event, failed_reason,
           failed_seq, retry_authorized, delivered_poison, actions_json
         ) VALUES(?, ?, 0, 0, 'running', NULL, NULL, NULL, 0, 0, '[]')`,
      )
      .run(scopeKey, consumer);
    return initial;
  }

  /** Appends an event (or contiguous segment) inside the caller's active SQLite
   * transaction when inTx=true, or in its own BEGIN IMMEDIATE transaction. */
  appendSegment(
    scope: StorageScope,
    incarnation: string,
    input: AppendJournalSegmentInput,
    inTx = false,
  ): readonly DurableJournalEvent[] {
    const count = input.segmentCount ?? 1;
    if (!Number.isSafeInteger(count) || count <= 0) {
      throw new StorageInvalidCommandError('journal segment count must be positive');
    }
    const scopeKey = backendScopeKey(scope);
    return this.#withImmediateTx(inTx, () => {
      const existing = this.engine.db
        .prepare('SELECT stream_incarnation AS streamIncarnation, watermark FROM cm_journal_watermarks WHERE scope_key = ?')
        .get(scopeKey) as { streamIncarnation: string; watermark: number } | undefined;
      const streamIncarnation = existing?.streamIncarnation ?? `stream-${randomUUID()}`;
      const startSeq = (existing ? Number(existing.watermark) : 0) + 1;
      const endSeq = startSeq + count - 1;
      this.engine.db
        .prepare(
          `INSERT INTO cm_journal_watermarks(scope_key, incarnation, stream_incarnation, watermark)
           VALUES(?, ?, ?, ?)
           ON CONFLICT(scope_key) DO UPDATE SET watermark = excluded.watermark`,
        )
        .run(scopeKey, incarnation, streamIncarnation, endSeq);

      const events: DurableJournalEvent[] = [];
      const insert = this.engine.db.prepare(
        `INSERT INTO cm_journal_events(
           scope_key, seq, event_id, commit_id, operation_key,
           segment_from, segment_to, payload_json, committed_at
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (let seq = startSeq; seq <= endSeq; seq++) {
        const eventId = JSON.stringify([this.moduleId, incarnation, streamIncarnation, scope.tenantId, scope.workspaceId, seq]);
        const event: DurableJournalEvent = {
          seq,
          eventId,
          scope: { tenantId: scope.tenantId, workspaceId: scope.workspaceId },
          commitId: input.commitId,
          committedAt: input.committedAt,
          ...(input.operationKey !== undefined
            ? {
                operationKey: input.operationKey,
                segment: { operationKey: input.operationKey, from: startSeq, to: endSeq },
              }
            : {}),
        };
        insert.run(
          scopeKey,
          seq,
          eventId,
          input.commitId,
          input.operationKey ?? null,
          input.operationKey !== undefined ? startSeq : null,
          input.operationKey !== undefined ? endSeq : null,
          JSON.stringify(event),
          input.committedAt,
        );
        events.push(Object.freeze(event));
      }
      return Object.freeze(events);
    });
  }

  read(
    scope: StorageScope,
    after: number,
    limit: number,
    consumer?: string,
  ): { readonly events: readonly DurableJournalEvent[]; readonly watermark: number } {
    this.#validateWindow(after, limit);
    const scopeKey = backendScopeKey(scope);
    return this.#withImmediateTx(false, () => {
      const watermark = this.#watermarkOf(scopeKey);
      if (after > watermark) {
        throw new StorageInvalidCommandError('journal position exceeds watermark');
      }
      const state = consumer === undefined ? undefined : this.#ensureConsumer(scopeKey, consumer);
      const contiguous = state !== undefined && after <= Number(state.scanned);
      const events: DurableJournalEvent[] = [];
      let bytes = 0;
      let nextScanned = state ? Number(state.scanned) : 0;
      let deliveredPoison = state ? Number(state.delivered_poison) : 0;

      if (!state || state.status === 'running') {
        const rows = this.engine.db
          .prepare(
            `SELECT seq, payload_json AS payloadJson
             FROM cm_journal_events
             WHERE scope_key = ? AND seq > ?
             ORDER BY seq ASC
             LIMIT ?`,
          )
          .all(scopeKey, after, limit) as unknown as readonly { seq: number; payloadJson: string }[];
        for (const row of rows) {
          const event = JSON.parse(row.payloadJson) as DurableJournalEvent;
          const size = Buffer.byteLength(row.payloadJson, 'utf8');
          if (bytes + size > this.limits.maxEncodedBytes) break;
          events.push(event);
          bytes += size;
          if (state) {
            if (contiguous) nextScanned = Math.max(nextScanned, event.seq);
            if (Number(state.retry_authorized) === 1 && event.eventId === state.failed_event) {
              deliveredPoison = 1;
            }
          }
        }
        if (state && (nextScanned !== Number(state.scanned) || deliveredPoison !== Number(state.delivered_poison))) {
          this.engine.db
            .prepare(
              `UPDATE cm_journal_consumers
               SET scanned = ?, delivered_poison = ?
               WHERE scope_key = ? AND consumer = ?`,
            )
            .run(nextScanned, deliveredPoison, scopeKey, consumer!);
        }
      }
      return { events, watermark };
    });
  }

  checkpoint(
    scope: StorageScope,
    ownerId: string,
    consumer: string,
    expected: number,
    next: number,
    fence: DurableJournalFence,
    incarnation: string,
  ): void {
    const scopeKey = backendScopeKey(scope);
    this.#withImmediateTx(false, () => {
      this.fences.assertJournalFence(scope, ownerId, fence, incarnation);
      const state = this.#ensureConsumer(scopeKey, consumer);
      const watermark = this.#watermarkOf(scopeKey);
      if (Number(state.cursor) !== expected) {
        throw new StorageCasConflictError('checkpoint expectation changed');
      }
      if (
        !Number.isSafeInteger(next) ||
        next < expected ||
        next > watermark ||
        next > Number(state.scanned) ||
        state.status !== 'running'
      ) {
        throw new StorageInvalidCommandError('checkpoint exceeds delivered running progress');
      }
      if (
        state.failed_seq !== null &&
        next >= Number(state.failed_seq) &&
        (Number(state.retry_authorized) !== 1 || Number(state.delivered_poison) !== 1)
      ) {
        throw new StorageInvalidCommandError('poison requires authorized redelivery');
      }
      const clearPoison = state.failed_seq !== null && next >= Number(state.failed_seq);
      if (clearPoison) {
        this.engine.db
          .prepare(
            `UPDATE cm_journal_consumers
             SET cursor = ?, failed_event = NULL, failed_reason = NULL,
                 failed_seq = NULL, retry_authorized = 0, delivered_poison = 0
             WHERE scope_key = ? AND consumer = ?`,
          )
          .run(next, scopeKey, consumer);
      } else {
        this.engine.db
          .prepare('UPDATE cm_journal_consumers SET cursor = ? WHERE scope_key = ? AND consumer = ?')
          .run(next, scopeKey, consumer);
      }
    });
  }

  inspect(scope: StorageScope, consumer: string): DurableJournalConsumerState {
    const scopeKey = backendScopeKey(scope);
    return this.#withImmediateTx(false, () => {
      const state = this.#ensureConsumer(scopeKey, consumer);
      const watermark = this.#watermarkOf(scopeKey);
      return {
        cursor: Number(state.cursor),
        status: state.status,
        failedEvent: state.failed_event,
        failedReason: state.failed_reason,
        lag: watermark - Number(state.cursor),
      };
    });
  }

  markPoison(scope: StorageScope, consumer: string, eventId: string, reason: string): void {
    const scopeKey = backendScopeKey(scope);
    this.#withImmediateTx(false, () => {
      const state = this.#ensureConsumer(scopeKey, consumer);
      let parsed: unknown;
      try {
        parsed = JSON.parse(eventId);
      } catch {
        throw new StorageInvalidCommandError('unknown failed event');
      }
      const seq = Array.isArray(parsed) ? (parsed[parsed.length - 1] as number) : -1;
      const eventRow =
        Number.isSafeInteger(seq) && seq > 0
          ? (this.engine.db
              .prepare('SELECT event_id AS eventId FROM cm_journal_events WHERE scope_key = ? AND seq = ?')
              .get(scopeKey, seq) as { eventId: string } | undefined)
          : undefined;
      if (
        !eventRow ||
        eventRow.eventId !== eventId ||
        seq > Number(state.scanned) ||
        seq <= Number(state.cursor) ||
        typeof reason !== 'string' ||
        reason.length === 0 ||
        reason.length > 4096
      ) {
        throw new StorageInvalidCommandError('poison must identify a delivered unacknowledged event');
      }
      if (state.failed_event !== null && state.failed_event !== eventId) {
        throw new StorageInvalidCommandError('an unresolved poison cannot be replaced');
      }
      this.engine.db
        .prepare(
          `UPDATE cm_journal_consumers
           SET status = 'stalled', failed_event = ?, failed_reason = ?,
               failed_seq = ?, retry_authorized = 0, delivered_poison = 0
           WHERE scope_key = ? AND consumer = ?`,
        )
        .run(eventId, reason, seq, scopeKey, consumer);
    });
  }

  pause(scope: StorageScope, ownerId: string, consumer: string, fence: DurableJournalFence, incarnation: string): void {
    const scopeKey = backendScopeKey(scope);
    this.#withImmediateTx(false, () => {
      this.fences.assertJournalFence(scope, ownerId, fence, incarnation);
      this.#ensureConsumer(scopeKey, consumer);
      this.engine.db
        .prepare("UPDATE cm_journal_consumers SET status = 'paused' WHERE scope_key = ? AND consumer = ?")
        .run(scopeKey, consumer);
    });
  }

  retry(
    scope: StorageScope,
    ownerId: string,
    consumer: string,
    expectedFailure: string | null,
    fence: DurableJournalFence,
    incarnation: string,
  ): void {
    const scopeKey = backendScopeKey(scope);
    this.#withImmediateTx(false, () => {
      this.fences.assertJournalFence(scope, ownerId, fence, incarnation);
      const state = this.#ensureConsumer(scopeKey, consumer);
      if (state.failed_event !== expectedFailure) {
        throw new StorageCasConflictError('failed event changed before retry');
      }
      const actions = JSON.parse(state.actions_json) as unknown[];
      actions.push({ by: ownerId, eventId: expectedFailure, at: this.clock() });
      this.engine.db
        .prepare(
          `UPDATE cm_journal_consumers
           SET status = 'running', retry_authorized = ?, delivered_poison = 0, actions_json = ?
           WHERE scope_key = ? AND consumer = ?`,
        )
        .run(expectedFailure !== null ? 1 : 0, JSON.stringify(actions), scopeKey, consumer);
    });
  }

  resync(
    scope: StorageScope,
    ownerId: string,
    consumer: string,
    fence: DurableJournalFence,
    incarnation: string,
    snapshotRows: readonly DurableSnapshotRow[],
  ): { readonly snapshotRoot: string; readonly journalSeq: number } {
    const scopeKey = backendScopeKey(scope);
    return this.#withImmediateTx(false, () => {
      this.fences.assertJournalFence(scope, ownerId, fence, incarnation);
      this.#ensureConsumer(scopeKey, consumer);
      const journalSeq = this.#watermarkOf(scopeKey);
      const snapshotRoot = `snapshot-${randomUUID()}`;
      this.engine.db
        .prepare(
          `INSERT INTO cm_journal_snapshots(scope_key, snapshot_root, consumer, owner_id, journal_seq, rows_json)
           VALUES(?, ?, ?, ?, ?, ?)`,
        )
        .run(scopeKey, snapshotRoot, consumer, ownerId, journalSeq, JSON.stringify(snapshotRows));
      return { snapshotRoot, journalSeq };
    });
  }

  snapshotRead(scope: StorageScope, snapshotRoot: string, after: number, limit: number): DurableSnapshotPage {
    this.#validateWindow(after, limit);
    if (typeof snapshotRoot !== 'string' || snapshotRoot.length === 0) {
      throw new StorageInvalidCommandError('unknown snapshot root');
    }
    const scopeKey = backendScopeKey(scope);
    this.engine.assertOwnership();
    const row = this.engine.db
      .prepare(
        `SELECT journal_seq AS journalSeq, rows_json AS rowsJson
         FROM cm_journal_snapshots
         WHERE scope_key = ? AND snapshot_root = ?`,
      )
      .get(scopeKey, snapshotRoot) as { journalSeq: number; rowsJson: string } | undefined;
    if (!row) {
      throw new StorageInvalidCommandError('unknown snapshot root');
    }
    const allRows = JSON.parse(row.rowsJson) as DurableSnapshotRow[];
    const pageRows: DurableSnapshotRow[] = [];
    let bytes = 0;
    let index = after;
    for (; index < Math.min(allRows.length, after + limit); index++) {
      const item = allRows[index]!;
      const size = Buffer.byteLength(JSON.stringify(item), 'utf8');
      if (pageRows.length > 0 && bytes + size > this.limits.maxEncodedBytes) break;
      pageRows.push(item);
      bytes += size;
    }
    return {
      rows: pageRows,
      watermark: Number(row.journalSeq),
      next: index < allRows.length ? index : null,
    };
  }

  /** Prunes delivered journal rows up to upToSeq without resetting watermark (§13.1). */
  pruneDelivered(scope: StorageScope, upToSeq: number): number {
    if (!Number.isSafeInteger(upToSeq) || upToSeq < 0) {
      throw new StorageInvalidCommandError('invalid prune sequence');
    }
    const scopeKey = backendScopeKey(scope);
    return this.#withImmediateTx(false, () => {
      const result = this.engine.db
        .prepare('DELETE FROM cm_journal_events WHERE scope_key = ? AND seq <= ?')
        .run(scopeKey, upToSeq) as { changes?: number };
      return Number(result.changes ?? 0);
    });
  }
}
