// Row 15 (S1b) — Durable scope journal, watermarks, fenced checkpoints, poison
// handling and snapshot-bound resync on SQLite (SPEC_L3A §§13.1-13.2, 17.1).

import { randomUUID } from 'node:crypto';
import { backendScopeKey } from '../backend.js';
import type { StorageScope } from '../contracts.js';
import { StorageCasConflictError, StorageDeniedError, StorageInvalidCommandError } from '../errors.js';
import { CanonicalOwnershipError } from '../instance-ownership.js';
import type { SqliteEngine } from './engine.js';
import type { DurableJournalFence, SqliteFenceStore } from './fences.js';
import { assertCanonicalOwnedTable, createOwnedTableIfAbsent } from './schema.js';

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
  resync_required: number;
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

  #ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.engine.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as readonly { name: string }[];
    if (!cols.some((c) => c.name === column)) {
      this.engine.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  #ensureSchema(): void {
    this.#withImmediateTx(false, () => {
      for (const table of ['cm_journal_watermarks', 'cm_journal_events', 'cm_journal_consumers', 'cm_journal_snapshots']) {
        createOwnedTableIfAbsent(this.engine.db, table);
      }
      // Legacy tables predating later columns gain them in place first; only
      // then is the full canonical column set asserted, so a malformed
      // pre-existing table is refused instead of trusted.
      this.#ensureColumn('cm_journal_watermarks', 'retained_after', 'INTEGER NOT NULL DEFAULT 0');
      this.#ensureColumn('cm_journal_consumers', 'resync_required', 'INTEGER NOT NULL DEFAULT 0');
      this.#ensureColumn('cm_journal_snapshots', 'incarnation', "TEXT NOT NULL DEFAULT ''");
      this.#ensureColumn('cm_journal_snapshots', 'consumed', 'INTEGER NOT NULL DEFAULT 0');
      this.#ensureColumn('cm_journal_snapshots', 'complete', 'INTEGER NOT NULL DEFAULT 0');
      for (const table of ['cm_journal_watermarks', 'cm_journal_events', 'cm_journal_consumers', 'cm_journal_snapshots']) {
        assertCanonicalOwnedTable(this.engine.db, table);
      }
    });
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

  #watermarkInfoOf(scopeKey: string): { watermark: number; retainedAfter: number } {
    const row = this.engine.db
      .prepare('SELECT watermark, retained_after AS retainedAfter FROM cm_journal_watermarks WHERE scope_key = ?')
      .get(scopeKey) as { watermark: number; retainedAfter: number } | undefined;
    return row ? { watermark: Number(row.watermark), retainedAfter: Number(row.retainedAfter) } : { watermark: 0, retainedAfter: 0 };
  }

  #watermarkOf(scopeKey: string): number {
    return this.#watermarkInfoOf(scopeKey).watermark;
  }

  #ensureConsumer(scopeKey: string, consumer: string): ConsumerDbRow {
    this.#validateConsumerName(consumer);
    const existing = this.engine.db
      .prepare(
        `SELECT cursor, scanned, status, failed_event, failed_reason, failed_seq,
                retry_authorized, delivered_poison, resync_required, actions_json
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
      resync_required: 0,
      actions_json: '[]',
    };
    this.engine.db
      .prepare(
        `INSERT INTO cm_journal_consumers(
           scope_key, consumer, cursor, scanned, status, failed_event, failed_reason,
           failed_seq, retry_authorized, delivered_poison, resync_required, actions_json
         ) VALUES(?, ?, 0, 0, 'running', NULL, NULL, NULL, 0, 0, 0, '[]')`,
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
        .prepare('SELECT incarnation, stream_incarnation AS streamIncarnation, watermark FROM cm_journal_watermarks WHERE scope_key = ?')
        .get(scopeKey) as { incarnation: string; streamIncarnation: string; watermark: number } | undefined;
      if (existing !== undefined && existing.incarnation !== incarnation) {
        throw new CanonicalOwnershipError(
          'open-refused',
          `journal stream belongs to incarnation ${existing.incarnation}, refusing ${incarnation}`,
        );
      }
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
      const { watermark, retainedAfter } = this.#watermarkInfoOf(scopeKey);
      if (after > watermark) {
        throw new StorageInvalidCommandError('journal position exceeds watermark');
      }
      if (after < retainedAfter) {
        throw new StorageInvalidCommandError('journal retention gap requires resync');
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
        let expectedSeq = after + 1;
        for (const row of rows) {
          if (Number(row.seq) !== expectedSeq) {
            throw new StorageInvalidCommandError('journal sequence gap requires resync');
          }
          expectedSeq += 1;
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
        const expectedTail = Math.min(watermark, after + events.length);
        if (rows.length === 0 && after < watermark) {
          throw new StorageInvalidCommandError('journal sequence gap requires resync');
        }
        if (expectedTail > after && events.length === 0 && rows.length > 0) {
          // Single event exceeded maxEncodedBytes without progressing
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
      const { watermark, retainedAfter } = this.#watermarkInfoOf(scopeKey);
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
        next > Number(state.cursor) &&
        (Number(state.resync_required) === 1 || Number(state.cursor) < retainedAfter) &&
        Number(state.scanned) < next
      ) {
        throw new StorageInvalidCommandError('resync snapshot consumption required before checkpoint');
      }
      if (Number(state.resync_required) === 1 && next > Number(state.cursor)) {
        throw new StorageInvalidCommandError('resync snapshot consumption required before checkpoint');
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
          `INSERT INTO cm_journal_snapshots(scope_key, snapshot_root, consumer, owner_id, incarnation, journal_seq, consumed, complete, rows_json)
           VALUES(?, ?, ?, ?, ?, ?, 0, 0, ?)`,
        )
        .run(scopeKey, snapshotRoot, consumer, ownerId, incarnation, journalSeq, JSON.stringify(snapshotRows));
      return { snapshotRoot, journalSeq };
    });
  }

  /** Resolves the consumer bound to a snapshot at resync, for the bound
   * façade's optional-consumer snapshotRead. Owner and incarnation are
   * enforced exactly as in snapshotRead; an explicit consumer supplied to
   * snapshotRead is still matched against this value there. */
  snapshotConsumerOf(scope: StorageScope, snapshotRoot: string, ownerId: string, incarnation: string): string {
    if (
      typeof snapshotRoot !== 'string' ||
      snapshotRoot.length === 0 ||
      typeof ownerId !== 'string' ||
      ownerId.length === 0 ||
      typeof incarnation !== 'string' ||
      incarnation.length === 0
    ) {
      throw new StorageInvalidCommandError('snapshot consumer lookup requires owner and incarnation binding');
    }
    const scopeKey = backendScopeKey(scope);
    const row = this.engine.db
      .prepare(
        'SELECT consumer, owner_id AS ownerId, incarnation FROM cm_journal_snapshots WHERE scope_key = ? AND snapshot_root = ?',
      )
      .get(scopeKey, snapshotRoot) as { consumer: string; ownerId: string; incarnation: string } | undefined;
    if (!row) throw new StorageInvalidCommandError('unknown snapshot root');
    if (row.incarnation !== incarnation) throw new StorageInvalidCommandError('snapshot incarnation differs');
    if (row.ownerId !== ownerId) throw new StorageDeniedError('snapshot belongs to another principal');
    return row.consumer;
  }

  snapshotRead(
    scope: StorageScope,
    snapshotRoot: string,
    after: number,
    limit: number,
    ownerId: string,
    incarnation: string,
    consumer: string,
    isAccessible?: (key: string) => boolean,
  ): DurableSnapshotPage {
    this.#validateWindow(after, limit);
    if (typeof snapshotRoot !== 'string' || snapshotRoot.length === 0) {
      throw new StorageInvalidCommandError('unknown snapshot root');
    }
    // Owner, incarnation and consumer binding are mandatory on the store:
    // direct callers must not bypass the facade's binding by omitting them.
    if (
      typeof ownerId !== 'string' ||
      ownerId.length === 0 ||
      typeof incarnation !== 'string' ||
      incarnation.length === 0 ||
      typeof consumer !== 'string' ||
      consumer.length === 0
    ) {
      throw new StorageInvalidCommandError('snapshot read requires owner, incarnation and consumer binding');
    }
    const scopeKey = backendScopeKey(scope);
    return this.#withImmediateTx(false, () => {
      const row = this.engine.db
        .prepare(
          `SELECT consumer, owner_id AS ownerId, incarnation, journal_seq AS journalSeq, consumed, complete, rows_json AS rowsJson
           FROM cm_journal_snapshots
           WHERE scope_key = ? AND snapshot_root = ?`,
        )
        .get(scopeKey, snapshotRoot) as
        | {
            consumer: string;
            ownerId: string;
            incarnation: string;
            journalSeq: number;
            consumed: number;
            complete: number;
            rowsJson: string;
          }
        | undefined;
      if (!row) {
        throw new StorageInvalidCommandError('unknown snapshot root');
      }
      if (row.incarnation !== incarnation) {
        throw new StorageInvalidCommandError('snapshot incarnation differs');
      }
      if (row.ownerId !== ownerId) {
        throw new StorageDeniedError('snapshot belongs to another principal');
      }
      if (row.consumer !== consumer) {
        throw new StorageDeniedError('snapshot belongs to another consumer');
      }
      const allRows = JSON.parse(row.rowsJson) as DurableSnapshotRow[];
      if (after > Number(row.consumed) || after > allRows.length) {
        throw new StorageInvalidCommandError('snapshot consumption must be contiguous');
      }
      const pageRows: DurableSnapshotRow[] = [];
      let bytes = 0;
      let index = after;
      for (let count = 0; index < allRows.length && count < limit; count += 1) {
        const item = allRows[index]!;
        if (!isAccessible || isAccessible(item.key)) {
          const size = Buffer.byteLength(JSON.stringify(item), 'utf8');
          if (pageRows.length > 0 && bytes + size > this.limits.maxEncodedBytes) break;
          pageRows.push(item);
          bytes += size;
        }
        index += 1;
      }
      const nextConsumed = Math.max(Number(row.consumed), index);
      const finished = index >= allRows.length;
      this.engine.db
        .prepare('UPDATE cm_journal_snapshots SET consumed = ?, complete = CASE WHEN ? = 1 THEN 1 ELSE complete END WHERE scope_key = ? AND snapshot_root = ?')
        .run(nextConsumed, finished ? 1 : 0, scopeKey, snapshotRoot);
      if (finished) {
        this.engine.db
          .prepare(
            `UPDATE cm_journal_consumers
             SET scanned = MAX(scanned, ?), resync_required = 0
             WHERE scope_key = ? AND consumer = ?`,
          )
          .run(Number(row.journalSeq), scopeKey, row.consumer);
      }
      return {
        rows: pageRows,
        watermark: Number(row.journalSeq),
        next: finished ? null : index,
      };
    });
  }

  /** Scrubs or removes snapshot payloads for physically disposed targets (§10.3-10.4). */
  purgeSnapshotPayloads(scope: StorageScope, disposedKeys: ReadonlySet<string>, inTx = false): void {
    if (disposedKeys.size === 0) return;
    const scopeKey = backendScopeKey(scope);
    this.#withImmediateTx(inTx, () => {
      const snapshots = this.engine.db
        .prepare('SELECT snapshot_root AS snapshotRoot, consumed, rows_json AS rowsJson FROM cm_journal_snapshots WHERE scope_key = ?')
        .all(scopeKey) as unknown as readonly { snapshotRoot: string; consumed: number; rowsJson: string }[];
      const update = this.engine.db.prepare(
        'UPDATE cm_journal_snapshots SET rows_json = ?, consumed = ? WHERE scope_key = ? AND snapshot_root = ?',
      );
      for (const snap of snapshots) {
        const rows = JSON.parse(snap.rowsJson) as DurableSnapshotRow[];
        const filtered = rows.filter((r) => !disposedKeys.has(r.key));
        if (filtered.length !== rows.length) {
          update.run(JSON.stringify(filtered), Math.min(Number(snap.consumed), filtered.length), scopeKey, snap.snapshotRoot);
        }
      }
    });
  }

  /** Prunes delivered journal rows up to upToSeq while persisting the retention boundary (§13.1). */
  pruneDelivered(scope: StorageScope, upToSeq: number): number {
    if (!Number.isSafeInteger(upToSeq) || upToSeq < 0) {
      throw new StorageInvalidCommandError('invalid prune sequence');
    }
    const scopeKey = backendScopeKey(scope);
    return this.#withImmediateTx(false, () => {
      const info = this.#watermarkInfoOf(scopeKey);
      const newRetainedAfter = Math.max(info.retainedAfter, Math.min(upToSeq, info.watermark));
      const result = this.engine.db
        .prepare('DELETE FROM cm_journal_events WHERE scope_key = ? AND seq <= ?')
        .run(scopeKey, upToSeq) as { changes?: number };
      this.engine.db
        .prepare('UPDATE cm_journal_watermarks SET retained_after = ? WHERE scope_key = ?')
        .run(newRetainedAfter, scopeKey);
      if (newRetainedAfter > 0) {
        this.engine.db
          .prepare(
            `UPDATE cm_journal_consumers
             SET scanned = cursor, resync_required = 1
             WHERE scope_key = ? AND cursor < ?`,
          )
          .run(scopeKey, newRetainedAfter);
      }
      return Number(result.changes ?? 0);
    });
  }
}
