// Row 20 (L3a-L2) & Row 21 (L4b-S) — Private local snapshot lifecycle:
// latest-only atomic replacement (Q2 B; distinct staged/unstaged/conflict targets),
// pre-persistence secret/path exclusion, blind-indexed encrypted derived search
// (zero plaintext in SQLite DB/WAL/search/temp/logs/backups), visible capture
// instability, superseded payload physical erasure & decryptability revocation,
// and full unregister private purge preserving committed history
// (SPEC_L3A §§10, 12.1; SPEC_LIVE §§4, 8, 10).

import { createHash, randomUUID } from 'node:crypto';
import type { ScopeGrant } from '../storage/authority.js';
import { backendScopeKey } from '../storage/backend.js';
import type {
  QualifiedAuthorityCommitContext,
  StorageScope,
  WriterFence,
} from '../storage/contracts.js';
import { CanonicalOwnershipError } from '../storage/instance-ownership.js';
import type { ScopedRuntime } from '../storage/scope-runtime.js';
import type { SqliteKernel } from '../storage/sqlite/index.js';
import type {
  DeclarationRevocationDto,
  WorkspaceDeclarationDto,
} from '../live-storage/registration.js';
import type { LiveStorageAdapter } from './adapter.js';
import {
  buildGenerationCompletionMessage,
  buildLiveFactBatch,
  createGenerationCorrelation,
  decodeStoredLiveFact,
  isStrictSnapshotId,
  LIVE_CONTENT_POLICY_VERSION,
  LIVE_CONTRACT_VERSION,
  LIVE_POLICY_VERSION,
  LIVE_PRODUCER_NAME,
  storageKeyForLiveFact,
  type LiveLocalDiffKind,
  type LiveLocalSnapshotFactDto,
  type ScopeFencingTokenDto,
} from './codecs.js';
import type { LiveDeclarationRegistry } from './declarations.js';
import {
  LIVE_GENERATION_DESCRIPTOR_DIGEST,
  LIVE_MODULE_ID,
  privateViewName,
} from './descriptor.js';
import {
  evaluatePrePersistencePolicy,
  isLiveDiagnosticCode,
  sanitizeLiveDiagnostic,
  type LiveProtectedPayloadResult,
  type LiveProtectedPayloadStore,
  type LiveSealedPayloadEnvelope,
  type LiveStorageDiagnosticEvent,
} from './protected-payload.js';

export interface ReplaceLatestSnapshotInput {
  readonly declaration: WorkspaceDeclarationDto;
  readonly cloneId: string;
  readonly worktreeId: string;
  readonly snapshotId: string;
  readonly kind: 'index' | 'working-tree';
  readonly diffKind: LiveLocalDiffKind;
  readonly path?: string;
  readonly previousPath?: string;
  readonly plaintextPayload: Uint8Array;
  readonly derivedIndexTerms: readonly string[];
  readonly frontierVersion: string;
  readonly captureStable?: boolean;
  readonly unstableReason?: string;
}

export interface ReplaceLatestSnapshotResult {
  readonly snapshotId: string;
  readonly recordKey: string;
  readonly storageGenerationId: string;
  readonly sealedState: 'sealed' | 'metadata-only';
  readonly keyRef: string | null;
  readonly sealedPayload: LiveSealedPayloadEnvelope | null;
  readonly retiredSuperseded: boolean;
  readonly revokedDecryptability: boolean;
  readonly coverageState: 'current' | 'unstable' | 'unavailable';
  readonly coverageReason?: string;
  readonly policyRule: string | null;
}

export interface ReadLatestSnapshotQuery {
  readonly cloneId: string;
  readonly worktreeId: string;
  readonly kind: 'index' | 'working-tree';
  readonly diffKind: LiveLocalDiffKind;
}

export interface ReadLatestSnapshotResult {
  readonly status: 'available' | 'content_unavailable' | 'not_found';
  readonly snapshotId: string | null;
  readonly plaintext: Uint8Array | null;
  readonly reason?: string;
}

export interface DerivedSearchMatch {
  readonly targetKey: string;
  readonly snapshotId: string;
  readonly termToken: string;
}

export interface UnregisterPrivatePurgeOutcome {
  readonly withdrawn: true;
  readonly purgeIntentId: string;
  readonly purgeJobState: 'pending' | 'held' | 'complete' | 'failed';
  readonly payloadDisposition: 'pending' | 'erased' | 'held' | 'failed';
  readonly decryptabilityRevoked: boolean;
  readonly derivedIndexesPurged: boolean;
  readonly committedHistoryPreserved: true;
}

export interface ReplaceLatestSnapshotOptions {
  /** Test seam to simulate crash/interruption after a private replacement transition. */
  readonly injectFailureAfterStep?:
    | 'pre-publish'
    | 'uncertain-publish'
    | 'after-publish-before-promotion'
    | 'publish'
    | 'swap-index'
    | 'revoke-key';
}

export interface UnregisterPrivatePurgeOptions {
  /** Test seam to simulate crash/interruption after a private purge transition. */
  readonly injectFailureAfterStep?: 'withdraw-committed' | 'revoke-keys' | 'erase-index';
}

interface ProtectedDerivedTerm {
  readonly termToken: string;
  readonly sealedTermJson: string;
  readonly keyRef: string;
}

interface PendingReplacePayload {
  readonly cloneId: string;
  readonly worktreeId: string;
  readonly targetKey: string;
  readonly privView: string;
  readonly snapshotId: string;
  /** Producer lineage of the attempt that sealed this op; absent on pre-witness op rows. */
  readonly producerGenerationId?: string;
  readonly newKeyRef: string | null;
  readonly prevKeyRef: string | null;
  readonly prevTermKeyRefs: readonly string[];
  readonly hadPrev: boolean;
  readonly protectedTerms: readonly ProtectedDerivedTerm[];
}

interface PendingPurgePayload {
  readonly cloneId: string;
  readonly worktreeId: string;
  readonly privView: string;
  readonly purgeIntentId: string;
  readonly keyRows: readonly {
    readonly targetKey: string;
    readonly keyRef: string | null;
    /** Absent in GL3-era payloads, which stored only targetKey and keyRef. */
    readonly termKeyRefs?: readonly string[];
  }[];
}

const serializeSealedTerm = (env: LiveSealedPayloadEnvelope): string =>
  JSON.stringify({
    state: env.state,
    algorithm: env.algorithm,
    keyRef: env.keyRef,
    ciphertextB64: Buffer.from(env.ciphertext.buffer, env.ciphertext.byteOffset, env.ciphertext.byteLength).toString('base64'),
  });

const deserializeSealedTerm = (raw: string): LiveSealedPayloadEnvelope | null => {
  try {
    const parsed = JSON.parse(raw) as {
      state?: unknown;
      algorithm?: unknown;
      keyRef?: unknown;
      ciphertextB64?: unknown;
    };
    if (
      parsed.state !== 'sealed' ||
      typeof parsed.algorithm !== 'string' ||
      typeof parsed.keyRef !== 'string' ||
      typeof parsed.ciphertextB64 !== 'string'
    ) {
      return null;
    }
    return Object.freeze({
      state: 'sealed' as const,
      algorithm: parsed.algorithm as LiveSealedPayloadEnvelope['algorithm'],
      keyRef: parsed.keyRef,
      ciphertext: new Uint8Array(Buffer.from(parsed.ciphertextB64, 'base64')),
    });
  } catch {
    return null;
  }
};

const parseStringArray = (raw: string | undefined): readonly string[] => {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
};

const isBusyError = (error: unknown): boolean => /busy|locked/i.test((error as Error)?.message ?? '');

const normalizeSnapshotId = (rawSnapshotId: string): string =>
  isStrictSnapshotId(rawSnapshotId)
    ? rawSnapshotId
    : `lsnap:${createHash('sha256').update(rawSnapshotId, 'utf8').digest('hex')}`;

export class LivePrivateLifecycle {
  constructor(
    private readonly kernel: SqliteKernel,
    private readonly declarations: LiveDeclarationRegistry,
    private readonly adapter: LiveStorageAdapter,
    private readonly protectedPayloads: LiveProtectedPayloadStore,
    private readonly ensureMaintenanceFence: (scope: StorageScope) => WriterFence,
    private readonly clock: () => string = () => new Date().toISOString(),
    private readonly onDiagnostic?: (event: LiveStorageDiagnosticEvent) => void,
  ) {
    this.#ensureSchema();
  }

  #emitDiagnostic(event: Omit<LiveStorageDiagnosticEvent, 'timestamp'>): void {
    if (!this.onDiagnostic) return;
    this.onDiagnostic(sanitizeLiveDiagnostic({ ...event, timestamp: this.clock() }));
  }

  #ensureSchema(): void {
    this.#migrateLegacyPrivateSchema();
    // `cm_live_private_ops` is the durable resumption log. A `replace` op advances
    // 'prepared' (persisted before publish) -> 'published' (publish committed, promotion
    // recorded). A crash between the publish commit and the promotion leaves the op 'prepared'
    // even though the successor is current, so recovery reconciles 'prepared' ops against the
    // publish witness of the attempt that wrote them (its durable published generation being the
    // view's current generation) instead of trusting op state or snapshot content alone. A `purge`
    // op is inserted 'pending' inside the same transaction that withdraws the declaration, so a
    // withdrawal can never outlive its op.
    this.kernel.engine.db.exec(`
      CREATE TABLE IF NOT EXISTS cm_live_private_seq (
        scope_key TEXT NOT NULL PRIMARY KEY,
        next_seq INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cm_live_private_ops (
        scope_key TEXT NOT NULL,
        op_id TEXT NOT NULL,
        op_kind TEXT NOT NULL,
        clone_id TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        state TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, op_id)
      );
      CREATE INDEX IF NOT EXISTS idx_cm_live_private_ops_state
        ON cm_live_private_ops(scope_key, state);
      CREATE INDEX IF NOT EXISTS idx_cm_live_private_ops_wt
        ON cm_live_private_ops(scope_key, clone_id, worktree_id);
      CREATE TABLE IF NOT EXISTS cm_live_private_active_keys (
        scope_key TEXT NOT NULL,
        clone_id TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        target_key TEXT NOT NULL,
        snapshot_id TEXT NOT NULL,
        key_ref TEXT,
        term_key_refs TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, clone_id, worktree_id, target_key)
      );
      CREATE TABLE IF NOT EXISTS cm_live_private_derived_index (
        scope_key TEXT NOT NULL,
        clone_id TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        target_key TEXT NOT NULL,
        snapshot_id TEXT NOT NULL,
        term_token TEXT NOT NULL,
        sealed_term TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, clone_id, worktree_id, target_key, term_token)
      );
    `);
  }

  // GL4-FIX1 F3: forward-upgrade the GL3 private schema in place. The legacy
  // derived index stored raw search terms (`term`) and lacked the blind-index
  // columns; CREATE TABLE IF NOT EXISTS alone left upgraded databases broken
  // ("no column named snapshot_id") with plaintext terms retained. Rebuild the
  // table (derived terms are re-sealed on the next snapshot replacement),
  // add term_key_refs to active keys, drop legacy plaintext-bearing pending
  // replace ops, then VACUUM so freed plaintext pages leave the file.
  #migrateLegacyPrivateSchema(): void {
    const db = this.kernel.engine.db;
    const columnsOf = (table: string): string[] =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as unknown as readonly { name: string }[]).map((c) => c.name);
    const derivedCols = columnsOf('cm_live_private_derived_index');
    const legacyDerived =
      derivedCols.length > 0 &&
      !(derivedCols.includes('snapshot_id') && derivedCols.includes('term_token') && derivedCols.includes('sealed_term'));
    const activeCols = columnsOf('cm_live_private_active_keys');
    const legacyActive = activeCols.length > 0 && !activeCols.includes('term_key_refs');
    if (!legacyDerived && !legacyActive) return;

    db.exec('BEGIN IMMEDIATE');
    try {
      this.kernel.engine.assertOwnership();
      if (legacyActive) {
        db.exec("ALTER TABLE cm_live_private_active_keys ADD COLUMN term_key_refs TEXT NOT NULL DEFAULT '[]'");
      }
      if (legacyDerived) {
        db.exec(`
          CREATE TABLE cm_live_private_derived_index_v2 (
            scope_key TEXT NOT NULL,
            clone_id TEXT NOT NULL,
            worktree_id TEXT NOT NULL,
            target_key TEXT NOT NULL,
            snapshot_id TEXT NOT NULL,
            term_token TEXT NOT NULL,
            sealed_term TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (scope_key, clone_id, worktree_id, target_key, term_token)
          );
          DROP TABLE cm_live_private_derived_index;
          ALTER TABLE cm_live_private_derived_index_v2 RENAME TO cm_live_private_derived_index;
        `);
        if (columnsOf('cm_live_private_ops').length > 0) {
          db.exec("DELETE FROM cm_live_private_ops WHERE op_kind = 'replace' AND payload_json LIKE '%derivedIndexTerms%'");
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* already rolled back */
      }
      throw error;
    }
    // GL4-FIX2 F1: VACUUM alone writes the compacted pages to the WAL, so the legacy
    // plaintext term pages only leave the database file on checkpoint.
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec('VACUUM');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  #allocateDurableProducerSeq(scope: StorageScope): number {
    const scopeKey = backendScopeKey(scope);
    return this.#withImmediateTx(() => {
      const existing = this.kernel.engine.db
        .prepare('SELECT next_seq AS nextSeq FROM cm_live_private_seq WHERE scope_key = ?')
        .get(scopeKey) as { nextSeq: number } | undefined;
      const allocated = existing ? Number(existing.nextSeq) : 100_001;
      this.kernel.engine.db
        .prepare(
          `INSERT INTO cm_live_private_seq(scope_key, next_seq)
           VALUES(?, ?)
           ON CONFLICT(scope_key) DO UPDATE SET next_seq = excluded.next_seq`,
        )
        .run(scopeKey, allocated + 1);
      return allocated;
    });
  }

  #withImmediateTx<T>(operation: () => T): T {
    const db = this.kernel.engine.db;
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (!isBusyError(error)) throw error;
      throw new CanonicalOwnershipError('instance-busy', `SQLite private lifecycle tx could not start: ${(error as Error).message}`);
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

  #targetKey(worktreeId: string, kind: 'index' | 'working-tree', diffKind: LiveLocalDiffKind): string {
    return `${worktreeId}:${kind}:${diffKind}`;
  }

  /** Removes a durable private op row; secure_delete keeps payload terms out of the file. */
  #deletePrivateOp(scopeKey: string, opId: string): void {
    this.kernel.engine.db.exec('PRAGMA secure_delete = ON');
    this.#withImmediateTx(() => {
      this.kernel.engine.db
        .prepare('DELETE FROM cm_live_private_ops WHERE scope_key = ? AND op_id = ?')
        .run(scopeKey, opId);
    });
  }

  #buildMaintainCtx(scope: StorageScope, grant: ScopeGrant<unknown>): QualifiedAuthorityCommitContext {
    const bound = this.kernel.bindNew(grant) as unknown as ScopedRuntime;
    bound.requireOperation('maintain');
    const maintFence = this.ensureMaintenanceFence(scope);
    return {
      moduleId: LIVE_MODULE_ID,
      scope,
      storeIncarnation: this.kernel.incarnation,
      requiredOperation: 'maintain',
      fence: maintFence,
      descriptorDigest: LIVE_GENERATION_DESCRIPTOR_DIGEST,
      kernelClock: this.clock,
      assertCommitAuthority: async () => {
        bound.requireOperation('maintain');
      },
    };
  }

  async #completeReplaceOp(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    opId: string,
    payload: PendingReplacePayload,
    options?: ReplaceLatestSnapshotOptions,
  ): Promise<{ readonly retiredSuperseded: boolean; readonly revokedDecryptability: boolean }> {
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();

    // Step 1: Atomically swap active key tracking + blind-indexed encrypted derived terms
    const newTermKeyRefs = JSON.stringify(payload.protectedTerms.map((t) => t.keyRef));
    this.#withImmediateTx(() => {
      this.kernel.engine.db
        .prepare(
          `INSERT INTO cm_live_private_active_keys(scope_key, clone_id, worktree_id, target_key, snapshot_id, key_ref, term_key_refs, updated_at)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(scope_key, clone_id, worktree_id, target_key) DO UPDATE SET
             snapshot_id = excluded.snapshot_id,
             key_ref = excluded.key_ref,
             term_key_refs = excluded.term_key_refs,
             updated_at = excluded.updated_at`,
        )
        .run(
          scopeKey,
          payload.cloneId,
          payload.worktreeId,
          payload.targetKey,
          payload.snapshotId,
          payload.newKeyRef,
          newTermKeyRefs,
          nowIso,
        );

      this.kernel.engine.db
        .prepare(
          `DELETE FROM cm_live_private_derived_index
           WHERE scope_key = ? AND clone_id = ? AND worktree_id = ? AND target_key = ?`,
        )
        .run(scopeKey, payload.cloneId, payload.worktreeId, payload.targetKey);

      const insTerm = this.kernel.engine.db.prepare(
        `INSERT OR IGNORE INTO cm_live_private_derived_index(
           scope_key, clone_id, worktree_id, target_key, snapshot_id, term_token, sealed_term, updated_at
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const entry of payload.protectedTerms) {
        insTerm.run(
          scopeKey,
          payload.cloneId,
          payload.worktreeId,
          payload.targetKey,
          payload.snapshotId,
          entry.termToken,
          entry.sealedTermJson,
          nowIso,
        );
      }
    });

    if (options?.injectFailureAfterStep === 'swap-index') {
      throw new Error('injected private replacement failure after swap-index');
    }

    let retiredSuperseded = false;
    let revokedDecryptability = false;

    if (payload.hadPrev) {
      retiredSuperseded = true;
      if (payload.prevKeyRef) {
        await this.protectedPayloads.revokeKeyRef(payload.prevKeyRef);
        revokedDecryptability = true;
      }
      for (const termKeyRef of payload.prevTermKeyRefs) {
        await this.protectedPayloads.revokeKeyRef(termKeyRef);
      }
      if (options?.injectFailureAfterStep === 'revoke-key') {
        throw new Error('injected private replacement failure after revoke-key');
      }
      // Physically dispose superseded generations on the private view so no prior payload bytes survive!
      const maintainCtx = this.#buildMaintainCtx(scope, grant);
      this.kernel.engine.db.exec('PRAGMA secure_delete = ON');
      await this.kernel.generations!.disposeGenerationsMandatory(maintainCtx, payload.privView);
    }

    // Delete completed op row with secure_delete enabled (never retain derived index terms in ops table!)
    this.#deletePrivateOp(scopeKey, opId);
    if (payload.hadPrev) {
      this.kernel.engine.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      this.kernel.engine.db.exec('VACUUM');
      this.kernel.engine.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }

    return { retiredSuperseded, revokedDecryptability };
  }

  async #completePurgeOp(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    opId: string,
    payload: PendingPurgePayload,
    options?: UnregisterPrivatePurgeOptions,
  ): Promise<UnregisterPrivatePurgeOutcome> {
    const scopeKey = backendScopeKey(scope);
    const maintainCtx = this.#buildMaintainCtx(scope, grant);

    // Revoke active and discarded snapshot and term keys before erasing the operations.
    const currentKeyRows = this.kernel.engine.db
      .prepare(
        `SELECT target_key AS targetKey, key_ref AS keyRef, term_key_refs AS termKeyRefs
         FROM cm_live_private_active_keys
         WHERE scope_key = ? AND clone_id = ? AND worktree_id = ?`,
      )
      .all(scopeKey, payload.cloneId, payload.worktreeId) as unknown as readonly {
      targetKey: string;
      keyRef: string | null;
      termKeyRefs: string;
    }[];

    // The replace ops erased by Step 2 never reach #completeReplaceOp, so the keyRefs they minted
    // are still live in the key custody. `cm_live_private_active_keys` may hold no row naming them
    // (a first replacement of the target never promoted one), so the op payloads are the
    // authoritative record of those keys: read them BEFORE their rows are deleted and revoke them
    // with the rest, otherwise a committed sealed payload keeps opening after the purge claims
    // `decryptabilityRevoked: true`.
    const discardedReplaceOps = this.kernel.engine.db
      .prepare(
        `SELECT payload_json AS payloadJson
         FROM cm_live_private_ops
         WHERE scope_key = ? AND clone_id = ? AND worktree_id = ? AND op_kind = 'replace'
         ORDER BY rowid ASC`,
      )
      .all(scopeKey, payload.cloneId, payload.worktreeId) as unknown as readonly {
      payloadJson: string;
    }[];

    const allKeyRows = [
      ...payload.keyRows,
      ...currentKeyRows.map((r) => ({
        targetKey: r.targetKey,
        keyRef: r.keyRef,
        termKeyRefs: parseStringArray(r.termKeyRefs),
      })),
      ...discardedReplaceOps.flatMap((row) => {
        const discarded = JSON.parse(row.payloadJson) as PendingReplacePayload;
        return [
          {
            targetKey: discarded.targetKey,
            keyRef: discarded.newKeyRef,
            termKeyRefs: discarded.protectedTerms.map((term) => term.keyRef),
          },
          {
            targetKey: discarded.targetKey,
            keyRef: discarded.prevKeyRef,
            termKeyRefs: discarded.prevTermKeyRefs,
          },
        ];
      }),
    ];
    const revokedKeys = new Set<string>();
    const revokedTargets = new Set<string>();
    for (const row of allKeyRows) {
      if (row.keyRef && !revokedKeys.has(row.keyRef)) {
        revokedKeys.add(row.keyRef);
        await this.protectedPayloads.revokeKeyRef(row.keyRef);
      }
      // GL4-FIX2 F3: GL3 stored key rows without termKeyRefs; older pending purge
      // payloads must still recover instead of throwing on the missing field.
      for (const termKeyRef of row.termKeyRefs ?? []) {
        if (!revokedKeys.has(termKeyRef)) {
          revokedKeys.add(termKeyRef);
          await this.protectedPayloads.revokeKeyRef(termKeyRef);
        }
      }
      for (const suffix of ['', ':term']) {
        const targetId = `${scopeKey}:${payload.privView}:${row.targetKey}${suffix}`;
        if (!revokedTargets.has(targetId)) {
          revokedTargets.add(targetId);
          await this.protectedPayloads.revokeTarget(targetId);
        }
      }
    }
    await this.protectedPayloads.revokeViewKey(payload.privView);

    if (options?.injectFailureAfterStep === 'revoke-keys') {
      throw new Error('injected private purge failure after revoke-keys');
    }

    // Step 2: Erase private derived indexes, key tracking rows & any replace ops for this worktree with secure_delete enabled
    this.kernel.engine.db.exec('PRAGMA secure_delete = ON');
    this.#withImmediateTx(() => {
      this.kernel.engine.db
        .prepare(
          `DELETE FROM cm_live_private_derived_index
           WHERE scope_key = ? AND clone_id = ? AND worktree_id = ?`,
        )
        .run(scopeKey, payload.cloneId, payload.worktreeId);
      this.kernel.engine.db
        .prepare(
          `DELETE FROM cm_live_private_active_keys
           WHERE scope_key = ? AND clone_id = ? AND worktree_id = ?`,
        )
        .run(scopeKey, payload.cloneId, payload.worktreeId);
      this.kernel.engine.db
        .prepare(
          `DELETE FROM cm_live_private_ops
           WHERE scope_key = ? AND clone_id = ? AND worktree_id = ? AND op_kind = 'replace'`,
        )
        .run(scopeKey, payload.cloneId, payload.worktreeId);
    });

    if (options?.injectFailureAfterStep === 'erase-index') {
      throw new Error('injected private purge failure after erase-index');
    }

    // Step 3: Execute physical disposal via S3 SqlitePurgeStore (private view only; committed view untouched!)
    const completedJob = await this.kernel.purge!.executePhysicalDisposal({
      scope,
      intentId: payload.purgeIntentId,
      moduleId: LIVE_MODULE_ID,
      storeIncarnation: this.kernel.incarnation,
      targetViews: [payload.privView],
      targetChains: [],
      privacy: 'private',
      generations: this.kernel.generations,
      backend: this.kernel.backend,
      ctx: maintainCtx,
    });

    this.#deletePrivateOp(scopeKey, opId);
    this.kernel.engine.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    this.kernel.engine.db.exec('VACUUM');
    this.kernel.engine.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');

    this.#emitDiagnostic({
      event: 'private-unregister-purged',
      scopeKey,
      cloneId: payload.cloneId,
      worktreeId: payload.worktreeId,
      state: completedJob.state,
      reason: completedJob.payloadDisposition,
    });

    return Object.freeze({
      withdrawn: true,
      purgeIntentId: payload.purgeIntentId,
      purgeJobState: completedJob.state,
      payloadDisposition: completedJob.payloadDisposition,
      decryptabilityRevoked: true,
      derivedIndexesPurged: true,
      committedHistoryPreserved: true,
    });
  }

  /**
   * Resumes and completes any durable replacement or purge operations that were
   * interrupted across crash or restart.
   *
   * Requires 'read' AND 'maintain' authority upfront. Reconciliation reads each prepared
   * replacement's publish witness (its durable published generation plus the view's current
   * generation), so both requirements are asserted BEFORE any operation is processed: a denial
   * raised mid-loop would leave later operations — including the purge of an already withdrawn
   * declaration — unprocessed.
   *
   * Purges are processed BEFORE replacements, and a replacement whose worktree already carries a
   * purge op is dropped untouched. A withdrawal commits the private visibility barrier in the same
   * transaction that stages its purge op, so every barrier-checked read of that view — the
   * replacement's publish witness, its view pointer, its superseded-generation disposal — is denied
   * from then on. Replaying such a replacement first would abort the loop on the withdrawn view and
   * leave the purge, its keys and its derived index pending forever; dropping it costs nothing
   * because `#completePurgeOp` deletes the worktree's replace rows anyway.
   */
  async recoverPendingOperations(scope: StorageScope, grant: ScopeGrant<unknown>): Promise<number> {
    const bound = this.kernel.bindNew(grant) as unknown as ScopedRuntime;
    bound.requireOperation('read');
    this.#buildMaintainCtx(scope, grant);
    const scopeKey = backendScopeKey(scope);
    const pending = this.kernel.engine.db
      .prepare(
        `SELECT op_id AS opId, op_kind AS opKind, state, clone_id AS cloneId, worktree_id AS worktreeId,
                payload_json AS payloadJson
         FROM cm_live_private_ops
         WHERE scope_key = ?
         ORDER BY rowid ASC`,
      )
      .all(scopeKey) as unknown as readonly {
      opId: string;
      opKind: 'replace' | 'purge';
      state: 'prepared' | 'published' | 'pending';
      cloneId: string;
      worktreeId: string;
      payloadJson: string;
    }[];

    const purgedWorktrees = new Set(
      pending.filter((row) => row.opKind === 'purge').map((row) => `${row.cloneId}\0${row.worktreeId}`),
    );
    const ordered = [
      ...pending.filter((row) => row.opKind === 'purge'),
      ...pending.filter(
        (row) => row.opKind === 'replace' && !purgedWorktrees.has(`${row.cloneId}\0${row.worktreeId}`),
      ),
    ];

    let recovered = 0;
    for (const row of ordered) {
      if (row.opKind === 'replace') {
        const payload = JSON.parse(row.payloadJson) as PendingReplacePayload;
        if (row.state === 'prepared') {
          // The publish may have committed before the crash (or before an uncertain-publish error
          // was returned) without the 'published' promotion being recorded. Reconcile against the
          // PUBLISH, never against snapshot content: the snapshot id is content-and-capture derived,
          // so a re-delivery of the same staged capture carries the same id while its own payload was
          // never stored. Only this attempt's durable published generation being the generation
          // currently published on the view proves the successor came from this attempt; anything
          // unproven is discarded without touching keys, index terms or payloads, because completing
          // it would track a keyRef that was never published and revoke the key of the snapshot that
          // IS current. The witness is the producer tag committed with the publish itself (view
          // metadata, same transaction), never the session outcome saved afterwards.
          const normalizedSnapshotId = normalizeSnapshotId(payload.snapshotId);
          const publishedGeneration =
            payload.producerGenerationId === undefined
              ? null
              : await this.adapter.publishedGenerationForProducer(scope, grant, payload.producerGenerationId);
          const currentGeneration =
            publishedGeneration === null
              ? null
              : (await this.adapter.viewPointer(scope, grant, payload.privView)).generation;
          if (publishedGeneration === null || currentGeneration !== publishedGeneration) {
            this.#deletePrivateOp(scopeKey, row.opId);
            continue;
          }
          await this.#completeReplaceOp(scope, grant, row.opId, { ...payload, snapshotId: normalizedSnapshotId });
          recovered += 1;
          continue;
        }
        await this.#completeReplaceOp(scope, grant, row.opId, payload);
        recovered += 1;
      } else if (row.opKind === 'purge') {
        const payload = JSON.parse(row.payloadJson) as PendingPurgePayload;
        await this.#completePurgeOp(scope, grant, row.opId, payload);
        recovered += 1;
      }
    }
    return recovered;
  }

  /**
   * Atomically stores the latest authorized local snapshot (encrypted or metadata-only
   * with zero plaintext fallback and pre-persistence secret/path exclusion), stores
   * derived search terms exclusively as keyed blind-index tokens + sealed envelopes
   * (zero plaintext in DB/WAL/search/temp/logs/backups), retires any superseded snapshot
   * for the same (worktreeId, kind, diffKind) target, revokes superseded decryptability,
   * and physically erases superseded payloads from SQLite and WAL.
   */
  async replaceLatestSnapshot(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    input: ReplaceLatestSnapshotInput,
    fencingToken: ScopeFencingTokenDto,
    options?: ReplaceLatestSnapshotOptions,
  ): Promise<ReplaceLatestSnapshotResult> {
    const scopeKey = backendScopeKey(scope);
    const targetKey = this.#targetKey(input.worktreeId, input.kind, input.diffKind);
    const privView = privateViewName(input.cloneId, input.worktreeId);
    const nowIso = this.clock();
    const nowMs = Date.parse(nowIso);

    // Authorize BEFORE any mutation!
    const bound = this.kernel.bindNew(grant) as unknown as ScopedRuntime;
    bound.requireOperation('write');
    bound.requireOperation('publish');

    // Check previous active keyRef & term keyRefs for this target before replacement
    const prevRow = this.kernel.engine.db
      .prepare(
        `SELECT snapshot_id AS snapshotId, key_ref AS keyRef, term_key_refs AS termKeyRefs
         FROM cm_live_private_active_keys
         WHERE scope_key = ? AND clone_id = ? AND worktree_id = ? AND target_key = ?`,
      )
      .get(scopeKey, input.cloneId, input.worktreeId, targetKey) as
      | { snapshotId: string; keyRef: string | null; termKeyRefs: string }
      | undefined;

    if (prevRow) {
      // Superseded replacement will perform physical disposal: require 'maintain' BEFORE mutating anything!
      this.#buildMaintainCtx(scope, grant);
    }

    let sealed: LiveProtectedPayloadResult;
    let coverageState: 'current' | 'unstable' | 'unavailable';
    let coverageReason: string | undefined;
    let policyRule: string | null = null;

    // 1. Capture instability is explicitly visible and never seals or persists unstable plaintext
    if (input.captureStable === false) {
      sealed = Object.freeze({ state: 'metadata-only', reason: 'metadata:policy-withheld' });
      coverageState = 'unstable';
      coverageReason = isLiveDiagnosticCode(input.unstableReason) ? input.unstableReason : 'unstable-capture';
      this.#emitDiagnostic({
        event: 'private-snapshot-unstable',
        scopeKey,
        cloneId: input.cloneId,
        worktreeId: input.worktreeId,
        state: 'unstable',
        reason: coverageReason,
      });
    } else {
      // 2. Deterministic pre-persistence secret/path exclusion BEFORE calling keyPort.seal
      const policyMatch = evaluatePrePersistencePolicy({
        path: input.path,
        previousPath: input.previousPath,
        plaintext: input.plaintextPayload,
        terms: input.derivedIndexTerms,
      });
      if (policyMatch.excluded) {
        sealed = Object.freeze({ state: 'metadata-only', reason: 'metadata:policy-withheld' });
        coverageState = 'unavailable';
        coverageReason = 'policy-withheld';
        policyRule = policyMatch.rule;
        this.#emitDiagnostic({
          event: 'private-snapshot-policy-withheld',
          scopeKey,
          cloneId: input.cloneId,
          worktreeId: input.worktreeId,
          state: 'metadata-only',
          reason: 'policy-withheld',
          ...(policyRule ? { rule: policyRule } : {}),
        });
      } else {
        // 3. Seal payload via external key port (no plaintext fallback if unavailable!)
        sealed = await this.protectedPayloads.sealForTarget(
          `${scopeKey}:${privView}:${targetKey}`,
          input.plaintextPayload,
        );
        if (sealed.state === 'sealed') {
          coverageState = 'current';
          this.#emitDiagnostic({
            event: 'private-snapshot-sealed',
            scopeKey,
            cloneId: input.cloneId,
            worktreeId: input.worktreeId,
            state: 'sealed',
          });
        } else {
          coverageState = 'unavailable';
          coverageReason = 'key-unavailable';
          this.#emitDiagnostic({
            event: 'private-snapshot-key-unavailable',
            scopeKey,
            cloneId: input.cloneId,
            worktreeId: input.worktreeId,
            state: 'metadata-only',
            reason: 'key-unavailable',
          });
        }
      }
    }
    const disposableFp =
      sealed.state === 'sealed'
        ? (await this.protectedPayloads.disposableFingerprint(privView, input.plaintextPayload)) ??
          createHash('sha256').update(`meta-only:${input.snapshotId}:${nowMs}`).digest('hex')
        : createHash('sha256').update(`meta-only:${input.snapshotId}:${nowMs}`).digest('hex');

    // Encrypt & blind-index derived terms ONLY when the payload itself was authorized & sealed
    const protectedTerms: { readonly termToken: string; readonly sealedTermJson: string; readonly keyRef: string }[] = [];
    if (sealed.state === 'sealed' && input.derivedIndexTerms.length > 0) {
      const seenTokens = new Set<string>();
      for (const term of input.derivedIndexTerms) {
        if (typeof term !== 'string' || term.length === 0) continue;
        const normalized = term.toLowerCase();
        const termToken = await this.protectedPayloads.disposableFingerprint(
          privView,
          Buffer.from(normalized, 'utf8'),
        );
        if (!termToken || seenTokens.has(termToken)) continue;
        const sealedTerm = await this.protectedPayloads.sealForTarget(
          `${scopeKey}:${privView}:${targetKey}:term`,
          Buffer.from(term, 'utf8'),
        );
        if (sealedTerm.state !== 'sealed') continue;
        seenTokens.add(termToken);
        protectedTerms.push({
          termToken,
          sealedTermJson: serializeSealedTerm(sealedTerm),
          keyRef: sealedTerm.keyRef,
        });
      }
    }

    const snapshotId = normalizeSnapshotId(input.snapshotId);
    const fact: LiveLocalSnapshotFactDto = {
      scope: { tenant: scope.tenantId, clone: input.cloneId, worktree: input.worktreeId },
      worktreeId: input.worktreeId,
      snapshotId,
      kind: input.kind,
      diffKind: input.diffKind,
      capturedAt: nowMs,
      diffDigest: disposableFp,
      sealed,
      policyVersion: LIVE_CONTENT_POLICY_VERSION,
    };
    const recordKey = storageKeyForLiveFact(fact);

    const seq = this.#allocateDurableProducerSeq(scope);
    const producerGenerationId = `gen:${String(seq).padStart(10, '0')}`;
    const batch = buildLiveFactBatch({
      scope: { tenant: scope.tenantId, clone: input.cloneId, worktree: input.worktreeId },
      producerName: LIVE_PRODUCER_NAME,
      contractVersion: LIVE_CONTRACT_VERSION,
      policyVersion: LIVE_CONTENT_POLICY_VERSION,
      generationId: producerGenerationId,
      batchId: `batch:priv-${randomUUID()}`,
      facts: [fact],
    });

    const batchReceipt = await this.adapter.deliverBatch(scope, grant, batch, fencingToken, {
      finalBatch: true,
      observationFrontier: { domains: { worktree: input.frontierVersion } },
    });

    const correlation = createGenerationCorrelation({
      producerGenerationId,
      policyVersion: LIVE_CONTENT_POLICY_VERSION,
      view: 'private',
      scope: batch.scope,
      authorizingDeclaration: {
        declarationId: input.declaration.declarationId,
        cloneId: input.declaration.cloneId,
        worktreeId: input.declaration.worktreeId,
        declarationRevision: input.declaration.declarationRevision,
      },
      sourceBoundary: {
        view: 'private',
        oidAlgorithm: 'sha1',
        observedAt: nowMs,
        worktreeId: input.worktreeId,
        headCommit: null,
        captureStable: input.captureStable !== false,
        snapshotIds: [snapshotId],
        configAttributesFingerprint: createHash('sha256').update(LIVE_CONTENT_POLICY_VERSION).digest('hex'),
        ...(sealed.state === 'sealed'
          ? {
              contentFingerprintMode: 'disposable-keyed' as const,
              disposableContentFingerprint: disposableFp,
              disposableKeyRef: sealed.keyRef,
            }
          : { contentFingerprintMode: 'none' as const }),
      },
    });
    const isComplete = sealed.state === 'sealed';
    const completion = buildGenerationCompletionMessage({
      correlation,
      receipts: [batchReceipt],
      completionState: isComplete ? 'complete' : 'partial',
      coverage: [
        {
          axis: input.kind,
          state: isComplete ? 'current' : 'degraded',
          reason: isComplete ? 'current:sealed-latest' : 'content_unavailable:no-key',
          pendingCount: 0,
          complete: isComplete,
        },
      ],
      exclusions: [],
      errors: [],
      remainingWork: 0,
      completedAt: nowMs,
    });

    const newKeyRef = sealed.state === 'sealed' ? sealed.keyRef : null;
    const opId = `priv-replace-${randomUUID()}`;
    const opPayload: PendingReplacePayload = {
      cloneId: input.cloneId,
      worktreeId: input.worktreeId,
      targetKey,
      privView,
      snapshotId,
      producerGenerationId,
      newKeyRef,
      prevKeyRef: prevRow?.keyRef ?? null,
      prevTermKeyRefs: parseStringArray(prevRow?.termKeyRefs),
      hadPrev: prevRow !== undefined,
      protectedTerms,
    };

    // Persist the durable replacement operation BEFORE publish in state 'prepared': if the process
    // dies before the publish transition is recorded, recovery reconciles the op against this
    // attempt's durable published generation and only completes it when that generation is the one
    // currently published.
    // Only blind-index tokens and sealed envelopes are persisted for derived terms.
    this.#withImmediateTx(() => {
      this.kernel.engine.db
        .prepare(
          `INSERT INTO cm_live_private_ops(scope_key, op_id, op_kind, clone_id, worktree_id, state, payload_json, updated_at)
           VALUES(?, ?, 'replace', ?, ?, 'prepared', ?, ?)`,
        )
        .run(scopeKey, opId, input.cloneId, input.worktreeId, JSON.stringify(opPayload), nowIso);
    });

    if (options?.injectFailureAfterStep === 'pre-publish') {
      throw new Error('injected private replacement failure before publish');
    }

    let published: Awaited<ReturnType<LiveStorageAdapter['completeGeneration']>>;
    try {
      published = await this.adapter.completeGeneration(scope, grant, completion, fencingToken, {
        ...(options?.injectFailureAfterStep === 'uncertain-publish'
          ? { injectUncertainPublishAfterCommit: true }
          : {}),
      });
    } catch (error) {
      // The publish outcome is UNCERTAIN here: the adapter can throw after the SQLite commit, so
      // the successor may already be current. Leave the prepared op durable for recovery to
      // reconcile against the published snapshot instead of assuming the publish never committed.
      throw error;
    }
    if (published.status !== 'published') {
      this.#deletePrivateOp(scopeKey, opId);
      throw new Error(`private snapshot generation did not publish: ${published.status}`);
    }

    if (options?.injectFailureAfterStep === 'after-publish-before-promotion') {
      throw new Error('injected private replacement failure after publish before promotion');
    }

    // Record the publish transition durably BEFORE any key/index mutation. Recovery completes a
    // 'published' op directly and reconciles a leftover 'prepared' op against the published snapshot.
    this.#withImmediateTx(() => {
      this.kernel.engine.db
        .prepare(
          `UPDATE cm_live_private_ops SET state = 'published', updated_at = ?
           WHERE scope_key = ? AND op_id = ?`,
        )
        .run(this.clock(), scopeKey, opId);
    });

    if (options?.injectFailureAfterStep === 'publish') {
      throw new Error('injected private replacement failure after publish');
    }

    const { retiredSuperseded, revokedDecryptability } = await this.#completeReplaceOp(
      scope,
      grant,
      opId,
      opPayload,
      options,
    );

    return Object.freeze({
      snapshotId: input.snapshotId,
      recordKey,
      storageGenerationId: published.storageGenerationId,
      sealedState: sealed.state,
      keyRef: newKeyRef,
      sealedPayload: sealed.state === 'sealed' ? sealed : null,
      retiredSuperseded,
      revokedDecryptability,
      coverageState,
      ...(coverageReason !== undefined ? { coverageReason } : {}),
      policyRule,
    });
  }

  async readLatestSnapshot(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    query: ReadLatestSnapshotQuery,
  ): Promise<ReadLatestSnapshotResult> {
    const privView = privateViewName(query.cloneId, query.worktreeId);
    const recordKey = `priv-snap:${query.worktreeId}:${query.kind}:${query.diffKind}`;
    const raw = await this.adapter.readCurrentRecord(scope, grant, privView, recordKey);
    if (raw === null) {
      return Object.freeze({ status: 'not_found', snapshotId: null, plaintext: null });
    }
    const dto = decodeStoredLiveFact<LiveLocalSnapshotFactDto>(raw);
    if (dto.sealed.state === 'metadata-only') {
      return Object.freeze({
        status: 'content_unavailable',
        snapshotId: dto.snapshotId,
        plaintext: null,
        reason: dto.sealed.reason,
      });
    }
    const plaintext = await this.protectedPayloads.openSealed({
      state: 'sealed',
      algorithm: dto.sealed.algorithm,
      keyRef: dto.sealed.keyRef,
      ciphertext: dto.sealed.ciphertext,
    });
    return Object.freeze({
      status: 'available',
      snapshotId: dto.snapshotId,
      plaintext,
    });
  }

  /** Searches encrypted private derived index using a keyed HMAC blind-index token
   * (zero plaintext stored in SQLite). Returns empty when key is unavailable/revoked. */
  async searchDerivedIndex(
    scope: StorageScope,
    cloneId: string,
    worktreeId: string,
    queryTerm: string,
  ): Promise<readonly DerivedSearchMatch[]> {
    this.kernel.engine.assertOwnership();
    if (typeof queryTerm !== 'string' || queryTerm.length === 0) return Object.freeze([]);
    const scopeKey = backendScopeKey(scope);
    const privView = privateViewName(cloneId, worktreeId);
    const token = await this.protectedPayloads.disposableFingerprint(
      privView,
      Buffer.from(queryTerm.toLowerCase(), 'utf8'),
    );
    if (!token) return Object.freeze([]);
    const rows = this.kernel.engine.db
      .prepare(
        `SELECT target_key AS targetKey, snapshot_id AS snapshotId, term_token AS termToken
         FROM cm_live_private_derived_index
         WHERE scope_key = ? AND clone_id = ? AND worktree_id = ? AND term_token = ?
         ORDER BY target_key ASC`,
      )
      .all(scopeKey, cloneId, worktreeId, token) as unknown as readonly DerivedSearchMatch[];
    return Object.freeze(rows.map((r) => Object.freeze({ ...r })));
  }

  /** Synchronously decrypts authorized derived index terms from SQLite sealed envelopes.
   * Returns empty if the external key is unavailable or revoked. */
  listDerivedIndexTerms(scope: StorageScope, cloneId: string, worktreeId: string): readonly string[] {
    this.kernel.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const rows = this.kernel.engine.db
      .prepare(
        `SELECT sealed_term AS sealedTerm FROM cm_live_private_derived_index
         WHERE scope_key = ? AND clone_id = ? AND worktree_id = ?`,
      )
      .all(scopeKey, cloneId, worktreeId) as unknown as readonly { sealedTerm: string }[];
    const terms = new Set<string>();
    for (const row of rows) {
      try {
        const envelope = deserializeSealedTerm(row.sealedTerm);
        if (!envelope) continue;
        const plain = this.protectedPayloads.openSealedSync(envelope);
        if (plain !== null) {
          terms.add(Buffer.from(plain).toString('utf8'));
        }
      } catch {
        /* revoked or unopenable term envelope stays inaccessible */
      }
    }
    return Object.freeze([...terms].sort());
  }

  /** Async equivalent of listDerivedIndexTerms for external async-only key providers. */
  async listDerivedIndexTermsAsync(
    scope: StorageScope,
    cloneId: string,
    worktreeId: string,
  ): Promise<readonly string[]> {
    this.kernel.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const rows = this.kernel.engine.db
      .prepare(
        `SELECT sealed_term AS sealedTerm FROM cm_live_private_derived_index
         WHERE scope_key = ? AND clone_id = ? AND worktree_id = ?`,
      )
      .all(scopeKey, cloneId, worktreeId) as unknown as readonly { sealedTerm: string }[];
    const terms = new Set<string>();
    for (const row of rows) {
      try {
        const envelope = deserializeSealedTerm(row.sealedTerm);
        if (!envelope) continue;
        const plain = await this.protectedPayloads.openSealed(envelope);
        terms.add(Buffer.from(plain).toString('utf8'));
      } catch {
        /* revoked or unopenable term envelope stays inaccessible */
      }
    }
    return Object.freeze([...terms].sort());
  }

  /**
   * Unregisters the declaration atomically, revokes all private decryption keys and
   * view keys, wipes private derived indexes, and executes full physical SQLite/WAL
   * disposal of the private view while preserving all committed history.
   */
  async unregisterAndPurgePrivate(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    revocation: DeclarationRevocationDto,
    options?: UnregisterPrivatePurgeOptions,
  ): Promise<UnregisterPrivatePurgeOutcome> {
    // 1. Authorize maintenance BEFORE ANY destructive work (declaration withdrawal, key revocation, index wipe)!
    this.#buildMaintainCtx(scope, grant);

    const scopeKey = backendScopeKey(scope);
    const privView = privateViewName(revocation.cloneId, revocation.worktreeId);
    const keyRows = this.kernel.engine.db
      .prepare(
        `SELECT target_key AS targetKey, key_ref AS keyRef, term_key_refs AS termKeyRefs
         FROM cm_live_private_active_keys
         WHERE scope_key = ? AND clone_id = ? AND worktree_id = ?`,
      )
      .all(scopeKey, revocation.cloneId, revocation.worktreeId) as unknown as readonly {
      targetKey: string;
      keyRef: string | null;
      termKeyRefs: string;
    }[];

    // 2. Atomic declaration withdrawal + durable purge op staging in ONE commit: an interruption right
    //    after the withdrawal MUST NOT lose the obligation to purge the private view already sealed.
    const opId = `priv-purge-${randomUUID()}`;
    const staged: { payload?: PendingPurgePayload } = {};
    this.declarations.unregister(scope, revocation, {
      onWithdrawnInTx: (receipt) => {
        const payload: PendingPurgePayload = {
          cloneId: revocation.cloneId,
          worktreeId: revocation.worktreeId,
          privView,
          purgeIntentId: receipt.purgeIntentId,
          keyRows: keyRows.map((r) => ({
            targetKey: r.targetKey,
            keyRef: r.keyRef,
            termKeyRefs: parseStringArray(r.termKeyRefs),
          })),
        };
        this.kernel.engine.db
          .prepare(
            `INSERT INTO cm_live_private_ops(scope_key, op_id, op_kind, clone_id, worktree_id, state, payload_json, updated_at)
             VALUES(?, ?, 'purge', ?, ?, 'pending', ?, ?)`,
          )
          .run(scopeKey, opId, revocation.cloneId, revocation.worktreeId, JSON.stringify(payload), this.clock());
        staged.payload = payload;
      },
    });
    const opPayload = staged.payload;
    if (!opPayload) {
      throw new Error('private purge op was not staged with the declaration withdrawal');
    }

    if (options?.injectFailureAfterStep === 'withdraw-committed') {
      throw new Error('injected private purge failure after withdraw-committed');
    }

    return this.#completePurgeOp(scope, grant, opId, opPayload, options);
  }
}
