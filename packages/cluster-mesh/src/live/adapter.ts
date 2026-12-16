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
  StorageUnavailableError,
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
  verifyGenerationCompletionMessage,
  type BatchManifestEntryDto,
  type CodeRelationFactDto,
  type LiveBatchDeliveryReceipt,
  type LiveChangedFileFactDto,
  type LiveCommitFactDto,
  type LiveFactBatchDto,
  type LiveGenerationCompletionMessage,
  type LiveGenerationCompletionOutcome,
  type LiveLocalSnapshotFactDto,
  type LivePrAttributionFactDto,
  type LiveProgressFactDto,
  type LivePrObjectJobDto,
  type LivePrSyncCursorDto,
  type LivePullRequestObservationFactDto,
  type LiveQualifiedOid,
  type LiveRefStateFactDto,
  type LiveViewKind,
  type ScopeFencingTokenDto,
} from './codecs.js';
import type { LiveDeclarationRegistry, LiveFenceBindingRow } from './declarations.js';
import {
  committedViewName,
  LIVE_GENERATION_DESCRIPTOR,
  LIVE_GENERATIONS_V1_CLAIM,
  LIVE_INDEX_CHUNK_SIZE,
  LIVE_INDEX_META_KEY,
  LIVE_MANIFEST_RECORD_KEY,
  LIVE_MODULE_ID,
  liveIndexChunkKey,
  privateViewName,
} from './descriptor.js';

export interface VerifyLiveFenceExpected {
  readonly principalId?: string;
  readonly view?: LiveViewKind;
  readonly viewName?: string;
  readonly cloneId?: string;
  readonly worktreeId?: string;
  readonly declarationId?: string;
  readonly declarationRevision?: number;
}

export type VerifyLiveFenceInTxFn = (
  scope: StorageScope,
  fence: WriterFence | null | undefined,
  op: 'write' | 'publish' | 'maintain',
  expected?: VerifyLiveFenceExpected,
) => LiveFenceBindingRow | null;

export interface LiveWriteHookOptions {
  /** Test seam invoked after admission and before the linearizing SQLite commit. */
  readonly beforeCommitHook?: () => void | Promise<void>;
}

export interface DeliverLiveBatchOptions extends LiveWriteHookOptions {
  readonly finalBatch?: boolean;
  readonly observationFrontier?: GenerationObservationFrontier;
  /** Test seam to simulate crash/interruption after staging before receipt/session commit. */
  readonly injectFailureAfterStage?: boolean;
}

export interface LiveEvictedRebuildContext {
  readonly view: string;
  readonly baseGeneration: string | null;
  readonly basePointerVersion: number;
  readonly droppedRecords: readonly string[];
  readonly droppedMemberships: readonly string[];
  readonly droppedProjections: readonly string[];
  readonly currentRecord: (key: string) => Promise<string | null>;
  readonly currentProjection: (key: string) => Promise<string | null>;
}

export interface LiveEvictedRebuildPlan {
  readonly records?: Readonly<Record<string, string | null>>;
  readonly memberships?: Readonly<Record<string, boolean>>;
  readonly projections?: Readonly<Record<string, string | null>>;
  readonly relationships?: readonly RelationshipChange[];
  readonly observationFrontier?: GenerationObservationFrontier;
}

export type LiveEvictedRebuildFn = (
  ctx: LiveEvictedRebuildContext,
) => Promise<LiveEvictedRebuildPlan | null> | LiveEvictedRebuildPlan | null;

export interface CompleteLiveGenerationOptions extends LiveWriteHookOptions {
  readonly allowRebase?: boolean;
  readonly sealBudget?: number;
  readonly rebaseOptions?: GenerationRebaseOptions;
  readonly workBudget?: RebaseWorkBudget;
  /**
   * Rule 4.5 rebuild-or-abort callback invoked when rebase evicts closures. When it is omitted an
   * evicting rebase aborts and releases the lineage; returning an empty plan accepts the drop.
   */
  readonly rebuildEvicted?: LiveEvictedRebuildFn;
  /** Maximum consecutive rebase hops on repeated CAS conflicts (default 8). */
  readonly maxRebaseAttempts?: number;
  /** Test seam invoked after rebase succeeds and before sealing/publishing the successor. */
  readonly onRebasedBeforePublish?: (handle: GenerationHandle) => void | Promise<void>;
  /** Test seam to simulate uncertain commit outcome (throws unavailable AFTER SQLite publish commits). */
  readonly injectUncertainPublishAfterCommit?: boolean;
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
  readonly rebuildEvicted?: LiveEvictedRebuildFn;
  readonly maxRebaseAttempts?: number;
  readonly onRebasedBeforePublish?: (handle: GenerationHandle) => void | Promise<void>;
  readonly injectUncertainPublishAfterCommit?: boolean;
}

export interface RepairLiveRelationsOptions extends LiveWriteHookOptions {
  readonly observationFrontier?: GenerationObservationFrontier;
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

interface StoredLastRebaseRequest {
  readonly predecessorHandle: GenerationHandle;
  readonly options: GenerationRebaseOptions;
}

interface StoredGenerationSession {
  readonly viewKind: LiveViewKind;
  readonly viewName: string;
  readonly scope: {
    readonly tenant: string;
    readonly clone: string;
    readonly worktree?: string;
  };
  readonly declarationId: string;
  readonly cloneId: string;
  readonly worktreeId: string;
  readonly handle: GenerationHandle;
  readonly batches: readonly BatchManifestEntryDto[];
  readonly stagedKeys: readonly string[];
  readonly tombstonedKeys: readonly string[];
  readonly receiptIds: readonly string[];
  readonly publishedOutcome: LiveGenerationCompletionOutcome | null;
  readonly lastRebaseRequest?: StoredLastRebaseRequest | null;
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

/**
 * A durable batch receipt replays only for the lineage that actually manifests it. A confirmed abort
 * leaves the receipt behind while discarding the session, so the identical batch must re-stage into
 * the fresh lineage instead of short-circuiting on the receipt alone.
 */
const manifestsBatch = (session: StoredGenerationSession, receipt: LiveBatchDeliveryReceipt): boolean =>
  session.batches.some(
    (entry) =>
      entry.batchId === receipt.batchId &&
      entry.batchDigest === receipt.batchDigest &&
      entry.receiptId === receipt.receiptId &&
      entry.byteLength === receipt.byteLength,
  );

export class LiveStorageAdapter {
  private readonly scopeWriteQueues = new Map<string, Promise<void>>();
  private readonly verifyFenceInTx: VerifyLiveFenceInTxFn;

  constructor(
    private readonly kernel: SqliteKernel,
    private readonly declarations: LiveDeclarationRegistry,
    private readonly clock: () => string = () => new Date().toISOString(),
    verifyFenceInTx?: VerifyLiveFenceInTxFn,
  ) {
    this.verifyFenceInTx = verifyFenceInTx ?? ((scope, fence, op, expected) => this.#defaultVerifyFenceInTx(scope, fence, op, expected));
    this.#ensureSchema();
  }

  async #withScopeWriteLock<T>(scopeKey: string, work: () => Promise<T>): Promise<T> {
    const previous = this.scopeWriteQueues.get(scopeKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(
      () => next,
      () => next,
    );
    this.scopeWriteQueues.set(scopeKey, tail);
    await previous.catch(() => undefined);
    try {
      return await work();
    } finally {
      release();
      if (this.scopeWriteQueues.get(scopeKey) === tail) {
        this.scopeWriteQueues.delete(scopeKey);
      }
    }
  }

  #defaultVerifyFenceInTx(
    scope: StorageScope,
    fence: WriterFence | null | undefined,
    op: 'write' | 'publish' | 'maintain',
    expected?: VerifyLiveFenceExpected,
  ): LiveFenceBindingRow | null {
    if (!fence || !this.kernel.fences) {
      throw new StorageDeniedError('durable writer fence is required');
    }
    const row = this.kernel.fences.inspectFence(scope, fence.fenceId);
    if (!row) {
      throw new StorageDeniedError('unknown writer fence lane');
    }
    if (op === 'maintain') {
      this.kernel.fences.verifyFence(scope, row.ownerId, fence, this.kernel.incarnation);
      return null;
    }
    const binding = this.declarations.findFenceBinding(scope, fence.fenceId);
    if (!binding || binding.revoked || binding.epoch !== fence.epoch || binding.expiresAtMs <= this.#nowMs()) {
      throw new StorageDeniedError('writer fence binding is missing, revoked, or expired');
    }
    if (expected?.principalId !== undefined && binding.principalId !== expected.principalId) {
      throw new StorageDeniedError('writer fence principal mismatch');
    }
    if (expected?.view !== undefined && binding.viewKind !== expected.view) {
      throw new StorageDeniedError('writer fence view mismatch');
    }
    if (expected?.viewName !== undefined && binding.viewName !== expected.viewName) {
      throw new StorageDeniedError('writer fence view name mismatch');
    }
    if (expected?.cloneId !== undefined && binding.cloneId !== expected.cloneId) {
      throw new StorageDeniedError('writer fence clone mismatch');
    }
    if (expected?.worktreeId !== undefined && binding.viewKind === 'private' && binding.worktreeId !== expected.worktreeId) {
      throw new StorageDeniedError('writer fence worktree mismatch');
    }
    if (expected?.declarationId !== undefined && binding.declarationId !== expected.declarationId) {
      throw new StorageDeniedError('writer fence declaration mismatch');
    }
    if (expected?.declarationRevision !== undefined && binding.declarationRevision !== expected.declarationRevision) {
      throw new StorageDeniedError('writer fence declaration revision mismatch');
    }
    this.kernel.fences.verifyFence(scope, binding.principalId, fence, this.kernel.incarnation);
    const active = this.declarations.find(scope, {
      declarationId: binding.declarationId,
      cloneId: binding.cloneId,
      worktreeId: binding.worktreeId,
    });
    if (!active || active.status !== 'declared' || active.declaration.declarationRevision !== binding.declarationRevision) {
      throw new StorageDeniedError('authorizing declaration is inactive or stale');
    }
    return binding;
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
      CREATE TABLE IF NOT EXISTS cm_live_batch_intents (
        scope_key TEXT NOT NULL,
        batch_id TEXT NOT NULL,
        producer_generation_id TEXT NOT NULL,
        view_name TEXT NOT NULL,
        batch_digest TEXT NOT NULL,
        byte_length INTEGER NOT NULL,
        receipt_id TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        final_batch INTEGER,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, batch_id)
      );
      CREATE INDEX IF NOT EXISTS idx_cm_live_batch_intents_gen
        ON cm_live_batch_intents(scope_key, producer_generation_id, status);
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
      readonly declarationId?: string;
      readonly declarationRevision?: number;
      readonly operation: 'write' | 'publish' | 'maintain';
    },
  ): { readonly writerFence: WriterFence; readonly binding: LiveFenceBindingRow; readonly viewName: string } {
    const bound = this.#bind(grant);
    bound.requireOperation(expected.operation);

    const viewName =
      expected.view === 'private'
        ? privateViewName(expected.cloneId, expected.worktreeId!)
        : committedViewName(expected.cloneId);

    const writerFence = writerFenceFromToken(token);
    const binding = this.verifyFenceInTx(scope, writerFence, expected.operation, {
      principalId: grant.principalId,
      view: expected.view,
      viewName,
      cloneId: expected.cloneId,
      worktreeId: expected.worktreeId,
      declarationId: expected.declarationId,
      declarationRevision: expected.declarationRevision,
    });
    if (!binding) {
      throw new StorageDeniedError('writer operation requires a declaration-bound live fencing token');
    }

    const tokenCheck = validateLiveFencingToken(token, {
      tenant: scope.tenantId,
      clone: expected.cloneId,
      worktree: expected.worktreeId,
      view: expected.view,
      incarnation: this.kernel.incarnation,
      declarationRevision: binding.declarationRevision,
      nowMs: this.#nowMs(),
    });
    if (!tokenCheck.ok) {
      throw new StorageDeniedError(`fencing token rejected: ${tokenCheck.errors.join('; ')}`);
    }

    return { writerFence, binding, viewName };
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

  #clearSession(
    scope: StorageScope,
    producerGenerationId: string,
    abortedOutcome?: {
      readonly message: LiveGenerationCompletionMessage;
      readonly outcome: LiveGenerationCompletionOutcome;
    },
  ): void {
    const scopeKey = backendScopeKey(scope);
    this.#withImmediateTx(() => {
      // Record the durable aborted outcome inside the clear transaction so a crash can never
      // leave a released lineage without its replayable aborted receipt.
      if (abortedOutcome) {
        this.#recordAbortedOutcome(scope, abortedOutcome.message, abortedOutcome.outcome);
      }
      this.kernel.engine.db
        .prepare(
          `DELETE FROM cm_live_generation_sessions
           WHERE scope_key = ? AND producer_generation_id = ?`,
        )
        .run(scopeKey, producerGenerationId);
      this.kernel.engine.db
        .prepare(
          `DELETE FROM cm_live_batch_intents
           WHERE scope_key = ? AND producer_generation_id = ? AND status = 'staging'`,
        )
        .run(scopeKey, producerGenerationId);
    });
  }

  #abortedCompletionKey(producerGenerationId: string): string {
    return `completion-aborted:${producerGenerationId}`;
  }

  /**
   * A released lineage cannot be resumed or published: drop the session and record the durable
   * aborted outcome so the completion replay stays idempotent instead of degrading into a lineage
   * error.
   */
  #releasedAbortOutcome(
    scope: StorageScope,
    message: LiveGenerationCompletionMessage,
    session: StoredGenerationSession,
  ): LiveGenerationCompletionOutcome {
    const releasedOutcome: LiveGenerationCompletionOutcome = Object.freeze({
      controlVersion: LIVE_GENERATION_CONTROL_VERSION,
      kind: 'generation-completion-outcome',
      authority: STORAGE_KERNEL_AUTHORITY,
      status: 'aborted',
      published: false,
      producerGenerationId: message.producerGenerationId,
      completionMessageDigest: message.messageDigest,
      view: message.view,
      scope: message.scope,
      reason: 'aborted-released',
      abortedAt: this.#nowMs(),
      storageGenerationId: session.handle.generation,
      storeIncarnation: this.kernel.incarnation,
    });
    this.#clearSession(scope, message.producerGenerationId, { message, outcome: releasedOutcome });
    return releasedOutcome;
  }

  /**
   * A confirmed abort discards the session, so the durable aborted outcome is what keeps a completion
   * replay idempotent instead of degrading into `unknown producer generation`.
   */
  #recordAbortedOutcome(
    scope: StorageScope,
    message: LiveGenerationCompletionMessage,
    outcome: LiveGenerationCompletionOutcome,
  ): void {
    this.kernel.engine.db
      .prepare(
        `INSERT INTO cm_idempotence_receipts(scope_key, operation_key, input_digest, result_receipt, recorded_at)
         VALUES(?, ?, ?, ?, ?)
         ON CONFLICT(scope_key, operation_key) DO UPDATE SET
           input_digest = excluded.input_digest,
           result_receipt = excluded.result_receipt,
           recorded_at = excluded.recorded_at`,
      )
      .run(
        backendScopeKey(scope),
        this.#abortedCompletionKey(message.producerGenerationId),
        message.messageDigest,
        JSON.stringify(outcome),
        this.clock(),
      );
  }

  #loadAbortedOutcome(
    scope: StorageScope,
    message: LiveGenerationCompletionMessage,
  ): LiveGenerationCompletionOutcome | null {
    const row = this.kernel.purge!.findIdempotenceReceipt(
      scope,
      this.#abortedCompletionKey(message.producerGenerationId),
    );
    if (!row) return null;
    if (row.inputDigest !== message.messageDigest) {
      throw new StorageIdempotencyConflictError(
        `aborted completion replay for ${message.producerGenerationId} has conflicting messageDigest`,
      );
    }
    return Object.freeze(JSON.parse(row.resultReceipt) as LiveGenerationCompletionOutcome);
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

  /**
   * Publish witness of a producer lineage: the storage generation THIS attempt durably published,
   * or null while it has not published the generation currently on its view. Recovery compares it
   * with the generation currently published on the view, so a prepared operation is only completed
   * by the attempt that actually published the successor — a snapshot id alone is
   * content-and-capture derived and cannot tell two attempts at the same capture apart.
   *
   * The witness is the producer tag in the view metadata: `#stageManifestAndPublish` passes it as
   * the publish input, so `publishGeneration` commits it in the SAME SQLite transaction as the
   * generation and the view pointer. The session's `publishedOutcome` is deliberately never read
   * here: it is written afterwards in a second transaction, so a crash in the uncertain-publish
   * window (publish committed, session not yet saved) would lose the witness and recovery would
   * discard an op whose successor DID publish. The session load only routes the producer to its
   * view (bound before publish); the decision comes from the publish transaction itself.
   */
  async publishedGenerationForProducer(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    producerGenerationId: string,
  ): Promise<string | null> {
    const session = this.#loadSession(scope, producerGenerationId);
    if (!session) return null;
    const bound = this.#bind(grant);
    const genPort = bound.generationsExact(LIVE_GENERATIONS_V1_CLAIM);
    const ptr = await genPort.pointer(session.viewName);
    if (!ptr.generation || !ptr.metadata) return null;
    let taggedProducer: unknown;
    try {
      taggedProducer = (JSON.parse(ptr.metadata) as { producerGenerationId?: unknown }).producerGenerationId;
    } catch {
      return null;
    }
    return taggedProducer === producerGenerationId ? ptr.generation : null;
  }

  /** Write class 1: `fact` — durable batch reception (distinct from publication). */
  async deliverBatch(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    batch: LiveFactBatchDto,
    fencingToken: ScopeFencingTokenDto,
    options: DeliverLiveBatchOptions = {},
  ): Promise<LiveBatchDeliveryReceipt> {
    const res = await this.#deliverBatchCore(scope, grant, batch, fencingToken, options);
    return res.receipt;
  }

  async #deliverBatchCore(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    batch: LiveFactBatchDto,
    fencingToken: ScopeFencingTokenDto,
    options: DeliverLiveBatchOptions = {},
    inCommitTx?: (receipt: LiveBatchDeliveryReceipt, nowIso: string) => void,
  ): Promise<{ readonly receipt: LiveBatchDeliveryReceipt; readonly replayed: boolean }> {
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

    const scopeKey = backendScopeKey(scope);
    return this.#withScopeWriteLock(scopeKey, async () => {
      const { writerFence, binding, viewName } = this.#assertScopeFenceAndDeclaration(scope, grant, fencingToken, {
        view: viewKind,
        cloneId: batch.scope.clone,
        worktreeId: batch.scope.worktree,
        operation: 'write',
      });

      const expectedFence: VerifyLiveFenceExpected = {
        principalId: grant.principalId,
        view: viewKind,
        viewName,
        cloneId: batch.scope.clone,
        worktreeId: batch.scope.worktree,
        declarationId: binding.declarationId,
        declarationRevision: binding.declarationRevision,
      };

      if (options.beforeCommitHook) {
        await options.beforeCommitHook();
      }

      // Step A: Atomically verify bound fence, check duplicate receipt, and prepare/recover durable batch intent
      const prepared = this.#withImmediateTx(():
        | { readonly kind: 'committed'; readonly receipt: LiveBatchDeliveryReceipt }
        | {
            readonly kind: 'stage';
            readonly receiptId: string;
            readonly receivedAt: number;
            readonly existingSession: StoredGenerationSession | null;
          } => {
        this.verifyFenceInTx(scope, writerFence, 'write', expectedFence);

        const existingRow = this.kernel.engine.db
          .prepare(
            `SELECT input_digest AS inputDigest, result_receipt AS resultReceipt
             FROM cm_idempotence_receipts WHERE scope_key = ? AND operation_key = ?`,
          )
          .get(scopeKey, `batch:${batch.batchId}`) as { inputDigest: string; resultReceipt: string } | undefined;
        if (existingRow && existingRow.inputDigest !== encoded.batchDigest) {
          throw new StorageIdempotencyConflictError(
            `batch ${batch.batchId} already received with different bytes/digest`,
          );
        }
        const replayReceipt = existingRow
          ? Object.freeze(JSON.parse(existingRow.resultReceipt) as LiveBatchDeliveryReceipt)
          : null;

        const existingSession = this.#loadSession(scope, batch.generationId);
        if (replayReceipt && existingSession && manifestsBatch(existingSession, replayReceipt)) {
          return { kind: 'committed', receipt: replayReceipt };
        }
        if (existingSession) {
          if (existingSession.viewName !== viewName || existingSession.viewKind !== viewKind) {
            throw new StorageDeniedError('producer generation view mismatch');
          }
          if (existingSession.declarationId !== binding.declarationId) {
            throw new StorageDeniedError('producer generation declaration mismatch');
          }
          if (existingSession.publishedOutcome !== null) {
            throw new StorageInvalidCommandError(
              `cannot deliver batch ${batch.batchId} to already published generation ${batch.generationId}`,
            );
          }
        }

        const existingIntent = this.kernel.engine.db
          .prepare(
            `SELECT producer_generation_id AS producerGenerationId, view_name AS viewName,
                    batch_digest AS batchDigest, receipt_id AS receiptId, received_at AS receivedAt, status
             FROM cm_live_batch_intents WHERE scope_key = ? AND batch_id = ?`,
          )
          .get(scopeKey, batch.batchId) as
          | {
              producerGenerationId: string;
              viewName: string;
              batchDigest: string;
              receiptId: string;
              receivedAt: number;
              status: string;
            }
          | undefined;

        if (existingIntent) {
          if (
            existingIntent.batchDigest !== encoded.batchDigest ||
            existingIntent.producerGenerationId !== batch.generationId ||
            existingIntent.viewName !== viewName
          ) {
            throw new StorageIdempotencyConflictError(
              `interrupted batch ${batch.batchId} already staged with different bytes or generation`,
            );
          }
          return {
            kind: 'stage',
            receiptId: existingIntent.receiptId,
            receivedAt: Number(existingIntent.receivedAt),
            existingSession,
          };
        }

        // Reclaiming a committed receipt into a fresh lineage keeps the already durable identity.
        const receiptId = replayReceipt?.receiptId ?? `rcpt-${randomUUID()}`;
        const receivedAt = this.#nowMs();
        const nowIso = this.clock();
        this.kernel.engine.db
          .prepare(
            `INSERT INTO cm_live_batch_intents(
               scope_key, batch_id, producer_generation_id, view_name,
               batch_digest, byte_length, receipt_id, received_at, final_batch, status, updated_at
             ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'staging', ?)`,
          )
          .run(
            scopeKey,
            batch.batchId,
            batch.generationId,
            viewName,
            encoded.batchDigest,
            encoded.byteLength,
            receiptId,
            receivedAt,
            options.finalBatch === undefined ? null : options.finalBatch ? 1 : 0,
            nowIso,
          );
        return { kind: 'stage', receiptId, receivedAt, existingSession };
      });

      if (prepared.kind === 'committed') {
        return { receipt: prepared.receipt, replayed: true };
      }

      const bound = this.#bind(grant);
      const genPort = bound.generationsExact(LIVE_GENERATIONS_V1_CLAIM);

      let session = prepared.existingSession;
      if (!session) {
        const handle = await genPort.begin(
          viewName,
          { producerGenerationId: batch.generationId },
          { fence: writerFence },
        );
        session = {
          viewKind,
          viewName,
          scope: Object.freeze({
            tenant: batch.scope.tenant,
            clone: batch.scope.clone,
            ...(batch.scope.worktree !== undefined ? { worktree: batch.scope.worktree } : {}),
          }),
          declarationId: binding.declarationId,
          cloneId: binding.cloneId,
          worktreeId: binding.worktreeId,
          handle,
          batches: [],
          stagedKeys: [],
          tombstonedKeys: [],
          receiptIds: [],
          publishedOutcome: null,
          lastDroppedRecords: [],
          lastDroppedMemberships: [],
          lastDroppedProjections: [],
          rebasedFrom: null,
        };
        // Persist initial handle immediately so a crash after stage() recovers the same lineage handle
        this.#saveSession(scope, batch.generationId, session);
      }

      // Build indexed records, memberships, projections, and relationships for stage() (Rule 3.3 homogeneous stamps)
      const records: Record<string, string | null> = {};
      const memberships: Record<string, boolean> = {};
      const projections: Record<string, string | null> = {};
      const relationships: RelationshipChange[] = [];
      const batchStagedKeys: string[] = [];
      const batchTombstonedKeys: string[] = [];

      for (const fact of batch.facts) {
        const key = storageKeyForLiveFact(fact, { worktreeId: batch.scope.worktree });
        const kind = classifyLiveFactKind(fact);
        const tombstone = isLiveFactTombstone(fact);

        if (tombstone) {
          records[key] = null;
          batchTombstonedKeys.push(key);
        } else {
          records[key] = encodeStoredLiveFact(batch.scope, fact);
          batchStagedKeys.push(key);
        }

        if (key.startsWith('commit:')) {
          const suffix = key.slice('commit:'.length);
          const commitFact = fact as LiveCommitFactDto;
          memberships[`m:commit:${suffix}`] = true;
          projections[`p:commit:${suffix}`] = JSON.stringify({
            cloneId: commitFact.cloneId,
            commit: commitFact.commit,
            tree: commitFact.tree,
            parents: commitFact.parents,
            subject: commitFact.subject,
          });
          for (const parent of commitFact.parents) {
            relationships.push({
              kind: 'add',
              relation: 'parent',
              from: key,
              to: `commit:${parent.algorithm}:${parent.oid}`,
            });
          }
        } else if (key.startsWith('file:')) {
          const suffix = key.slice('file:'.length);
          const fileFact = fact as LiveChangedFileFactDto;
          memberships[`m:file:${suffix}`] = true;
          projections[`p:file:${suffix}`] = JSON.stringify({
            cloneId: fileFact.cloneId,
            commit: fileFact.commit,
            status: fileFact.status,
          });
          relationships.push({
            kind: 'add',
            relation: 'touches',
            from: `commit:${fileFact.commit.algorithm}:${fileFact.commit.oid}`,
            to: key,
          });
        } else if (key.startsWith('code:')) {
          const suffix = key.slice('code:'.length);
          memberships[`m:code:${suffix}`] = true;
          projections[`p:code:${suffix}`] = JSON.stringify({ kind });
          if (kind === 'code-relation') {
            const relFact = fact as CodeRelationFactDto;
            relationships.push({
              kind: 'add',
              relation: 'code-rel',
              from: relFact.source.symbolId,
              to: relFact.target.symbolId,
            });
          }
        } else if (key.startsWith('pr-obs:')) {
          const suffix = key.slice('pr-obs:'.length);
          const prObs = fact as LivePullRequestObservationFactDto;
          memberships[`m:pr:${suffix}`] = true;
          projections[`p:pr:${suffix}`] = JSON.stringify({
            owner: prObs.repositoryOwner,
            repo: prObs.repositoryRepo,
            number: prObs.number,
            headOid: prObs.headOid,
          });
        } else if (key.startsWith('ref:')) {
          const suffix = key.slice('ref:'.length);
          const refFact = fact as LiveRefStateFactDto;
          if (tombstone) {
            memberships[`m:ref:${suffix}`] = false;
            projections[`p:ref:${suffix}`] = null;
            const prevProjRaw = await genPort.readProjection(viewName, `p:ref:${suffix}`);
            if (prevProjRaw) {
              try {
                const prev = JSON.parse(prevProjRaw) as { target?: LiveQualifiedOid | null };
                if (prev.target) {
                  relationships.push({
                    kind: 'remove',
                    relation: 'points-to',
                    from: key,
                    to: `commit:${prev.target.algorithm}:${prev.target.oid}`,
                  });
                }
              } catch {
                /* ignore malformed historical projection */
              }
            }
          } else {
            memberships[`m:ref:${suffix}`] = true;
            projections[`p:ref:${suffix}`] = JSON.stringify({
              refName: refFact.refName,
              kind: refFact.refKind,
              target: refFact.target,
            });
            if (refFact.target) {
              relationships.push({
                kind: 'add',
                relation: 'points-to',
                from: key,
                to: `commit:${refFact.target.algorithm}:${refFact.target.oid}`,
              });
            }
          }
        } else if (key.startsWith('priv-snap:')) {
          const suffix = key.slice('priv-snap:'.length);
          const snapFact = fact as LiveLocalSnapshotFactDto;
          memberships[`m:wt:${suffix}`] = true;
          projections[`p:wt:${suffix}`] = JSON.stringify({
            worktreeId: snapFact.worktreeId,
            snapshotId: snapFact.snapshotId,
            kind: snapFact.kind,
            diffKind: snapFact.diffKind,
            state: snapFact.sealed.state,
          });
        } else if (key.startsWith('priv-code:')) {
          const suffix = key.slice('priv-code:'.length);
          memberships[`m:priv-code:${suffix}`] = true;
          projections[`p:priv-code:${suffix}`] = JSON.stringify({ kind });
        }
      }

      if (
        Object.keys(records).length > 0 ||
        Object.keys(memberships).length > 0 ||
        Object.keys(projections).length > 0 ||
        relationships.length > 0
      ) {
        await genPort.stage(
          session.handle,
          {
            records,
            ...(Object.keys(memberships).length > 0 ? { memberships } : {}),
            ...(Object.keys(projections).length > 0 ? { projections } : {}),
            ...(relationships.length > 0 ? { relationships } : {}),
            ...(options.observationFrontier ? { observationFrontier: options.observationFrontier } : {}),
          },
          { fence: writerFence },
        );
      }

      if (options.injectFailureAfterStage) {
        throw new Error('injected failure after staging batch before receipt commit');
      }

      const candidateReceipt: LiveBatchDeliveryReceipt = Object.freeze({
        controlVersion: LIVE_GENERATION_CONTROL_VERSION,
        kind: 'batch-receipt',
        received: true,
        published: false,
        completeBatch: true,
        producerGenerationId: batch.generationId,
        batchId: batch.batchId,
        batchDigest: encoded.batchDigest,
        receiptId: prepared.receiptId,
        byteLength: encoded.byteLength,
        ...(options.finalBatch !== undefined ? { finalBatch: options.finalBatch } : {}),
        receivedAt: prepared.receivedAt,
      });

      const manifestEntry: BatchManifestEntryDto = Object.freeze({
        batchId: batch.batchId,
        batchDigest: encoded.batchDigest,
        receiptId: candidateReceipt.receiptId,
        byteLength: encoded.byteLength,
      });

      // Step C: Atomically persist durable idempotence receipt + intent completion + merged session metadata under verified fence
      const nowIso = this.clock();
      return this.#withImmediateTx(() => {
        this.verifyFenceInTx(scope, writerFence, 'write', expectedFence);

        const dup = this.kernel.engine.db
          .prepare(
            `SELECT input_digest AS inputDigest, result_receipt AS resultReceipt
             FROM cm_idempotence_receipts WHERE scope_key = ? AND operation_key = ?`,
          )
          .get(scopeKey, `batch:${batch.batchId}`) as { inputDigest: string; resultReceipt: string } | undefined;
        if (dup && dup.inputDigest !== encoded.batchDigest) {
          throw new StorageIdempotencyConflictError(`batch ${batch.batchId} conflict inside commit`);
        }
        const persistedReceipt = dup
          ? Object.freeze(JSON.parse(dup.resultReceipt) as LiveBatchDeliveryReceipt)
          : null;

        const latestSession = this.#loadSession(scope, batch.generationId) ?? session;
        if (persistedReceipt && manifestsBatch(latestSession, persistedReceipt)) {
          return { receipt: persistedReceipt, replayed: true };
        }

        // A receipt that already committed elsewhere still has to enter THIS lineage's manifest: the
        // batch was staged above, so the manifest records the durable identity it was staged under.
        const committedReceipt = persistedReceipt ?? candidateReceipt;
        const committedEntry: BatchManifestEntryDto = persistedReceipt
          ? Object.freeze({
              batchId: persistedReceipt.batchId,
              batchDigest: persistedReceipt.batchDigest,
              receiptId: persistedReceipt.receiptId,
              byteLength: persistedReceipt.byteLength,
            })
          : manifestEntry;
        const mergedStaged = new Set<string>(latestSession.stagedKeys);
        const mergedTombstoned = new Set<string>(latestSession.tombstonedKeys);
        for (const key of batchStagedKeys) {
          mergedStaged.add(key);
          mergedTombstoned.delete(key);
        }
        for (const key of batchTombstonedKeys) {
          mergedStaged.delete(key);
          mergedTombstoned.add(key);
        }

        const batchMap = new Map<string, BatchManifestEntryDto>();
        for (const existingEntry of latestSession.batches) {
          batchMap.set(existingEntry.batchId, existingEntry);
        }
        batchMap.set(committedEntry.batchId, committedEntry);
        const sortedBatches = [...batchMap.values()].sort((a, b) =>
          a.batchId < b.batchId ? -1 : a.batchId > b.batchId ? 1 : 0,
        );

        const updatedSession: StoredGenerationSession = {
          ...latestSession,
          batches: sortedBatches,
          stagedKeys: sortUnique(mergedStaged),
          tombstonedKeys: sortUnique(mergedTombstoned),
          receiptIds: sortUnique([...latestSession.receiptIds, committedReceipt.receiptId]),
        };

        if (!persistedReceipt) {
          this.kernel.engine.db
            .prepare(
              `INSERT INTO cm_idempotence_receipts(scope_key, operation_key, input_digest, result_receipt, recorded_at)
               VALUES(?, ?, ?, ?, ?)`,
            )
            .run(scopeKey, `batch:${batch.batchId}`, encoded.batchDigest, JSON.stringify(candidateReceipt), nowIso);
        }

        this.kernel.engine.db
          .prepare(
            `UPDATE cm_live_batch_intents
             SET status = 'committed', updated_at = ?
             WHERE scope_key = ? AND batch_id = ?`,
          )
          .run(nowIso, scopeKey, batch.batchId);

        this.#saveSession(scope, batch.generationId, updatedSession, true);
        if (!persistedReceipt && inCommitTx) {
          inCommitTx(candidateReceipt, nowIso);
        }
        return { receipt: committedReceipt, replayed: persistedReceipt !== null };
      });
    });
  }

  /** Write class 2: `cursor` — durable fenced cursor update. */
  async writeCursor(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    input: WriteLiveCursorInput,
    fencingToken: ScopeFencingTokenDto,
    options: LiveWriteHookOptions = {},
  ): Promise<LiveCursorRow> {
    if (!input.cursorKey || typeof input.value !== 'string') {
      throw new StorageInvalidCommandError('cursor write requires cursorKey and value');
    }
    const viewKind: LiveViewKind = fencingToken.scope.worktree ? 'private' : 'committed';
    const { writerFence, binding, viewName } = this.#assertScopeFenceAndDeclaration(scope, grant, fencingToken, {
      view: viewKind,
      cloneId: fencingToken.scope.clone,
      worktreeId: fencingToken.scope.worktree,
      operation: 'write',
    });
    if (options.beforeCommitHook) {
      await options.beforeCommitHook();
    }
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    return this.#withImmediateTx(() => {
      this.verifyFenceInTx(scope, writerFence, 'write', {
        principalId: grant.principalId,
        view: viewKind,
        viewName,
        cloneId: fencingToken.scope.clone,
        worktreeId: fencingToken.scope.worktree,
        declarationId: binding.declarationId,
        declarationRevision: binding.declarationRevision,
      });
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
    options: LiveWriteHookOptions = {},
  ): Promise<RecordLiveProgressResult> {
    if (typeof input.operationKey !== 'string' || input.operationKey.length === 0 || input.operationKey.length > 4096) {
      throw new StorageInvalidCommandError('invalid operationKey');
    }
    const viewKind: LiveViewKind = fencingToken.scope.worktree ? 'private' : 'committed';
    const { writerFence, binding, viewName } = this.#assertScopeFenceAndDeclaration(scope, grant, fencingToken, {
      view: viewKind,
      cloneId: fencingToken.scope.clone,
      worktreeId: fencingToken.scope.worktree,
      operation: 'write',
    });
    if (options.beforeCommitHook) {
      await options.beforeCommitHook();
    }
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    // Verify bound fence AND upsert cm_progress_entries inside ONE linearizing BEGIN IMMEDIATE tx
    return this.#withImmediateTx(() => {
      this.verifyFenceInTx(scope, writerFence, 'write', {
        principalId: grant.principalId,
        view: viewKind,
        viewName,
        cloneId: fencingToken.scope.clone,
        worktreeId: fencingToken.scope.worktree,
        declarationId: binding.declarationId,
        declarationRevision: binding.declarationRevision,
      });
      const maxRow = this.kernel.engine.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM cm_progress_entries WHERE scope_key = ?')
        .get(scopeKey) as { maxSeq: number };
      const nextSeq = Number(maxRow.maxSeq) + 1;
      this.kernel.engine.db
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
      return Object.freeze({
        replayed: false,
        operationKey: input.operationKey,
        status: input.status,
      });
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
    options: LiveWriteHookOptions = {},
  ): Promise<ParkedLiveWorkRow> {
    if (!input.parkKey || !input.reason || !Number.isFinite(input.resumeAfterMs)) {
      throw new StorageInvalidCommandError('parkWork requires parkKey, reason, and finite resumeAfterMs');
    }
    const viewKind: LiveViewKind = fencingToken.scope.worktree ? 'private' : 'committed';
    const { writerFence, binding, viewName } = this.#assertScopeFenceAndDeclaration(scope, grant, fencingToken, {
      view: viewKind,
      cloneId: fencingToken.scope.clone,
      worktreeId: fencingToken.scope.worktree,
      operation: 'write',
    });
    if (options.beforeCommitHook) {
      await options.beforeCommitHook();
    }
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    return this.#withImmediateTx(() => {
      this.verifyFenceInTx(scope, writerFence, 'write', {
        principalId: grant.principalId,
        view: viewKind,
        viewName,
        cloneId: fencingToken.scope.clone,
        worktreeId: fencingToken.scope.worktree,
        declarationId: binding.declarationId,
        declarationRevision: binding.declarationRevision,
      });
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

  /** Write class 5: `relation-repair` — durable fenced relationship mutation & audit record. */
  async repairRelations(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    input: RepairLiveRelationsInput,
    fencingToken: ScopeFencingTokenDto,
    options: RepairLiveRelationsOptions = {},
  ): Promise<RelationRepairReceipt> {
    if (!input.repairId || !input.view || !Array.isArray(input.changes)) {
      throw new StorageInvalidCommandError('repairRelations requires repairId, view, and changes');
    }
    // Validate every relationship change against the live generation descriptor BEFORE mutating anything
    for (const change of input.changes) {
      const rule = LIVE_GENERATION_DESCRIPTOR.relationshipRules?.find((r) => r.relationshipType === change.relation);
      if (!rule) {
        throw new StorageInvalidCommandError(`unregistered relationship type: ${change.relation}`);
      }
      if (change.kind === 'remove' && rule.mutability === 'immutable-canonical') {
        throw new StorageInvalidCommandError(`cannot remove immutable-canonical relationship: ${change.relation}`);
      }
      if (rule.observationDomain && !options.observationFrontier?.domains?.[rule.observationDomain]) {
        throw new StorageInvalidCommandError(
          `relationship ${change.relation} requires observationFrontier for domain ${rule.observationDomain}`,
        );
      }
    }

    const viewKind: LiveViewKind = fencingToken.scope.worktree ? 'private' : 'committed';
    const scopeKey = backendScopeKey(scope);
    return this.#withScopeWriteLock(scopeKey, async () => {
      const { writerFence, binding, viewName } = this.#assertScopeFenceAndDeclaration(scope, grant, fencingToken, {
        view: viewKind,
        cloneId: fencingToken.scope.clone,
        worktreeId: fencingToken.scope.worktree,
        operation: 'write',
      });
      if (input.view !== viewName) {
        throw new StorageDeniedError(`relation repair view ${input.view} does not match fenced view ${viewName}`);
      }
      if (options.beforeCommitHook) {
        await options.beforeCommitHook();
      }

      const bound = this.#bind(grant);
      const genPort = bound.generationsExact(LIVE_GENERATIONS_V1_CLAIM);
      const handle = await genPort.begin(input.view, undefined, { fence: writerFence });
      try {
        if (input.changes.length > 0) {
          await genPort.stage(
            handle,
            {
              relationships: input.changes,
              ...(options.observationFrontier ? { observationFrontier: options.observationFrontier } : {}),
            },
            { fence: writerFence },
          );
        }
        let state = await genPort.state(input.view, handle.generation);
        let remaining = 1;
        while (state !== 'sealed' && remaining > 0) {
          const step = await genPort.sealStep(handle, 1000, { fence: writerFence });
          state = step.state;
          remaining = step.remaining;
        }
        await genPort.publish(
          handle,
          { metadata: JSON.stringify({ kind: 'relation-repair', repairId: input.repairId }) },
          { fence: writerFence },
        );
      } catch (error) {
        try {
          await genPort.abort(handle, { fence: writerFence });
        } catch {
          /* best effort abort on failure */
        }
        throw error;
      }

      const nowIso = this.clock();
      return this.#withImmediateTx(() => {
        this.verifyFenceInTx(scope, writerFence, 'write', {
          principalId: grant.principalId,
          view: viewKind,
          viewName,
          cloneId: fencingToken.scope.clone,
          worktreeId: fencingToken.scope.worktree,
          declarationId: binding.declarationId,
          declarationRevision: binding.declarationRevision,
        });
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
    options: LiveWriteHookOptions = {},
  ): Promise<MarkerDeleteReceipt> {
    if (!input.markerId) {
      throw new StorageInvalidCommandError('deleteMarker requires markerId');
    }
    const viewKind: LiveViewKind = fencingToken.scope.worktree ? 'private' : 'committed';
    const { writerFence, binding, viewName } = this.#assertScopeFenceAndDeclaration(scope, grant, fencingToken, {
      view: viewKind,
      cloneId: fencingToken.scope.clone,
      worktreeId: fencingToken.scope.worktree,
      operation: 'write',
    });
    if (options.beforeCommitHook) {
      await options.beforeCommitHook();
    }
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    return this.#withImmediateTx(() => {
      this.verifyFenceInTx(scope, writerFence, 'write', {
        principalId: grant.principalId,
        view: viewKind,
        viewName,
        cloneId: fencingToken.scope.clone,
        worktreeId: fencingToken.scope.worktree,
        declarationId: binding.declarationId,
        declarationRevision: binding.declarationRevision,
      });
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
      // Read existing keys from chunked index (idx:meta + idx:chunk:*), falling back to legacy idx:manifest
      const manifestSet = new Set<string>();
      const existingMetaRaw = await genPort.readRecord(viewName, LIVE_INDEX_META_KEY);
      let prevChunkCount = 0;
      if (existingMetaRaw) {
        try {
          const meta = JSON.parse(existingMetaRaw) as { chunkCount?: number };
          prevChunkCount = Number(meta.chunkCount ?? 0);
          for (let c = 0; c < prevChunkCount; c += 1) {
            const chunkRaw = await genPort.readRecord(viewName, liveIndexChunkKey(c));
            for (const k of parseManifestKeys(chunkRaw)) {
              if (!k.startsWith('idx:')) manifestSet.add(k);
            }
          }
        } catch {
          /* fall through to legacy manifest if malformed */
        }
      } else {
        const existingManifestRaw = await genPort.readRecord(viewName, LIVE_MANIFEST_RECORD_KEY);
        for (const k of parseManifestKeys(existingManifestRaw)) {
          if (!k.startsWith('idx:')) manifestSet.add(k);
        }
      }

      for (const k of stagedKeys) {
        if (!k.startsWith('idx:')) manifestSet.add(k);
      }
      for (const k of tombstonedKeys) {
        manifestSet.delete(k);
      }

      const nextKeys = sortUnique(manifestSet);
      const chunkCount = Math.ceil(nextKeys.length / LIVE_INDEX_CHUNK_SIZE);
      const indexRecords: Record<string, string | null> = {
        [LIVE_INDEX_META_KEY]: JSON.stringify({
          version: 1,
          totalKeys: nextKeys.length,
          chunkSize: LIVE_INDEX_CHUNK_SIZE,
          chunkCount,
        }),
      };
      for (let c = 0; c < chunkCount; c += 1) {
        const slice = nextKeys.slice(c * LIVE_INDEX_CHUNK_SIZE, (c + 1) * LIVE_INDEX_CHUNK_SIZE);
        indexRecords[liveIndexChunkKey(c)] = JSON.stringify(slice);
      }
      for (let c = chunkCount; c < prevChunkCount; c += 1) {
        indexRecords[liveIndexChunkKey(c)] = null;
      }

      await genPort.stage(
        handle,
        { records: indexRecords },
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
    session: StoredGenerationSession,
  ): void {
    try {
      verifyGenerationCompletionMessage(message);
    } catch (error) {
      throw new StorageInvalidCommandError(
        `invalid generation completion message: ${(error as Error).message}`,
      );
    }
    if (message.scope.tenant !== scope.tenantId) {
      throw new StorageDeniedError('completion message tenant does not match storage scope');
    }

    // Bind session strictly to requested view, scope, and authorizing declaration
    const expectedViewName =
      message.view === 'private'
        ? privateViewName(message.scope.clone, message.scope.worktree!)
        : committedViewName(message.scope.clone);
    if (session.viewKind !== message.view || session.viewName !== expectedViewName) {
      throw new StorageDeniedError('completion message view does not match producer generation session');
    }
    if (
      session.scope.tenant !== message.scope.tenant ||
      session.scope.clone !== message.scope.clone ||
      session.scope.worktree !== message.scope.worktree
    ) {
      throw new StorageDeniedError('completion message scope does not match producer generation session');
    }
    if (
      session.declarationId !== message.authorizingDeclaration.declarationId ||
      session.cloneId !== message.authorizingDeclaration.cloneId ||
      session.worktreeId !== message.authorizingDeclaration.worktreeId
    ) {
      throw new StorageDeniedError('completion message declaration does not match producer generation session');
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

    // For non-aborted completions, enforce exact equality with durable generation manifest
    if (message.completionState !== 'aborted') {
      const scopeKey = backendScopeKey(scope);
      const pendingStaging = this.kernel.engine.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM cm_live_batch_intents
           WHERE scope_key = ? AND producer_generation_id = ? AND status = 'staging'`,
        )
        .get(scopeKey, message.producerGenerationId) as { cnt: number };
      if (Number(pendingStaging.cnt) > 0) {
        throw new StorageInvalidCommandError(
          `producer generation ${message.producerGenerationId} has uncommitted staged batches`,
        );
      }

      if (
        message.expectedBatchCount !== session.batches.length ||
        message.batches.length !== session.batches.length
      ) {
        throw new StorageInvalidCommandError(
          `completion manifest count (${message.batches.length} / expected ${message.expectedBatchCount}) does not match durable generation batches (${session.batches.length})`,
        );
      }

      const durableByBatchId = new Map<string, BatchManifestEntryDto>();
      for (const durable of session.batches) {
        durableByBatchId.set(durable.batchId, durable);
      }

      const seenBatchIds = new Set<string>();
      for (const entry of message.batches) {
        if (seenBatchIds.has(entry.batchId)) {
          throw new StorageInvalidCommandError(`completion message duplicates batch ${entry.batchId}`);
        }
        seenBatchIds.add(entry.batchId);

        const durable = durableByBatchId.get(entry.batchId);
        if (!durable) {
          throw new StorageInvalidCommandError(
            `completion message references batch ${entry.batchId} not belonging to generation ${message.producerGenerationId}`,
          );
        }
        if (
          durable.batchDigest !== entry.batchDigest ||
          durable.receiptId !== entry.receiptId ||
          durable.byteLength !== entry.byteLength
        ) {
          throw new StorageInvalidCommandError(
            `completion message manifest mismatch for batch ${entry.batchId}`,
          );
        }

        const stored = this.kernel.purge!.findIdempotenceReceipt(scope, `batch:${entry.batchId}`);
        if (!stored || stored.inputDigest !== entry.batchDigest) {
          throw new StorageInvalidCommandError(`completion message references unknown or mismatched batch ${entry.batchId}`);
        }
        const storedReceipt = JSON.parse(stored.resultReceipt) as LiveBatchDeliveryReceipt;
        if (
          storedReceipt.producerGenerationId !== message.producerGenerationId ||
          storedReceipt.receiptId !== entry.receiptId ||
          storedReceipt.byteLength !== entry.byteLength
        ) {
          throw new StorageInvalidCommandError(
            `stored receipt for batch ${entry.batchId} does not match completion manifest`,
          );
        }
      }

      const durableRoot = computeLogicalBatchSetRoot(session.batches);
      if (durableRoot !== message.logicalBatchSetRoot) {
        throw new StorageInvalidCommandError('completion logicalBatchSetRoot does not match durable generation manifest');
      }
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
    const scopeKey = backendScopeKey(scope);
    return this.#withScopeWriteLock(scopeKey, async () => {
      const session = this.#loadSession(scope, message.producerGenerationId);
      if (!session) {
        const replayedAbort = this.#loadAbortedOutcome(scope, message);
        if (replayedAbort) return replayedAbort;
        throw new StorageInvalidCommandError(`unknown producer generation ${message.producerGenerationId}`);
      }

      this.#verifyCompletionMessage(scope, message, session);

      const { writerFence } = this.#assertScopeFenceAndDeclaration(scope, grant, fencingToken, {
        view: message.view,
        cloneId: message.scope.clone,
        worktreeId: message.scope.worktree,
        declarationId: message.authorizingDeclaration.declarationId,
        declarationRevision: message.authorizingDeclaration.declarationRevision,
        operation: 'publish',
      });

      if (session.publishedOutcome) {
        if (session.publishedOutcome.completionMessageDigest !== message.messageDigest) {
          throw new StorageIdempotencyConflictError(
            `completion replay for ${message.producerGenerationId} has conflicting messageDigest`,
          );
        }
        return Object.freeze({ ...session.publishedOutcome });
      }

      if (options.beforeCommitHook) {
        await options.beforeCommitHook();
      }

      const bound = this.#bind(grant);
      const genPort = bound.generationsExact(LIVE_GENERATIONS_V1_CLAIM);
      const sealBudget = options.sealBudget ?? 1000;

      const confirmPublished = async (
        generationId: string,
        currentSession: StoredGenerationSession,
      ): Promise<LiveGenerationCompletionOutcome> => {
        const existingReceipt = await genPort.receipt(currentSession.viewName, generationId);
        const committedOutcome: LiveGenerationCompletionOutcome = Object.freeze({
          controlVersion: LIVE_GENERATION_CONTROL_VERSION,
          kind: 'generation-completion-outcome',
          authority: STORAGE_KERNEL_AUTHORITY,
          status: 'published',
          published: true,
          producerGenerationId: message.producerGenerationId,
          completionMessageDigest: message.messageDigest,
          view: message.view,
          scope: message.scope,
          storageGenerationId: generationId,
          storeIncarnation: this.kernel.incarnation,
          pointerVersion: existingReceipt?.pointerVersion ?? 0,
          publicationReceiptId: existingReceipt?.receipt ?? '',
          publishedAt: this.#nowMs(),
        });
        this.#saveSession(scope, message.producerGenerationId, {
          ...currentSession,
          publishedOutcome: committedOutcome,
        });
        return committedOutcome;
      };

      if (message.completionState === 'aborted') {
        try {
          await genPort.abort(session.handle, { fence: writerFence });
        } catch (error) {
          // Rule 2.5: "cannot abort a published|superseded generation" -> committed, stop!
          if (
            error instanceof StorageInvalidCommandError &&
            /cannot abort a (published|superseded) generation/i.test(error.message)
          ) {
            return confirmPublished(session.handle.generation, session);
          }
          // Rule 2.5: denied/fence error MUST NOT clear session or authorize blind begin
          throw error;
        }
        // Confirmed abort -> release stored session so fresh observation + begin under same producer ID succeeds!
        const abortedOutcome: LiveGenerationCompletionOutcome = Object.freeze({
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
        this.#clearSession(scope, message.producerGenerationId, { message, outcome: abortedOutcome });
        return abortedOutcome;
      }

      // Rule 2.5 recovery inspection before attempting seal/publish (handles uncertain publish / restart / prior rebase)
      const currentKernelState = await genPort.state(session.viewName, session.handle.generation);
      if (currentKernelState === 'published' || currentKernelState === 'superseded') {
        return confirmPublished(session.handle.generation, session);
      }
      if (currentKernelState === null || currentKernelState === 'aborted') {
        if (session.lastRebaseRequest) {
          try {
            return await this.#rebaseGenerationLocked(
              scope,
              grant,
              {
                producerGenerationId: message.producerGenerationId,
                view: message.view,
                cloneId: message.scope.clone,
                worktreeId: message.scope.worktree,
                completionMessage: message,
                rebaseOptions: session.lastRebaseRequest.options,
                workBudget: options.workBudget,
                sealBudget,
                rebuildEvicted: options.rebuildEvicted,
                maxRebaseAttempts: options.maxRebaseAttempts,
                onRebasedBeforePublish: options.onRebasedBeforePublish,
                injectUncertainPublishAfterCommit: options.injectUncertainPublishAfterCommit,
              },
              fencingToken,
            );
          } catch (error) {
            // Retiring the lineage tip also releases its producer binding, which makes the lineage
            // unresumable: the storage refuses the reconciliation write. That is a released abort,
            // so record the durable aborted outcome instead of surfacing a corrupt-command error on
            // every replay.
            if (
              error instanceof StorageInvalidCommandError &&
              /producer binding is fixed at begin/i.test(error.message)
            ) {
              return this.#releasedAbortOutcome(scope, message, session);
            }
            throw error;
          }
        }
        if (currentKernelState === 'aborted') {
          return this.#releasedAbortOutcome(scope, message, session);
        }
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
        if (options.injectUncertainPublishAfterCommit) {
          throw new StorageUnavailableError('injected uncertain publication outcome after SQLite commit');
        }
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
          return this.#rebaseGenerationLocked(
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
              rebuildEvicted: options.rebuildEvicted,
              maxRebaseAttempts: options.maxRebaseAttempts,
              onRebasedBeforePublish: options.onRebasedBeforePublish,
              injectUncertainPublishAfterCommit: options.injectUncertainPublishAfterCommit,
            },
            fencingToken,
          );
        }
        throw error;
      }
    });
  }

  /**
   * Normative AMEND-L3A Rule 2.5 caller recovery entrypoint:
   * re-verifies credentials/fence and converges from the durable lineage tip.
   */
  async recoverGeneration(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    message: LiveGenerationCompletionMessage,
    fencingToken: ScopeFencingTokenDto,
    options: CompleteLiveGenerationOptions = {},
  ): Promise<LiveGenerationCompletionOutcome> {
    return this.completeGeneration(scope, grant, message, fencingToken, {
      allowRebase: true,
      ...options,
    });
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
    const scopeKey = backendScopeKey(scope);
    return this.#withScopeWriteLock(scopeKey, () =>
      this.#rebaseGenerationLocked(scope, grant, input, fencingToken),
    );
  }

  async #rebaseGenerationLocked(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    input: LiveRebaseInput,
    fencingToken: ScopeFencingTokenDto,
  ): Promise<LiveRebaseOutcome> {
    const session = this.#loadSession(scope, input.producerGenerationId);
    if (!session) {
      throw new StorageInvalidCommandError(`unknown producer generation ${input.producerGenerationId} for rebase`);
    }
    this.#verifyCompletionMessage(scope, input.completionMessage, session);
    const { writerFence } = this.#assertScopeFenceAndDeclaration(scope, grant, fencingToken, {
      view: input.view,
      cloneId: input.cloneId,
      worktreeId: input.worktreeId,
      declarationId: input.completionMessage.authorizingDeclaration.declarationId,
      declarationRevision: input.completionMessage.authorizingDeclaration.declarationRevision,
      operation: 'publish',
    });

    if (session.publishedOutcome) {
      if (session.publishedOutcome.completionMessageDigest !== input.completionMessage.messageDigest) {
        throw new StorageIdempotencyConflictError(
          `rebase completion replay for ${input.producerGenerationId} has conflicting messageDigest`,
        );
      }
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
    const maxRebaseAttempts = input.maxRebaseAttempts ?? 8;

    let currentSession = session;
    let predecessorHandle =
      session.lastRebaseRequest && (await genPort.state(session.viewName, session.handle.generation)) === 'aborted'
        ? session.lastRebaseRequest.predecessorHandle
        : session.handle;
    let rebaseOptions: GenerationRebaseOptions = {
      ...(input.rebaseOptions ?? session.lastRebaseRequest?.options ?? {}),
      producerGenerationId: input.producerGenerationId,
    };

    for (let attempt = 1; attempt <= maxRebaseAttempts; attempt += 1) {
      const rebaseRes = await genPort.rebase(
        predecessorHandle,
        rebaseOptions,
        {
          fence: writerFence,
          ...(input.workBudget ? { workBudget: input.workBudget } : {}),
        },
      );

      const savedRebaseReq: StoredLastRebaseRequest = Object.freeze({
        predecessorHandle,
        options: rebaseOptions,
      });

      let activeHandle: GenerationHandle;
      let droppedRecords: readonly string[] = [];
      let droppedMemberships: readonly string[] = [];
      let droppedProjections: readonly string[] = [];
      let rebasedFrom: string | null = predecessorHandle.generation;

      if (rebaseRes.outcome === 'rebased') {
        droppedRecords = rebaseRes.droppedRecords;
        droppedMemberships = rebaseRes.droppedMemberships;
        droppedProjections = rebaseRes.droppedProjections;
        rebasedFrom = rebaseRes.rebasedFrom;

        if (rebaseRes.state === 'published' || rebaseRes.state === 'superseded') {
          const existingReceipt = await genPort.receipt(currentSession.viewName, rebaseRes.generation);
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
            ...currentSession,
            handle: Object.freeze({ view: rebaseRes.view, generation: rebaseRes.generation, base: rebaseRes.base }),
            lastRebaseRequest: savedRebaseReq,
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
        if (rebaseRes.state === 'aborted') {
          const retKind = (rebaseRes.retirement as { readonly kind?: string } | null | undefined)?.kind;
          const isPurged = retKind === 'purged';
          const abortedOutcome: LiveRebaseOutcome = Object.freeze({
            controlVersion: LIVE_GENERATION_CONTROL_VERSION,
            kind: 'generation-completion-outcome',
            authority: STORAGE_KERNEL_AUTHORITY,
            status: 'aborted',
            published: false,
            producerGenerationId: input.producerGenerationId,
            completionMessageDigest: input.completionMessage.messageDigest,
            view: input.view,
            scope: input.completionMessage.scope,
            reason: isPurged ? 'purged' : 'aborted-released',
            abortedAt: this.#nowMs(),
            storageGenerationId: rebaseRes.generation,
            storeIncarnation: this.kernel.incarnation,
            rebasedFrom,
            droppedRecords,
            droppedMemberships,
            droppedProjections,
          });
          if (!isPurged) {
            this.#clearSession(scope, input.producerGenerationId, {
              message: input.completionMessage,
              outcome: abortedOutcome,
            });
          } else {
            this.#recordAbortedOutcome(scope, input.completionMessage, abortedOutcome);
          }
          return abortedOutcome;
        }
        activeHandle = Object.freeze({ view: rebaseRes.view, generation: rebaseRes.generation, base: rebaseRes.base });
      } else {
        // retired-unavailable: Rule 2.5 keys strictly on result.tip
        const tip = rebaseRes.tip;
        if (tip.state === 'published' || tip.state === 'superseded') {
          const existingReceipt = await genPort.receipt(currentSession.viewName, tip.generation);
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
            ...currentSession,
            lastRebaseRequest: savedRebaseReq,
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
        if (tip.state === 'aborted') {
          const isReleased =
            rebaseRes.retiredReason !== 'private-disposed' &&
            tip.retirement?.kind === 'aborted';
          const abortedOutcome: LiveRebaseOutcome = Object.freeze({
            controlVersion: LIVE_GENERATION_CONTROL_VERSION,
            kind: 'generation-completion-outcome',
            authority: STORAGE_KERNEL_AUTHORITY,
            status: 'aborted',
            published: false,
            producerGenerationId: input.producerGenerationId,
            completionMessageDigest: input.completionMessage.messageDigest,
            view: input.view,
            scope: input.completionMessage.scope,
            reason: isReleased ? 'aborted-released' : rebaseRes.retiredReason,
            abortedAt: this.#nowMs(),
            storageGenerationId: tip.generation,
            storeIncarnation: this.kernel.incarnation,
            rebasedFrom: rebaseRes.rebasedFrom,
            droppedRecords: [],
            droppedMemberships: [],
            droppedProjections: [],
          });
          if (isReleased) {
            this.#clearSession(scope, input.producerGenerationId, {
              message: input.completionMessage,
              outcome: abortedOutcome,
            });
          } else {
            this.#recordAbortedOutcome(scope, input.completionMessage, abortedOutcome);
          }
          return abortedOutcome;
        }
        if (!tip.handle) {
          throw new StorageInvalidCommandError(
            `integrity error: live tip ${tip.generation} (${tip.state}) is missing a retained handle`,
          );
        }
        activeHandle = tip.handle;
      }

      // Persist lineage progress immediately after rebase so crashes/retries resume from the new tip
      const droppedSet = new Set(droppedRecords);
      let survivingStagedKeys = currentSession.stagedKeys.filter((k) => !droppedSet.has(k));
      let survivingTombstonedKeys = currentSession.tombstonedKeys.filter((k) => !droppedSet.has(k));

      currentSession = {
        ...currentSession,
        handle: activeHandle,
        lastRebaseRequest: savedRebaseReq,
        stagedKeys: survivingStagedKeys,
        tombstonedKeys: survivingTombstonedKeys,
        lastDroppedRecords: droppedRecords,
        lastDroppedMemberships: droppedMemberships,
        lastDroppedProjections: droppedProjections,
        rebasedFrom,
      };
      this.#saveSession(scope, input.producerGenerationId, currentSession);

      // Rule 4.5: rebuild evicted closures from new base + fresh observations, or abort and release lineage
      const hasEvictions =
        droppedRecords.length > 0 || droppedMemberships.length > 0 || droppedProjections.length > 0;
      const tipState = await genPort.state(currentSession.viewName, activeHandle.generation);
      if (hasEvictions && tipState === 'staging' && !input.rebuildEvicted) {
        // Rule 4.5 default: without a rebuild decision an evicted closure MUST never be dropped and
        // published silently, so abort and release the lineage instead.
        await genPort.abort(activeHandle, { fence: writerFence });
        const abortedOutcome: LiveRebaseOutcome = Object.freeze({
          controlVersion: LIVE_GENERATION_CONTROL_VERSION,
          kind: 'generation-completion-outcome',
          authority: STORAGE_KERNEL_AUTHORITY,
          status: 'aborted',
          published: false,
          producerGenerationId: input.producerGenerationId,
          completionMessageDigest: input.completionMessage.messageDigest,
          view: input.view,
          scope: input.completionMessage.scope,
          reason: 'rule-4.5-evictions-require-rebuild',
          abortedAt: this.#nowMs(),
          storageGenerationId: activeHandle.generation,
          storeIncarnation: this.kernel.incarnation,
          rebasedFrom,
          droppedRecords,
          droppedMemberships,
          droppedProjections,
        });
        this.#clearSession(scope, input.producerGenerationId, {
          message: input.completionMessage,
          outcome: abortedOutcome,
        });
        return abortedOutcome;
      }
      if (hasEvictions && tipState === 'staging' && input.rebuildEvicted) {
        const plan = await input.rebuildEvicted({
          view: currentSession.viewName,
          baseGeneration: activeHandle.base.generation,
          basePointerVersion: activeHandle.base.pointerVersion,
          droppedRecords,
          droppedMemberships,
          droppedProjections,
          currentRecord: (key) => genPort.readRecord(currentSession.viewName, key),
          currentProjection: (key) => genPort.readProjection(currentSession.viewName, key),
        });
        if (plan === null) {
          await genPort.abort(activeHandle, { fence: writerFence });
          const abortedOutcome: LiveRebaseOutcome = Object.freeze({
            controlVersion: LIVE_GENERATION_CONTROL_VERSION,
            kind: 'generation-completion-outcome',
            authority: STORAGE_KERNEL_AUTHORITY,
            status: 'aborted',
            published: false,
            producerGenerationId: input.producerGenerationId,
            completionMessageDigest: input.completionMessage.messageDigest,
            view: input.view,
            scope: input.completionMessage.scope,
            reason: 'rule-4.5-rebuild-aborted',
            abortedAt: this.#nowMs(),
            storageGenerationId: activeHandle.generation,
            storeIncarnation: this.kernel.incarnation,
            rebasedFrom,
            droppedRecords,
            droppedMemberships,
            droppedProjections,
          });
          this.#clearSession(scope, input.producerGenerationId, {
            message: input.completionMessage,
            outcome: abortedOutcome,
          });
          return abortedOutcome;
        }
        const hasPlanEntries =
          (plan.records && Object.keys(plan.records).length > 0) ||
          (plan.memberships && Object.keys(plan.memberships).length > 0) ||
          (plan.projections && Object.keys(plan.projections).length > 0) ||
          (plan.relationships && plan.relationships.length > 0);
        if (hasPlanEntries) {
          await genPort.stage(activeHandle, plan, { fence: writerFence });
          const nextStaged = new Set(survivingStagedKeys);
          const nextTombstoned = new Set(survivingTombstonedKeys);
          for (const [k, v] of Object.entries(plan.records ?? {})) {
            if (v === null) {
              nextStaged.delete(k);
              nextTombstoned.add(k);
            } else {
              nextStaged.add(k);
              nextTombstoned.delete(k);
            }
          }
          survivingStagedKeys = sortUnique(nextStaged);
          survivingTombstonedKeys = sortUnique(nextTombstoned);
          currentSession = {
            ...currentSession,
            stagedKeys: survivingStagedKeys,
            tombstonedKeys: survivingTombstonedKeys,
          };
          this.#saveSession(scope, input.producerGenerationId, currentSession);
        }
      }

      if (input.onRebasedBeforePublish) {
        await input.onRebasedBeforePublish(activeHandle);
      }

      try {
        const pubReceipt = await this.#stageManifestAndPublish(
          bound,
          activeHandle,
          currentSession.viewName,
          survivingStagedKeys,
          survivingTombstonedKeys,
          input.completionMessage,
          writerFence,
          sealBudget,
        );
        if (input.injectUncertainPublishAfterCommit) {
          throw new StorageUnavailableError('injected uncertain rebased publication outcome after SQLite commit');
        }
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
          ...currentSession,
          publishedOutcome: outcome,
        });

        return Object.freeze({
          ...outcome,
          rebasedFrom,
          droppedRecords,
          droppedMemberships,
          droppedProjections,
        });
      } catch (error) {
        if (error instanceof StorageCasConflictError && attempt < maxRebaseAttempts) {
          // Rule 2.5: publish -> cas-conflict -> issue a NEW rebase step from the tip handle!
          predecessorHandle = activeHandle;
          rebaseOptions = {
            ...(input.rebaseOptions ?? {}),
            producerGenerationId: input.producerGenerationId,
          };
          continue;
        }
        throw error;
      }
    }

    throw new StorageCasConflictError(
      `rebase exceeded maximum consecutive CAS retry attempts (${maxRebaseAttempts})`,
    );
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

  async readCurrentProjection(
    _scope: StorageScope,
    grant: ScopeGrant<unknown>,
    view: string,
    key: string,
  ): Promise<string | null> {
    const bound = this.#bind(grant);
    const genPort = bound.generationsExact(LIVE_GENERATIONS_V1_CLAIM);
    return genPort.readProjection(view, key);
  }

  async readCurrentMemberships(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    view: string,
  ): Promise<Readonly<Record<string, boolean>>> {
    const bound = this.#bind(grant);
    bound.requireOperation('read');
    const genPort = bound.generationsExact(LIVE_GENERATIONS_V1_CLAIM);
    const ptr = await genPort.pointer(view);
    if (!ptr.generation) return Object.freeze({});
    // Publication NULLs the generation content maps, so the effective membership map is the set of
    // membership entries that are valid at the current pointer version of this view.
    const rows = this.kernel.engine.db
      .prepare(
        `SELECT e.entry_key AS entryKey, e.value_text AS valueText
         FROM cm_gen_published_entries e
         JOIN cm_gen_view_registry vr ON vr.scope_key = e.scope_key AND vr.view_ref = e.view_ref
         WHERE e.scope_key = ? AND vr.view_name = ? AND e.kind = 'm'
           AND e.valid_from <= ? AND (e.valid_to IS NULL OR e.valid_to > ?)
         ORDER BY e.entry_key ASC`,
      )
      .all(
        JSON.stringify([LIVE_MODULE_ID, this.kernel.incarnation, scope.tenantId, scope.workspaceId]),
        view,
        ptr.version,
        ptr.version,
      ) as unknown as readonly { entryKey: string; valueText: string | null }[];
    const memberships: Record<string, boolean> = {};
    for (const row of rows) {
      memberships[row.entryKey] = row.valueText === '1';
    }
    return Object.freeze(memberships);
  }

  async readCurrentRelationships(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    view: string,
  ): Promise<readonly RelationshipChange[]> {
    const bound = this.#bind(grant);
    bound.requireOperation('read');
    const genPort = bound.generationsExact(LIVE_GENERATIONS_V1_CLAIM);
    const ptr = await genPort.pointer(view);
    if (!ptr.generation) return Object.freeze([]);
    const rows = this.kernel.engine.db
      .prepare(
        `SELECT e.value_text AS valueText
         FROM cm_gen_published_entries e
         JOIN cm_gen_view_registry vr ON vr.scope_key = e.scope_key AND vr.view_ref = e.view_ref
         WHERE e.scope_key = ? AND vr.view_name = ? AND e.kind = 'l'
           AND e.valid_from <= ? AND (e.valid_to IS NULL OR e.valid_to > ?)`,
      )
      .all(
        JSON.stringify([LIVE_MODULE_ID, this.kernel.incarnation, scope.tenantId, scope.workspaceId]),
        view,
        ptr.version,
        ptr.version,
      ) as unknown as readonly { valueText: string | null }[];
    return Object.freeze(
      rows
        .flatMap((row) => (row.valueText ? [JSON.parse(row.valueText) as RelationshipChange] : []))
        .filter((change) => change.kind !== 'remove')
        .map((change) => Object.freeze({ ...change }))
        .sort((a, b) =>
          `${a.relation}\0${a.from}\0${a.to}`.localeCompare(`${b.relation}\0${b.from}\0${b.to}`),
        ),
    );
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

    const scopeKey = backendScopeKey(scope);

    // Atomically commit batch reception + monotonic PR cursor/job upserts inside ONE BEGIN IMMEDIATE tx.
    // Replaying an already-committed batch is 100% side-effect-free (inCommitTx is never invoked on replay!).
    const { receipt: batchReceipt } = await this.#deliverBatchCore(
      scope,
      grant,
      batch,
      fencingToken,
      options,
      (_committedReceipt, nowIso) => {
        for (const cursor of cursorsToRecord) {
          const repoKey = `${cursor.repositoryOwner}/${cursor.repositoryRepo}`;
          const existingRow = this.kernel.engine.db
            .prepare('SELECT cursor_json AS cursorJson FROM cm_live_pr_cursors WHERE scope_key = ? AND repo_key = ?')
            .get(scopeKey, repoKey) as { cursorJson: string } | undefined;
          if (existingRow) {
            const existing = JSON.parse(existingRow.cursorJson) as LivePrSyncCursorDto;
            // Monotonic cursor transition: never regress updatedAtCursor or lastSuccessAt
            const incomingUpdated = cursor.updatedAtCursor ?? -1;
            const existingUpdated = existing.updatedAtCursor ?? -1;
            if (incomingUpdated < existingUpdated) {
              continue;
            }
            if (
              incomingUpdated === existingUpdated &&
              (cursor.lastSuccessAt ?? 0) < (existing.lastSuccessAt ?? 0)
            ) {
              continue;
            }
          }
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
          const existingRow = this.kernel.engine.db
            .prepare(
              `SELECT state, acknowledged, job_json AS jobJson
               FROM cm_live_pr_object_jobs
               WHERE scope_key = ? AND repo_key = ? AND pr_number = ? AND head_oid_key = ?`,
            )
            .get(scopeKey, repoKey, job.prNumber, headOidKey) as
            | { state: string; acknowledged: number; jobJson: string }
            | undefined;

          if (existingRow) {
            // Monotonic job transition: once acknowledged/acquired, NEVER regress!
            if (Number(existingRow.acknowledged) === 1 || existingRow.state === 'acquired') {
              continue;
            }
            // Among non-acquired states, never regress attempt counter when incoming is not acquired
            const existingJob = JSON.parse(existingRow.jobJson) as LivePrObjectJobDto;
            if (!acknowledged && job.attempts < existingJob.attempts) {
              continue;
            }
          }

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
      },
    );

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
