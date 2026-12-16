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
  verifyGenerationCompletionMessage,
  type BatchManifestEntryDto,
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
import type { LiveDeclarationRegistry, LiveFenceBindingRow } from './declarations.js';
import {
  committedViewName,
  LIVE_GENERATIONS_V1_CLAIM,
  LIVE_MANIFEST_RECORD_KEY,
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

export interface CompleteLiveGenerationOptions extends LiveWriteHookOptions {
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
        if (existingRow) {
          if (existingRow.inputDigest !== encoded.batchDigest) {
            throw new StorageIdempotencyConflictError(
              `batch ${batch.batchId} already received with different bytes/digest`,
            );
          }
          return {
            kind: 'committed',
            receipt: Object.freeze(JSON.parse(existingRow.resultReceipt) as LiveBatchDeliveryReceipt),
          };
        }

        const existingSession = this.#loadSession(scope, batch.generationId);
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

        const receiptId = `rcpt-${randomUUID()}`;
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
        return prepared.receipt;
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

      // Build records map for stage()
      const records: Record<string, string | null> = {};
      const batchStagedKeys: string[] = [];
      const batchTombstonedKeys: string[] = [];

      for (const fact of batch.facts) {
        const key = storageKeyForLiveFact(fact, { worktreeId: batch.scope.worktree });
        if (isLiveFactTombstone(fact)) {
          records[key] = null;
          batchTombstonedKeys.push(key);
        } else {
          records[key] = encodeStoredLiveFact(batch.scope, fact);
          batchStagedKeys.push(key);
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
        if (dup) {
          if (dup.inputDigest !== encoded.batchDigest) {
            throw new StorageIdempotencyConflictError(`batch ${batch.batchId} conflict inside commit`);
          }
          return Object.freeze(JSON.parse(dup.resultReceipt) as LiveBatchDeliveryReceipt);
        }

        const latestSession = this.#loadSession(scope, batch.generationId) ?? session;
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
        batchMap.set(manifestEntry.batchId, manifestEntry);
        const sortedBatches = [...batchMap.values()].sort((a, b) =>
          a.batchId < b.batchId ? -1 : a.batchId > b.batchId ? 1 : 0,
        );

        const updatedSession: StoredGenerationSession = {
          ...latestSession,
          batches: sortedBatches,
          stagedKeys: sortUnique(mergedStaged),
          tombstonedKeys: sortUnique(mergedTombstoned),
          receiptIds: sortUnique([...latestSession.receiptIds, candidateReceipt.receiptId]),
        };

        this.kernel.engine.db
          .prepare(
            `INSERT INTO cm_idempotence_receipts(scope_key, operation_key, input_digest, result_receipt, recorded_at)
             VALUES(?, ?, ?, ?, ?)`,
          )
          .run(scopeKey, `batch:${batch.batchId}`, encoded.batchDigest, JSON.stringify(candidateReceipt), nowIso);

        this.kernel.engine.db
          .prepare(
            `UPDATE cm_live_batch_intents
             SET status = 'committed', updated_at = ?
             WHERE scope_key = ? AND batch_id = ?`,
          )
          .run(nowIso, scopeKey, batch.batchId);

        this.#saveSession(scope, batch.generationId, updatedSession, true);
        return candidateReceipt;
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

  /** Write class 5: `relation-repair` — durable fenced relation repair record. */
  async repairRelations(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    input: RepairLiveRelationsInput,
    fencingToken: ScopeFencingTokenDto,
    options: LiveWriteHookOptions = {},
  ): Promise<RelationRepairReceipt> {
    if (!input.repairId || !input.view || !Array.isArray(input.changes)) {
      throw new StorageInvalidCommandError('repairRelations requires repairId, view, and changes');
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
            },
            fencingToken,
          );
        }
        throw error;
      }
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
