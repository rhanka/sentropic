// Row 18 (L3a-L1) — Engram live storage adapter over the shared cluster-mesh
// storage kernel and durable SQLite backend (SPEC_L3A §§5, 12.1–12.3, 13.4, 16.1;
// plan/09 L3a-L1).

import { randomUUID } from 'node:crypto';
import type { ScopeGrant } from '../storage/authority.js';
import type { RelationshipChange } from '../storage/atomic.js';
import { backendScopeKey } from '../storage/backend.js';
import type {
  GenerationHandle,
  GenerationReceipt,
} from '../storage/generations.js';
import type {
  GenerationObservationFrontier,
  GenerationRebaseOptions,
  RebaseWorkBudget,
  StorageScope,
  WriterFence,
} from '../storage/contracts.js';
import {
  StorageCasConflictError,
  StorageDeniedError,
  StorageIdempotencyConflictError,
  StorageInvalidCommandError,
} from '../storage/errors.js';
import { CanonicalOwnershipError } from '../storage/instance-ownership.js';
import type { ScopedRuntime } from '../storage/scope-runtime.js';
import type { SqliteKernel } from '../storage/sqlite/index.js';
import type { CompactionResult, DurableProgressEntry } from '../storage/sqlite/purge.js';
import {
  classifyLiveFactKind,
  classifyLiveFactPrivacy,
  computeLogicalBatchSetRoot,
  encodeLiveFactBatch,
  encodeStoredLiveFact,
  isLiveFactTombstone,
  LIVE_GENERATION_CONTROL_VERSION,
  STORAGE_KERNEL_AUTHORITY,
  storageKeyForLiveFact,
  validateLiveFactBatch,
  validateLiveFencingToken,
  type LiveBatchDeliveryReceipt,
  type LiveFactBatchDto,
  type LiveGenerationCompletionMessage,
  type LiveGenerationCompletionOutcome,
  type LivePrAttributionFactDto,
  type LiveProgressFactDto,
  type LivePrObjectJobDto,
  type LivePrSyncCursorDto,
  type LivePullRequestObservationFactDto,
  type LiveQualifiedOid,
  type LiveViewKind,
  type ScopeFencingTokenDto,
} from './codecs.js';
import type { LiveDeclarationRegistry } from './declarations.js';
import {
  committedViewName,
  LIVE_GENERATIONS_V1_CLAIM,
  LIVE_MANIFEST_RECORD_KEY,
  privateViewName,
} from './descriptor.js';

export interface DeliverLiveBatchOptions {
  readonly finalBatch?: boolean;
  readonly observationFrontier?: GenerationObservationFrontier;
}

export interface CompleteLiveGenerationOptions {
  readonly allowRebase?: boolean;
  readonly sealBudget?: number;
  readonly rebaseOptions?: GenerationRebaseOptions;
  readonly workBudget?: RebaseWorkBudget;
}

export interface LiveRebaseInput {
  readonly producerGenerationId: string;
  readonly view: LiveViewKind;
  readonly cloneId: string;
  readonly worktreeId?: string;
  readonly completionMessage: LiveGenerationCompletionMessage;
  readonly rebaseOptions?: GenerationRebaseOptions;
  readonly workBudget?: RebaseWorkBudget;
  readonly sealBudget?: number;
}

export type LiveRebaseOutcome = LiveGenerationCompletionOutcome & {
  readonly rebasedFrom: string | null;
  readonly droppedRecords: readonly string[];
  readonly droppedMemberships: readonly string[];
  readonly droppedProjections: readonly string[];
};

export interface WriteLiveCursorInput {
  readonly cursorKey: string;
  readonly value: string;
}

export interface LiveCursorRow {
  readonly cursorKey: string;
  readonly value: string;
  readonly updatedAt: string;
}

export interface RecordLiveProgressInput {
  readonly operationKey: string;
  readonly status: 'pending' | 'in_progress' | 'terminal';
  readonly cursor: string;
}

export interface RecordLiveProgressResult {
  readonly replayed: boolean;
  readonly operationKey: string;
  readonly status: 'pending' | 'in_progress' | 'terminal';
}

export interface ParkLiveWorkInput {
  readonly parkKey: string;
  readonly reason: string;
  readonly resumeAfterMs: number;
}

export interface ParkedLiveWorkRow extends ParkLiveWorkInput {
  readonly updatedAt: string;
}

export interface RepairLiveRelationsInput {
  readonly repairId: string;
  readonly view: string;
  readonly changes: readonly RelationshipChange[];
}

export interface RelationRepairReceipt {
  readonly repairId: string;
  readonly view: string;
  readonly appliedCount: number;
  readonly updatedAt: string;
}

export interface DeleteLiveMarkerInput {
  readonly markerId: string;
}

export interface MarkerDeleteReceipt {
  readonly markerId: string;
  readonly deleted: true;
  readonly deletedAt: string;
}

export interface LivePrObservedSummary {
  readonly repositoryOwner: string;
  readonly repositoryRepo: string;
  readonly prNumber: number;
  readonly observationId: string;
  readonly headOid: LiveQualifiedOid;
}

export interface LivePrAcknowledgedAcquisition {
  readonly repositoryOwner: string;
  readonly repositoryRepo: string;
  readonly prNumber: number;
  readonly headOid: LiveQualifiedOid;
  readonly acquiredOid: LiveQualifiedOid;
}

export interface LivePrAttributionSummary {
  readonly repositoryOwner: string;
  readonly repositoryRepo: string;
  readonly prNumber: number;
  readonly status: 'complete' | 'partial';
  readonly reason: string;
}

export interface LivePrMappingReceipt {
  readonly batchReceipt: LiveBatchDeliveryReceipt;
  readonly metadataCursorRecorded: boolean;
  readonly observedPullRequests: readonly LivePrObservedSummary[];
  readonly acknowledgedObjectAcquisitions: readonly LivePrAcknowledgedAcquisition[];
  readonly pendingOrFailedObjectJobs: readonly LivePrObjectJobDto[];
  readonly attributionSummaries: readonly LivePrAttributionSummary[];
}

export interface DurablePrObjectJobRecord extends LivePrObjectJobDto {
  readonly acknowledged: boolean;
  readonly updatedAt: string;
}

interface StoredGenerationSession {
  readonly viewName: string;
  readonly handle: GenerationHandle;
  readonly stagedKeys: readonly string[];
  readonly tombstonedKeys: readonly string[];
  readonly receiptIds: readonly string[];
  readonly publishedOutcome: LiveGenerationCompletionOutcome | null;
  readonly lastDroppedRecords: readonly string[];
  readonly lastDroppedMemberships: readonly string[];
  readonly lastDroppedProjections: readonly string[];
  readonly rebasedFrom: string | null;
}

const isBusyError = (error: unknown): boolean => /busy|locked/i.test((error as Error)?.message ?? '');

export const writerFenceFromToken = (token: ScopeFencingTokenDto): WriterFence =>
  Object.freeze({
    fenceId: token.tokenId,
    epoch: String(token.epoch),
  });

const parseManifestKeys = (raw: string | null): string[] => {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
};

const sortUnique = (values: Iterable<string>): string[] =>
  [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

export class LiveStorageAdapter {
  constructor(
    private readonly kernel: SqliteKernel,
    private readonly declarations: LiveDeclarationRegistry,
    private readonly clock: () => string = () => new Date().toISOString(),
  ) {
    this.#ensureSchema();
  }

  #ensureSchema(): void {
    this.kernel.engine.db.exec(`
      CREATE TABLE IF NOT EXISTS cm_live_generation_sessions (
        scope_key TEXT NOT NULL,
        producer_generation_id TEXT NOT NULL,
        view_name TEXT NOT NULL,
        session_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, producer_generation_id)
      );
      CREATE TABLE IF NOT EXISTS cm_live_cursors (
        scope_key TEXT NOT NULL,
        cursor_key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, cursor_key)
      );
      CREATE TABLE IF NOT EXISTS cm_live_parked_work (
        scope_key TEXT NOT NULL,
        park_key TEXT NOT NULL,
        reason TEXT NOT NULL,
        resume_after_ms INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, park_key)
      );
      CREATE TABLE IF NOT EXISTS cm_live_relation_repairs (
        scope_key TEXT NOT NULL,
        repair_id TEXT NOT NULL,
        view_name TEXT NOT NULL,
        changes_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, repair_id)
      );
      CREATE TABLE IF NOT EXISTS cm_live_deleted_markers (
        scope_key TEXT NOT NULL,
        marker_id TEXT NOT NULL,
        deleted_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, marker_id)
      );
      CREATE TABLE IF NOT EXISTS cm_live_pr_cursors (
        scope_key TEXT NOT NULL,
        repo_key TEXT NOT NULL,
        cursor_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, repo_key)
      );
      CREATE TABLE IF NOT EXISTS cm_live_pr_object_jobs (
        scope_key TEXT NOT NULL,
        repo_key TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        head_oid_key TEXT NOT NULL,
        state TEXT NOT NULL,
        acknowledged INTEGER NOT NULL,
        job_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, repo_key, pr_number, head_oid_key)
      );
    `);
  }

  #bind(grant: ScopeGrant<unknown>): ScopedRuntime {
    return this.kernel.bindNew(grant) as unknown as ScopedRuntime;
  }

  #withImmediateTx<T>(operation: () => T): T {
    const db = this.kernel.engine.db;
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (!isBusyError(error)) throw error;
      throw new CanonicalOwnershipError('instance-busy', `SQLite live adapter tx could not start: ${(error as Error).message}`);
    }
    try {
      this.kernel.engine.assertOwnership();
      const result = operation();
      this.kernel.engine.assertOwnership();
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

  #nowMs(): number {
    return Date.parse(this.clock());
  }

  #assertScopeFenceAndDeclaration(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    token: ScopeFencingTokenDto,
    expected: {
      readonly view: LiveViewKind;
      readonly cloneId: string;
      readonly worktreeId?: string;
      readonly operation: 'write' | 'publish' | 'maintain';
    },
  ): WriterFence {
    const bound = this.#bind(grant);
    bound.requireOperation(expected.operation);

    const activeDecls = this.declarations.findActiveByClone(
      scope,
      expected.cloneId,
      expected.view === 'private' ? expected.worktreeId : token.scope.worktree,
    );
    const matchingDecl = activeDecls.find((d) => d.declaration.declarationRevision === token.declarationRevision);
    if (!matchingDecl) {
      throw new StorageDeniedError('no active live declaration matches fencing token scope and revision');
    }

    const tokenCheck = validateLiveFencingToken(token, {
      tenant: scope.tenantId,
      clone: expected.cloneId,
      worktree: expected.worktreeId,
      view: expected.view,
      incarnation: this.kernel.incarnation,
      declarationRevision: matchingDecl.declaration.declarationRevision,
      nowMs: this.#nowMs(),
    });
    if (!tokenCheck.ok) {
      throw new StorageDeniedError(`fencing token rejected: ${tokenCheck.errors.join('; ')}`);
    }

    const writerFence = writerFenceFromToken(token);
    if (!this.kernel.fences) {
      throw new StorageDeniedError('durable writer fence store is unavailable');
    }
    this.kernel.fences.verifyFence(scope, grant.principalId, writerFence, this.kernel.incarnation);
    return writerFence;
  }

  #loadSession(scope: StorageScope, producerGenerationId: string): StoredGenerationSession | null {
    this.kernel.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const row = this.kernel.engine.db
      .prepare(
        `SELECT session_json AS sessionJson FROM cm_live_generation_sessions
         WHERE scope_key = ? AND producer_generation_id = ?`,
      )
      .get(scopeKey, producerGenerationId) as { sessionJson: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.sessionJson) as StoredGenerationSession;
  }

  #saveSession(scope: StorageScope, producerGenerationId: string, session: StoredGenerationSession, inTx = false): void {
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    const write = () => {
      this.kernel.engine.db
        .prepare(
          `INSERT INTO cm_live_generation_sessions(scope_key, producer_generation_id, view_name, session_json, updated_at)
           VALUES(?, ?, ?, ?, ?)
           ON CONFLICT(scope_key, producer_generation_id) DO UPDATE SET
             view_name = excluded.view_name,
             session_json = excluded.session_json,
             updated_at = excluded.updated_at`,
        )
        .run(scopeKey, producerGenerationId, session.viewName, JSON.stringify(session), nowIso);
    };
    if (inTx) {
      write();
    } else {
      this.#withImmediateTx(write);
    }
  }

  findBatchReceipt(scope: StorageScope, batchId: string): LiveBatchDeliveryReceipt | null {
    const receiptRow = this.kernel.purge!.findIdempotenceReceipt(scope, `batch:${batchId}`);
    if (!receiptRow) return null;
    return Object.freeze(JSON.parse(receiptRow.resultReceipt) as LiveBatchDeliveryReceipt);
  }

  generationHandleForProducer(scope: StorageScope, producerGenerationId: string): GenerationHandle | null {
    const session = this.#loadSession(scope, producerGenerationId);
    return session ? Object.freeze({ ...session.handle }) : null;
  }

  /** Write class 1: `fact` — durable batch reception (distinct from publication). */
  async deliverBatch(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    batch: LiveFactBatchDto,
    fencingToken: ScopeFencingTokenDto,
    options: DeliverLiveBatchOptions = {},
  ): Promise<LiveBatchDeliveryReceipt> {
    const valid = validateLiveFactBatch(batch);
    if (!valid.ok) {
      throw new StorageInvalidCommandError(`invalid live fact batch: ${valid.errors.join('; ')}`);
    }
    if (batch.scope.tenant !== scope.tenantId) {
      throw new StorageDeniedError('batch tenant does not match storage scope');
    }

    // Enforce 4 MiB ceiling & canonical digest BEFORE any storage write (zero prefix acknowledged)
    const encoded = encodeLiveFactBatch(batch);

    // Determine view privacy and enforce strict committed vs private separation
    let hasPrivate = false;
    let hasCommitted = false;
    for (const fact of batch.facts) {
      const privacy = classifyLiveFactPrivacy(fact);
      const kind = classifyLiveFactKind(fact);
      if (privacy === 'private' || kind === 'local-coverage') hasPrivate = true;
      else if (privacy === 'committed') hasCommitted = true;
    }
    if (hasPrivate && hasCommitted) {
      throw new StorageInvalidCommandError('batch cannot mix committed and private facts');
    }
    const viewKind: LiveViewKind = hasPrivate || batch.scope.worktree !== undefined ? 'private' : 'committed';
    if (viewKind === 'private' && !batch.scope.worktree) {
      throw new StorageDeniedError('private fact batch requires an explicit worktree scope');
    }

    const writerFence = this.#assertScopeFenceAndDeclaration(scope, grant, fencingToken, {
      view: viewKind,
      cloneId: batch.scope.clone,
      worktreeId: batch.scope.worktree,
      operation: 'write',
    });

    const viewName =
      viewKind === 'private'
        ? privateViewName(batch.scope.clone, batch.scope.worktree!)
        : committedViewName(batch.scope.clone);

    // Check durable idempotence receipt BEFORE staging any prefix
    const existingRow = this.kernel.purge!.findIdempotenceReceipt(scope, `batch:${batch.batchId}`);
    if (existingRow) {
      if (existingRow.inputDigest !== encoded.batchDigest) {
        throw new StorageIdempotencyConflictError(
          `batch ${batch.batchId} already received with different bytes/digest`,
        );
      }
      return Object.freeze(JSON.parse(existingRow.resultReceipt) as LiveBatchDeliveryReceipt);
    }

    const bound = this.#bind(grant);
    const genPort = bound.generationsExact(LIVE_GENERATIONS_V1_CLAIM);

    let session = this.#loadSession(scope, batch.generationId);
    if (!session) {
      const handle = await genPort.begin(
        viewName,
        { producerGenerationId: batch.generationId },
        { fence: writerFence },
      );
      session = {
        viewName,
        handle,
        stagedKeys: [],
        tombstonedKeys: [],
        receiptIds: [],
        publishedOutcome: null,
        lastDroppedRecords: [],
        lastDroppedMemberships: [],
        lastDroppedProjections: [],
        rebasedFrom: null,
      };
    } else if (session.viewName !== viewName) {
      throw new StorageDeniedError('producer generation view mismatch');
    }

    // Build records map for stage()
    const records: Record<string, string | null> = {};
    const newStagedKeys = new Set<string>(session.stagedKeys);
    const newTombstonedKeys = new Set<string>(session.tombstonedKeys);

    for (const fact of batch.facts) {
      const key = storageKeyForLiveFact(fact, { worktreeId: batch.scope.worktree });
      if (isLiveFactTombstone(fact)) {
        records[key] = null;
        newStagedKeys.delete(key);
        newTombstonedKeys.add(key);
      } else {
        records[key] = encodeStoredLiveFact(batch.scope, fact);
        newStagedKeys.add(key);
        newTombstonedKeys.delete(key);
      }
    }

    if (Object.keys(records).length > 0) {
      await genPort.stage(
        session.handle,
        {
          records,
          ...(options.observationFrontier ? { observationFrontier: options.observationFrontier } : {}),
        },
        { fence: writerFence },
      );
    }

    const receipt: LiveBatchDeliveryReceipt = Object.freeze({
      controlVersion: LIVE_GENERATION_CONTROL_VERSION,
      kind: 'batch-receipt',
      received: true,
      published: false,
      completeBatch: true,
      producerGenerationId: batch.generationId,
      batchId: batch.batchId,
      batchDigest: encoded.batchDigest,
      receiptId: `rcpt-${randomUUID()}`,
      byteLength: encoded.byteLength,
      ...(options.finalBatch !== undefined ? { finalBatch: options.finalBatch } : {}),
      receivedAt: this.#nowMs(),
    });

    // Atomically persist durable idempotence receipt + session metadata under verified fence
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    const updatedSession: StoredGenerationSession = {
      ...session,
      stagedKeys: sortUnique(newStagedKeys),
      tombstonedKeys: sortUnique(newTombstonedKeys),
      receiptIds: sortUnique([...session.receiptIds, receipt.receiptId]),
    };

    this.#withImmediateTx(() => {
      this.kernel.fences!.verifyFence(scope, grant.principalId, writerFence, this.kernel.incarnation);
      const dup = this.kernel.engine.db
        .prepare(
          `SELECT input_digest AS inputDigest, result_receipt AS resultReceipt
           FROM cm_idempotence_receipts WHERE scope_key = ? AND operation_key = ?`,
        )
        .get(scopeKey, `batch:${batch.batchId}`) as { inputDigest: string; resultReceipt: string } | undefined;
      if (dup) {
        if (dup.inputDigest !== encoded.batchDigest) {
          throw new StorageIdempotencyConflictError(`batch ${batch.batchId} conflict inside commit`);
        }
        return;
      }
      this.kernel.engine.db
        .prepare(
          `INSERT INTO cm_idempotence_receipts(scope_key, operation_key, input_digest, result_receipt, recorded_at)
           VALUES(?, ?, ?, ?, ?)`,
        )
        .run(scopeKey, `batch:${batch.batchId}`, encoded.batchDigest, JSON.stringify(receipt), nowIso);
      this.#saveSession(scope, batch.generationId, updatedSession, true);
    });

    return receipt;
  }

  /** Write class 2: `cursor` — durable fenced cursor update. */
  async writeCursor(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    input: WriteLiveCursorInput,
    fencingToken: ScopeFencingTokenDto,
  ): Promise<LiveCursorRow> {
    if (!input.cursorKey || typeof input.value !== 'string') {
      throw new StorageInvalidCommandError('cursor write requires cursorKey and value');
    }
    const viewKind: LiveViewKind = fencingToken.scope.worktree ? 'private' : 'committed';
    const writerFence = this.#assertScopeFenceAndDeclaration(scope, grant, fencingToken, {
      view: viewKind,
      cloneId: fencingToken.scope.clone,
      worktreeId: fencingToken.scope.worktree,
      operation: 'write',
    });
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    return this.#withImmediateTx(() => {
      this.kernel.fences!.verifyFence(scope, grant.principalId, writerFence, this.kernel.incarnation);
      this.kernel.engine.db
        .prepare(
          `INSERT INTO cm_live_cursors(scope_key, cursor_key, value, updated_at)
           VALUES(?, ?, ?, ?)
           ON CONFLICT(scope_key, cursor_key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(scopeKey, input.cursorKey, input.value, nowIso);
      return Object.freeze({ cursorKey: input.cursorKey, value: input.value, updatedAt: nowIso });
    });
  }

  readCursor(scope: StorageScope, cursorKey: string): LiveCursorRow | null {
    this.kernel.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const row = this.kernel.engine.db
      .prepare(
        `SELECT cursor_key AS cursorKey, value, updated_at AS updatedAt
         FROM cm_live_cursors WHERE scope_key = ? AND cursor_key = ?`,
      )
      .get(scopeKey, cursorKey) as LiveCursorRow | undefined;
    return row ? Object.freeze({ ...row }) : null;
  }

  /** Write class 3: `progress` — durable fenced progress tracking (L6b m12). */
  async recordProgress(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    input: RecordLiveProgressInput,
    fencingToken: ScopeFencingTokenDto,
  ): Promise<RecordLiveProgressResult> {
    const viewKind: LiveViewKind = fencingToken.scope.worktree ? 'private' : 'committed';
    const writerFence = this.#assertScopeFenceAndDeclaration(scope, grant, fencingToken, {
      view: viewKind,
      cloneId: fencingToken.scope.clone,
      worktreeId: fencingToken.scope.worktree,
      operation: 'write',
    });
    this.kernel.fences!.verifyFence(scope, grant.principalId, writerFence, this.kernel.incarnation);
    const res = this.kernel.purge!.recordProgress(scope, {
      operationKey: input.operationKey,
      status: input.status,
      cursor: input.cursor,
    });
    return Object.freeze({
      replayed: res.replayed,
      operationKey: input.operationKey,
      status: input.status,
    });
  }

  compactProgress(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    options: { readonly maxRetainedTerminal: number },
  ): CompactionResult {
    const bound = this.#bind(grant);
    bound.requireOperation('maintain');
    return this.kernel.purge!.compactTerminalProgress(scope, options);
  }

  listPendingProgress(scope: StorageScope): readonly DurableProgressEntry[] {
    return this.kernel.purge!.listPendingProgress(scope);
  }

  /** Write class 4: `park` — durable fenced parked-work persistence. */
  async parkWork(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    input: ParkLiveWorkInput,
    fencingToken: ScopeFencingTokenDto,
  ): Promise<ParkedLiveWorkRow> {
    if (!input.parkKey || !input.reason || !Number.isFinite(input.resumeAfterMs)) {
      throw new StorageInvalidCommandError('parkWork requires parkKey, reason, and finite resumeAfterMs');
    }
    const viewKind: LiveViewKind = fencingToken.scope.worktree ? 'private' : 'committed';
    const writerFence = this.#assertScopeFenceAndDeclaration(scope, grant, fencingToken, {
      view: viewKind,
      cloneId: fencingToken.scope.clone,
      worktreeId: fencingToken.scope.worktree,
      operation: 'write',
    });
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    return this.#withImmediateTx(() => {
      this.kernel.fences!.verifyFence(scope, grant.principalId, writerFence, this.kernel.incarnation);
      this.kernel.engine.db
        .prepare(
          `INSERT INTO cm_live_parked_work(scope_key, park_key, reason, resume_after_ms, updated_at)
           VALUES(?, ?, ?, ?, ?)
           ON CONFLICT(scope_key, park_key) DO UPDATE SET
             reason = excluded.reason, resume_after_ms = excluded.resume_after_ms, updated_at = excluded.updated_at`,
        )
        .run(scopeKey, input.parkKey, input.reason, input.resumeAfterMs, nowIso);
      return Object.freeze({ ...input, updatedAt: nowIso });
    });
  }

  listParkedWork(scope: StorageScope): readonly ParkedLiveWorkRow[] {
    this.kernel.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const rows = this.kernel.engine.db
      .prepare(
        `SELECT park_key AS parkKey, reason, resume_after_ms AS resumeAfterMs, updated_at AS updatedAt
         FROM cm_live_parked_work WHERE scope_key = ? ORDER BY park_key ASC`,
      )
      .all(scopeKey) as unknown as readonly ParkedLiveWorkRow[];
    return Object.freeze(rows.map((r) => Object.freeze({ ...r, resumeAfterMs: Number(r.resumeAfterMs) })));
  }

  /** Write class 5: `relation-repair` — durable fenced relation repair record. */
  async repairRelations(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    input: RepairLiveRelationsInput,
    fencingToken: ScopeFencingTokenDto,
  ): Promise<RelationRepairReceipt> {
    if (!input.repairId || !input.view || !Array.isArray(input.changes)) {
      throw new StorageInvalidCommandError('repairRelations requires repairId, view, and changes');
    }
    const viewKind: LiveViewKind = fencingToken.scope.worktree ? 'private' : 'committed';
    const writerFence = this.#assertScopeFenceAndDeclaration(scope, grant, fencingToken, {
      view: viewKind,
      cloneId: fencingToken.scope.clone,
      worktreeId: fencingToken.scope.worktree,
      operation: 'write',
    });
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    return this.#withImmediateTx(() => {
      this.kernel.fences!.verifyFence(scope, grant.principalId, writerFence, this.kernel.incarnation);
      this.kernel.engine.db
        .prepare(
          `INSERT INTO cm_live_relation_repairs(scope_key, repair_id, view_name, changes_json, updated_at)
           VALUES(?, ?, ?, ?, ?)
           ON CONFLICT(scope_key, repair_id) DO UPDATE SET
             view_name = excluded.view_name, changes_json = excluded.changes_json, updated_at = excluded.updated_at`,
        )
        .run(scopeKey, input.repairId, input.view, JSON.stringify(input.changes), nowIso);
      return Object.freeze({
        repairId: input.repairId,
        view: input.view,
        appliedCount: input.changes.length,
        updatedAt: nowIso,
      });
    });
  }

  listRelationRepairs(scope: StorageScope): readonly RelationRepairReceipt[] {
    this.kernel.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const rows = this.kernel.engine.db
      .prepare(
        `SELECT repair_id AS repairId, view_name AS view, changes_json AS changesJson, updated_at AS updatedAt
         FROM cm_live_relation_repairs WHERE scope_key = ? ORDER BY repair_id ASC`,
      )
      .all(scopeKey) as unknown as readonly { repairId: string; view: string; changesJson: string; updatedAt: string }[];
    return Object.freeze(
      rows.map((r) =>
        Object.freeze({
          repairId: r.repairId,
          view: r.view,
          appliedCount: (JSON.parse(r.changesJson) as unknown[]).length,
          updatedAt: r.updatedAt,
        }),
      ),
    );
  }

  /** Write class 6: `marker-delete` — durable fenced marker deletion. */
  async deleteMarker(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    input: DeleteLiveMarkerInput,
    fencingToken: ScopeFencingTokenDto,
  ): Promise<MarkerDeleteReceipt> {
    if (!input.markerId) {
      throw new StorageInvalidCommandError('deleteMarker requires markerId');
    }
    const viewKind: LiveViewKind = fencingToken.scope.worktree ? 'private' : 'committed';
    const writerFence = this.#assertScopeFenceAndDeclaration(scope, grant, fencingToken, {
      view: viewKind,
      cloneId: fencingToken.scope.clone,
      worktreeId: fencingToken.scope.worktree,
      operation: 'write',
    });
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    return this.#withImmediateTx(() => {
      this.kernel.fences!.verifyFence(scope, grant.principalId, writerFence, this.kernel.incarnation);
      this.kernel.engine.db
        .prepare(
          `INSERT INTO cm_live_deleted_markers(scope_key, marker_id, deleted_at)
           VALUES(?, ?, ?)
           ON CONFLICT(scope_key, marker_id) DO UPDATE SET deleted_at = excluded.deleted_at`,
        )
        .run(scopeKey, input.markerId, nowIso);
      return Object.freeze({ markerId: input.markerId, deleted: true, deletedAt: nowIso });
    });
  }

  listDeletedMarkers(scope: StorageScope): readonly MarkerDeleteReceipt[] {
    this.kernel.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const rows = this.kernel.engine.db
      .prepare(
        `SELECT marker_id AS markerId, deleted_at AS deletedAt
         FROM cm_live_deleted_markers WHERE scope_key = ? ORDER BY marker_id ASC`,
      )
      .all(scopeKey) as unknown as readonly { markerId: string; deletedAt: string }[];
    return Object.freeze(rows.map((r) => Object.freeze({ markerId: r.markerId, deleted: true as const, deletedAt: r.deletedAt })));
  }

  async #stageManifestAndPublish(
    bound: ScopedRuntime,
    handle: GenerationHandle,
    viewName: string,
    stagedKeys: readonly string[],
    tombstonedKeys: readonly string[],
    message: LiveGenerationCompletionMessage,
    writerFence: WriterFence,
    sealBudget: number,
  ): Promise<GenerationReceipt> {
    const genPort = bound.generationsExact(LIVE_GENERATIONS_V1_CLAIM);
    const currentState = await genPort.state(viewName, handle.generation);

    if (currentState === 'staging') {
      const existingManifestRaw = await genPort.readRecord(viewName, LIVE_MANIFEST_RECORD_KEY);
      const manifestSet = new Set<string>(parseManifestKeys(existingManifestRaw));
      for (const k of stagedKeys) {
        if (k !== LIVE_MANIFEST_RECORD_KEY) manifestSet.add(k);
      }
      for (const k of tombstonedKeys) {
        manifestSet.delete(k);
      }
      const nextManifest = sortUnique(manifestSet);
      await genPort.stage(
        handle,
        { records: { [LIVE_MANIFEST_RECORD_KEY]: JSON.stringify(nextManifest) } },
        { fence: writerFence },
      );
    }

    let remaining = 1;
    let state = await genPort.state(viewName, handle.generation);
    while (state !== 'sealed' && remaining > 0) {
      const step = await genPort.sealStep(handle, sealBudget, { fence: writerFence });
      state = step.state;
      remaining = step.remaining;
    }

    const metadata = JSON.stringify({
      producerGenerationId: message.producerGenerationId,
      completionMessageDigest: message.messageDigest,
      logicalBatchSetRoot: message.logicalBatchSetRoot,
      declarationId: message.authorizingDeclaration.declarationId,
      declarationRevision: message.authorizingDeclaration.declarationRevision,
    });
    return genPort.publish(handle, { metadata }, { fence: writerFence });
  }

  #verifyCompletionMessage(
    scope: StorageScope,
    message: LiveGenerationCompletionMessage,
  ): void {
    if (message.kind !== 'generation-completion') {
      throw new StorageInvalidCommandError('expected generation-completion control message');
    }
    if (message.scope.tenant !== scope.tenantId) {
      throw new StorageDeniedError('completion message tenant does not match storage scope');
    }
    const recomputedRoot = computeLogicalBatchSetRoot(message.batches);
    if (recomputedRoot !== message.logicalBatchSetRoot || message.expectedBatchCount !== message.batches.length) {
      throw new StorageInvalidCommandError('completion message logicalBatchSetRoot or batch count mismatch');
    }
    for (const entry of message.batches) {
      const stored = this.kernel.purge!.findIdempotenceReceipt(scope, `batch:${entry.batchId}`);
      if (!stored || stored.inputDigest !== entry.batchDigest) {
        throw new StorageInvalidCommandError(`completion message references unknown or mismatched batch ${entry.batchId}`);
      }
    }
    // Verify authorizing declaration exact triangle and current revision
    const active = this.declarations.find(scope, {
      declarationId: message.authorizingDeclaration.declarationId,
      cloneId: message.authorizingDeclaration.cloneId,
      worktreeId: message.authorizingDeclaration.worktreeId,
    });
    if (!active || active.status !== 'declared') {
      throw new StorageDeniedError('authorizing declaration is unknown or withdrawn');
    }
    if (active.declaration.declarationRevision !== message.authorizingDeclaration.declarationRevision) {
      throw new StorageDeniedError(
        `stale declaration revision ${message.authorizingDeclaration.declarationRevision} (current is ${active.declaration.declarationRevision})`,
      );
    }
  }

  /** Write class 7: `generation-publish` — separate neutral completion & publication. */
  async completeGeneration(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    message: LiveGenerationCompletionMessage,
    fencingToken: ScopeFencingTokenDto,
    options: CompleteLiveGenerationOptions = {},
  ): Promise<LiveGenerationCompletionOutcome> {
    this.#verifyCompletionMessage(scope, message);

    const writerFence = this.#assertScopeFenceAndDeclaration(scope, grant, fencingToken, {
      view: message.view,
      cloneId: message.scope.clone,
      worktreeId: message.scope.worktree,
      operation: 'publish',
    });

    const session = this.#loadSession(scope, message.producerGenerationId);
    if (!session) {
      throw new StorageInvalidCommandError(`unknown producer generation ${message.producerGenerationId}`);
    }
    if (session.publishedOutcome) {
      return Object.freeze({ ...session.publishedOutcome });
    }

    const bound = this.#bind(grant);
    const sealBudget = options.sealBudget ?? 1000;

    if (message.completionState === 'aborted') {
      const genPort = bound.generationsExact(LIVE_GENERATIONS_V1_CLAIM);
      await genPort.abort(session.handle, { fence: writerFence });
      return Object.freeze({
        controlVersion: LIVE_GENERATION_CONTROL_VERSION,
        kind: 'generation-completion-outcome',
        authority: STORAGE_KERNEL_AUTHORITY,
        status: 'aborted',
        published: false,
        producerGenerationId: message.producerGenerationId,
        completionMessageDigest: message.messageDigest,
        view: message.view,
        scope: message.scope,
        reason: message.abortReason ?? 'producer-aborted',
        abortedAt: this.#nowMs(),
        storageGenerationId: session.handle.generation,
        storeIncarnation: this.kernel.incarnation,
      });
    }

    try {
      const pubReceipt = await this.#stageManifestAndPublish(
        bound,
        session.handle,
        session.viewName,
        session.stagedKeys,
        session.tombstonedKeys,
        message,
        writerFence,
        sealBudget,
      );
      const outcome: LiveGenerationCompletionOutcome = Object.freeze({
        controlVersion: LIVE_GENERATION_CONTROL_VERSION,
        kind: 'generation-completion-outcome',
        authority: STORAGE_KERNEL_AUTHORITY,
        status: 'published',
        published: true,
        producerGenerationId: message.producerGenerationId,
        completionMessageDigest: message.messageDigest,
        view: message.view,
        scope: message.scope,
        storageGenerationId: pubReceipt.generation,
        storeIncarnation: this.kernel.incarnation,
        pointerVersion: pubReceipt.pointerVersion,
        publicationReceiptId: pubReceipt.receipt,
        publishedAt: this.#nowMs(),
      });
      this.#saveSession(scope, message.producerGenerationId, {
        ...session,
        publishedOutcome: outcome,
      });
      return outcome;
    } catch (error) {
      if (options.allowRebase && error instanceof StorageCasConflictError) {
        return this.rebaseGeneration(
          scope,
          grant,
          {
            producerGenerationId: message.producerGenerationId,
            view: message.view,
            cloneId: message.scope.clone,
            worktreeId: message.scope.worktree,
            completionMessage: message,
            rebaseOptions: options.rebaseOptions,
            workBudget: options.workBudget,
            sealBudget,
          },
          fencingToken,
        );
      }
      throw error;
    }
  }

  /**
   * Bounded generation rebase & caller recovery (SPEC_L3A §12.2 Rule 2.5).
   * Preserves newer published observations, never resurrects tombstones,
   * never mutates or invalidates leased pins, and retries idempotently.
   */
  async rebaseGeneration(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    input: LiveRebaseInput,
    fencingToken: ScopeFencingTokenDto,
  ): Promise<LiveRebaseOutcome> {
    this.#verifyCompletionMessage(scope, input.completionMessage);
    const writerFence = this.#assertScopeFenceAndDeclaration(scope, grant, fencingToken, {
      view: input.view,
      cloneId: input.cloneId,
      worktreeId: input.worktreeId,
      operation: 'publish',
    });

    const session = this.#loadSession(scope, input.producerGenerationId);
    if (!session) {
      throw new StorageInvalidCommandError(`unknown producer generation ${input.producerGenerationId} for rebase`);
    }
    if (session.publishedOutcome) {
      return Object.freeze({
        ...session.publishedOutcome,
        rebasedFrom: session.rebasedFrom,
        droppedRecords: session.lastDroppedRecords,
        droppedMemberships: session.lastDroppedMemberships,
        droppedProjections: session.lastDroppedProjections,
      });
    }

    const bound = this.#bind(grant);
    const genPort = bound.generationsExact(LIVE_GENERATIONS_V1_CLAIM);
    const sealBudget = input.sealBudget ?? 1000;

    const rebaseRes = await genPort.rebase(
      session.handle,
      {
        ...(input.rebaseOptions ?? {}),
        producerGenerationId: input.producerGenerationId,
      },
      {
        fence: writerFence,
        ...(input.workBudget ? { workBudget: input.workBudget } : {}),
      },
    );

    let activeHandle: GenerationHandle;
    let droppedRecords: readonly string[] = [];
    let droppedMemberships: readonly string[] = [];
    let droppedProjections: readonly string[] = [];
    let rebasedFrom: string | null = session.handle.generation;

    if (rebaseRes.outcome === 'rebased') {
      droppedRecords = rebaseRes.droppedRecords;
      droppedMemberships = rebaseRes.droppedMemberships;
      droppedProjections = rebaseRes.droppedProjections;
      rebasedFrom = rebaseRes.rebasedFrom;

      if (rebaseRes.state === 'published' || rebaseRes.state === 'superseded') {
        const existingReceipt = await genPort.receipt(session.viewName, rebaseRes.generation);
        const committedOutcome: LiveGenerationCompletionOutcome = Object.freeze({
          controlVersion: LIVE_GENERATION_CONTROL_VERSION,
          kind: 'generation-completion-outcome',
          authority: STORAGE_KERNEL_AUTHORITY,
          status: 'published',
          published: true,
          producerGenerationId: input.producerGenerationId,
          completionMessageDigest: input.completionMessage.messageDigest,
          view: input.view,
          scope: input.completionMessage.scope,
          storageGenerationId: rebaseRes.generation,
          storeIncarnation: this.kernel.incarnation,
          pointerVersion: existingReceipt?.pointerVersion ?? rebaseRes.base.pointerVersion + 1,
          publicationReceiptId: existingReceipt?.receipt ?? '',
          publishedAt: this.#nowMs(),
        });
        this.#saveSession(scope, input.producerGenerationId, {
          ...session,
          handle: Object.freeze({ view: rebaseRes.view, generation: rebaseRes.generation, base: rebaseRes.base }),
          publishedOutcome: committedOutcome,
          lastDroppedRecords: droppedRecords,
          lastDroppedMemberships: droppedMemberships,
          lastDroppedProjections: droppedProjections,
          rebasedFrom,
        });
        return Object.freeze({
          ...committedOutcome,
          rebasedFrom,
          droppedRecords,
          droppedMemberships,
          droppedProjections,
        });
      }
      activeHandle = Object.freeze({ view: rebaseRes.view, generation: rebaseRes.generation, base: rebaseRes.base });
    } else {
      // retired-unavailable: Rule 2.5 keys on result.tip
      const tip = rebaseRes.tip;
      if (tip.state === 'published' || tip.state === 'superseded') {
        const existingReceipt = await genPort.receipt(session.viewName, tip.generation);
        const committedOutcome: LiveGenerationCompletionOutcome = Object.freeze({
          controlVersion: LIVE_GENERATION_CONTROL_VERSION,
          kind: 'generation-completion-outcome',
          authority: STORAGE_KERNEL_AUTHORITY,
          status: 'published',
          published: true,
          producerGenerationId: input.producerGenerationId,
          completionMessageDigest: input.completionMessage.messageDigest,
          view: input.view,
          scope: input.completionMessage.scope,
          storageGenerationId: tip.generation,
          storeIncarnation: this.kernel.incarnation,
          pointerVersion: existingReceipt?.pointerVersion ?? 0,
          publicationReceiptId: existingReceipt?.receipt ?? '',
          publishedAt: this.#nowMs(),
        });
        this.#saveSession(scope, input.producerGenerationId, {
          ...session,
          publishedOutcome: committedOutcome,
        });
        return Object.freeze({
          ...committedOutcome,
          rebasedFrom: rebaseRes.rebasedFrom,
          droppedRecords: [],
          droppedMemberships: [],
          droppedProjections: [],
        });
      }
      if (!tip.handle) {
        return Object.freeze({
          controlVersion: LIVE_GENERATION_CONTROL_VERSION,
          kind: 'generation-completion-outcome',
          authority: STORAGE_KERNEL_AUTHORITY,
          status: 'aborted',
          published: false,
          producerGenerationId: input.producerGenerationId,
          completionMessageDigest: input.completionMessage.messageDigest,
          view: input.view,
          scope: input.completionMessage.scope,
          reason: rebaseRes.retiredReason,
          abortedAt: this.#nowMs(),
          storageGenerationId: tip.generation,
          storeIncarnation: this.kernel.incarnation,
          rebasedFrom: rebaseRes.rebasedFrom,
          droppedRecords: [],
          droppedMemberships: [],
          droppedProjections: [],
        });
      }
      activeHandle = tip.handle;
    }

    // Rule 4.5: exclude dropped keys so we NEVER resurrect stale mutable values or tombstoned keys!
    const droppedSet = new Set(droppedRecords);
    const survivingStagedKeys = session.stagedKeys.filter((k) => !droppedSet.has(k));
    const survivingTombstonedKeys = session.tombstonedKeys.filter((k) => !droppedSet.has(k));

    const pubReceipt = await this.#stageManifestAndPublish(
      bound,
      activeHandle,
      session.viewName,
      survivingStagedKeys,
      survivingTombstonedKeys,
      input.completionMessage,
      writerFence,
      sealBudget,
    );

    const outcome: LiveGenerationCompletionOutcome = Object.freeze({
      controlVersion: LIVE_GENERATION_CONTROL_VERSION,
      kind: 'generation-completion-outcome',
      authority: STORAGE_KERNEL_AUTHORITY,
      status: 'published',
      published: true,
      producerGenerationId: input.producerGenerationId,
      completionMessageDigest: input.completionMessage.messageDigest,
      view: input.view,
      scope: input.completionMessage.scope,
      storageGenerationId: pubReceipt.generation,
      storeIncarnation: this.kernel.incarnation,
      pointerVersion: pubReceipt.pointerVersion,
      publicationReceiptId: pubReceipt.receipt,
      publishedAt: this.#nowMs(),
    });

    this.#saveSession(scope, input.producerGenerationId, {
      ...session,
      handle: activeHandle,
      stagedKeys: survivingStagedKeys,
      tombstonedKeys: survivingTombstonedKeys,
      publishedOutcome: outcome,
      lastDroppedRecords: droppedRecords,
      lastDroppedMemberships: droppedMemberships,
      lastDroppedProjections: droppedProjections,
      rebasedFrom,
    });

    return Object.freeze({
      ...outcome,
      rebasedFrom,
      droppedRecords,
      droppedMemberships,
      droppedProjections,
    });
  }

  async readCurrentRecord(
    _scope: StorageScope,
    grant: ScopeGrant<unknown>,
    view: string,
    key: string,
  ): Promise<string | null> {
    const bound = this.#bind(grant);
    const genPort = bound.generationsExact(LIVE_GENERATIONS_V1_CLAIM);
    return genPort.readRecord(view, key);
  }

  async viewPointer(
    _scope: StorageScope,
    grant: ScopeGrant<unknown>,
    view: string,
  ): Promise<{ readonly generation: string | null; readonly version: number; readonly metadata: string | null }> {
    const bound = this.#bind(grant);
    const genPort = bound.generationsExact(LIVE_GENERATIONS_V1_CLAIM);
    return genPort.pointer(view);
  }

  /**
   * Row 19 (P1-S): Deliver a PR synchronization batch and record typed PR
   * mapping receipts while keeping metadata cursors strictly independent of
   * private object-acquisition jobs (SPEC_LIVE §5; plan/09 P1-S).
   */
  async deliverPrSyncBatch(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    batch: LiveFactBatchDto,
    fencingToken: ScopeFencingTokenDto,
    options: DeliverLiveBatchOptions = {},
  ): Promise<LivePrMappingReceipt> {
    const observedPullRequests: LivePrObservedSummary[] = [];
    const acknowledgedObjectAcquisitions: LivePrAcknowledgedAcquisition[] = [];
    const pendingOrFailedObjectJobs: LivePrObjectJobDto[] = [];
    const attributionSummaries: LivePrAttributionSummary[] = [];
    const cursorsToRecord: LivePrSyncCursorDto[] = [];
    const jobsToRecord: { readonly job: LivePrObjectJobDto; readonly acknowledged: boolean }[] = [];

    for (const fact of batch.facts) {
      const kind = classifyLiveFactKind(fact);
      if (kind === 'pr-observation') {
        const obs = fact as LivePullRequestObservationFactDto;
        observedPullRequests.push(
          Object.freeze({
            repositoryOwner: obs.repositoryOwner,
            repositoryRepo: obs.repositoryRepo,
            prNumber: obs.number,
            observationId: obs.observationId,
            headOid: Object.freeze({ ...obs.headOid }),
          }),
        );
      } else if (kind === 'pr-attribution') {
        const attr = fact as LivePrAttributionFactDto;
        if (attr.status === 'complete' && (attr.baseOid === null || attr.mergeBaseOids.length === 0)) {
          throw new StorageInvalidCommandError(
            'complete PR attribution requires a non-null baseOid and at least one mergeBaseOid',
          );
        }
        attributionSummaries.push(
          Object.freeze({
            repositoryOwner: attr.repositoryOwner,
            repositoryRepo: attr.repositoryRepo,
            prNumber: attr.prNumber,
            status: attr.status,
            reason: attr.reason,
          }),
        );
      } else if (kind === 'progress') {
        const prog = fact as LiveProgressFactDto;
        if (prog.progressKind === 'pr-cursor') {
          cursorsToRecord.push(prog.cursor);
        } else if (prog.progressKind === 'pr-object-job') {
          const job = prog.job;
          if (job.state === 'acquired') {
            const oidMatch =
              job.acquiredOid !== null &&
              job.acquiredOid !== undefined &&
              job.acquiredOid.algorithm === job.headOid.algorithm &&
              job.acquiredOid.oid === job.headOid.oid;
            if (!oidMatch || (job.lastError !== null && job.lastError !== undefined)) {
              throw new StorageInvalidCommandError(
                `PR #${job.prNumber} object acquisition cannot be acknowledged without exact observed headOid and zero error`,
              );
            }
            acknowledgedObjectAcquisitions.push(
              Object.freeze({
                repositoryOwner: job.repositoryOwner,
                repositoryRepo: job.repositoryRepo,
                prNumber: job.prNumber,
                headOid: Object.freeze({ ...job.headOid }),
                acquiredOid: Object.freeze({ ...job.acquiredOid! }),
              }),
            );
            jobsToRecord.push({ job, acknowledged: true });
          } else {
            pendingOrFailedObjectJobs.push(Object.freeze({ ...job }));
            jobsToRecord.push({ job, acknowledged: false });
          }
        }
      }
    }

    const batchReceipt = await this.deliverBatch(scope, grant, batch, fencingToken, options);
    const writerFence = writerFenceFromToken(fencingToken);
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();

    if (cursorsToRecord.length > 0 || jobsToRecord.length > 0) {
      this.#withImmediateTx(() => {
        this.kernel.fences!.verifyFence(scope, grant.principalId, writerFence, this.kernel.incarnation);
        for (const cursor of cursorsToRecord) {
          const repoKey = `${cursor.repositoryOwner}/${cursor.repositoryRepo}`;
          this.kernel.engine.db
            .prepare(
              `INSERT INTO cm_live_pr_cursors(scope_key, repo_key, cursor_json, updated_at)
               VALUES(?, ?, ?, ?)
               ON CONFLICT(scope_key, repo_key) DO UPDATE SET
                 cursor_json = excluded.cursor_json, updated_at = excluded.updated_at`,
            )
            .run(scopeKey, repoKey, JSON.stringify(cursor), nowIso);
        }
        for (const { job, acknowledged } of jobsToRecord) {
          const repoKey = `${job.repositoryOwner}/${job.repositoryRepo}`;
          const headOidKey = `${job.headOid.algorithm}:${job.headOid.oid}`;
          this.kernel.engine.db
            .prepare(
              `INSERT INTO cm_live_pr_object_jobs(
                 scope_key, repo_key, pr_number, head_oid_key, state, acknowledged, job_json, updated_at
               ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(scope_key, repo_key, pr_number, head_oid_key) DO UPDATE SET
                 state = excluded.state,
                 acknowledged = excluded.acknowledged,
                 job_json = excluded.job_json,
                 updated_at = excluded.updated_at`,
            )
            .run(
              scopeKey,
              repoKey,
              job.prNumber,
              headOidKey,
              job.state,
              acknowledged ? 1 : 0,
              JSON.stringify(job),
              nowIso,
            );
        }
      });
    }

    return Object.freeze({
      batchReceipt,
      metadataCursorRecorded: cursorsToRecord.length > 0,
      observedPullRequests: Object.freeze(observedPullRequests),
      acknowledgedObjectAcquisitions: Object.freeze(acknowledgedObjectAcquisitions),
      pendingOrFailedObjectJobs: Object.freeze(pendingOrFailedObjectJobs),
      attributionSummaries: Object.freeze(attributionSummaries),
    });
  }

  getPrMetadataCursor(
    scope: StorageScope,
    repositoryOwner: string,
    repositoryRepo: string,
  ): LivePrSyncCursorDto | null {
    this.kernel.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const repoKey = `${repositoryOwner}/${repositoryRepo}`;
    const row = this.kernel.engine.db
      .prepare('SELECT cursor_json AS cursorJson FROM cm_live_pr_cursors WHERE scope_key = ? AND repo_key = ?')
      .get(scopeKey, repoKey) as { cursorJson: string } | undefined;
    return row ? Object.freeze(JSON.parse(row.cursorJson) as LivePrSyncCursorDto) : null;
  }

  listPrObjectJobs(
    scope: StorageScope,
    repositoryOwner: string,
    repositoryRepo: string,
  ): readonly DurablePrObjectJobRecord[] {
    this.kernel.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const repoKey = `${repositoryOwner}/${repositoryRepo}`;
    const rows = this.kernel.engine.db
      .prepare(
        `SELECT job_json AS jobJson, acknowledged, updated_at AS updatedAt
         FROM cm_live_pr_object_jobs
         WHERE scope_key = ? AND repo_key = ?
         ORDER BY pr_number ASC, head_oid_key ASC`,
      )
      .all(scopeKey, repoKey) as unknown as readonly {
      jobJson: string;
      acknowledged: number;
      updatedAt: string;
    }[];
    return Object.freeze(
      rows.map((r) =>
        Object.freeze({
          ...(JSON.parse(r.jobJson) as LivePrObjectJobDto),
          acknowledged: Number(r.acknowledged) === 1,
          updatedAt: r.updatedAt,
        }),
      ),
    );
  }
}

export const classifyFactKind = classifyLiveFactKind;
