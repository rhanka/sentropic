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
  buildLiveFactBatch,
  buildLiveGenerationCompletionMessage,
  canonicalDecodeLiveValue,
  canonicalEncodeLiveValue,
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

const isBusyError = (error: unknown): boolean => /busy|locked/i.test((error as Error)?.message ?? '');

export class LivePrivateLifecycle {
  private producerSeq = 100_000;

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
    this.kernel.engine.db.exec(`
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
  ): Promise<ReplaceLatestSnapshotResult> {
    const scopeKey = backendScopeKey(scope);
    const targetKey = this.#targetKey(input.worktreeId, input.kind, input.diffKind);
    const privView = privateViewName(input.cloneId, input.worktreeId);
    const nowIso = this.clock();
    const nowMs = Date.parse(nowIso);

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

    let sealed: LiveProtectedPayloadResult;
    let coverageState: 'current' | 'unstable' | 'unavailable';
    let coverageReason: string | undefined;
    let policyRule: string | null = null;

    // 1. Capture instability is explicitly visible and never seals or persists unstable plaintext
    if (input.captureStable === false) {
      sealed = Object.freeze({ state: 'metadata-only', reason: 'metadata:policy-withheld' });
      coverageState = 'unstable';
      coverageReason = input.unstableReason ?? 'unstable-capture';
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
          sealedTermJson: canonicalEncodeLiveValue(sealedTerm),
          keyRef: sealedTerm.keyRef,
        });
      }
    }

    const fact: LiveLocalSnapshotFactDto = {
      scope: { tenant: scope.tenantId, clone: input.cloneId, worktree: input.worktreeId },
      worktreeId: input.worktreeId,
      snapshotId: input.snapshotId,
      kind: input.kind,
      diffKind: input.diffKind,
      capturedAt: nowMs,
      diffDigest: disposableFp,
      sealed,
      policyVersion: LIVE_CONTENT_POLICY_VERSION,
    };
    const recordKey = storageKeyForLiveFact(fact);

    const seq = ++this.producerSeq;
    const producerGenerationId = `gen:${String(seq).padStart(10, '0')}`;
    const batch = buildLiveFactBatch({
      scope: { tenant: scope.tenantId, clone: input.cloneId, worktree: input.worktreeId },
      producerName: LIVE_PRODUCER_NAME,
      contractVersion: LIVE_CONTRACT_VERSION,
      policyVersion: LIVE_POLICY_VERSION,
      generationId: producerGenerationId,
      batchId: `batch:priv-${randomUUID()}`,
      facts: [fact],
    });

    const batchReceipt = await this.adapter.deliverBatch(scope, grant, batch, fencingToken, {
      finalBatch: true,
      observationFrontier: { domains: { worktree: input.frontierVersion } },
    });

    const completion = buildLiveGenerationCompletionMessage({
      producerGenerationId,
      policyVersion: LIVE_POLICY_VERSION,
      view: 'private',
      scope: batch.scope,
      authorizingDeclaration: {
        declarationId: input.declaration.declarationId,
        cloneId: input.declaration.cloneId,
        worktreeId: input.declaration.worktreeId,
        declarationRevision: input.declaration.declarationRevision,
      },
      receipts: [batchReceipt],
      completionState: 'complete',
      completedAt: nowMs,
    });

    const published = await this.adapter.completeGeneration(scope, grant, completion, fencingToken);

    // Atomically replace blind-indexed encrypted derived terms & active keyRefs for this target
    const newKeyRef = sealed.state === 'sealed' ? sealed.keyRef : null;
    const newTermKeyRefs = JSON.stringify(protectedTerms.map((t) => t.keyRef));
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
        .run(scopeKey, input.cloneId, input.worktreeId, targetKey, input.snapshotId, newKeyRef, newTermKeyRefs, nowIso);

      this.kernel.engine.db
        .prepare(
          `DELETE FROM cm_live_private_derived_index
           WHERE scope_key = ? AND clone_id = ? AND worktree_id = ? AND target_key = ?`,
        )
        .run(scopeKey, input.cloneId, input.worktreeId, targetKey);

      const insTerm = this.kernel.engine.db.prepare(
        `INSERT OR IGNORE INTO cm_live_private_derived_index(
           scope_key, clone_id, worktree_id, target_key, snapshot_id, term_token, sealed_term, updated_at
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const entry of protectedTerms) {
        insTerm.run(
          scopeKey,
          input.cloneId,
          input.worktreeId,
          targetKey,
          input.snapshotId,
          entry.termToken,
          entry.sealedTermJson,
          nowIso,
        );
      }
    });

    let retiredSuperseded = false;
    let revokedDecryptability = false;

    if (prevRow) {
      retiredSuperseded = true;
      if (prevRow.keyRef) {
        await this.protectedPayloads.revokeKeyRef(prevRow.keyRef);
        revokedDecryptability = true;
      }
      try {
        const prevTermRefs = JSON.parse(prevRow.termKeyRefs) as unknown;
        if (Array.isArray(prevTermRefs)) {
          for (const ref of prevTermRefs) {
            if (typeof ref === 'string') {
              await this.protectedPayloads.revokeKeyRef(ref);
            }
          }
        }
      } catch {
        /* ignore malformed historical tracking */
      }
      // Physically dispose superseded generations on the private view so no prior payload bytes survive!
      const maintainCtx = this.#buildMaintainCtx(scope, grant);
      this.kernel.engine.db.exec('PRAGMA secure_delete = ON');
      await this.kernel.generations!.disposeGenerationsMandatory(maintainCtx, privView);
      this.kernel.engine.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      this.kernel.engine.db.exec('VACUUM');
      this.kernel.engine.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }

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
    const dto = canonicalDecodeLiveValue<LiveLocalSnapshotFactDto>(raw);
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
      algorithm: dto.sealed.algorithm as 'aes-256-gcm',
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
        const envelope = canonicalDecodeLiveValue<LiveSealedPayloadEnvelope>(row.sealedTerm);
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
        const envelope = canonicalDecodeLiveValue<LiveSealedPayloadEnvelope>(row.sealedTerm);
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
  ): Promise<UnregisterPrivatePurgeOutcome> {
    const scopeKey = backendScopeKey(scope);
    const privView = privateViewName(revocation.cloneId, revocation.worktreeId);

    // 1. Atomic declaration withdrawal + delayed-work cancellation + private barrier + durable purge job
    const unregReceipt = this.declarations.unregister(scope, revocation);

    // 2. Collect and revoke all active keyRefs, term keyRefs & view disposable key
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

    for (const row of keyRows) {
      if (row.keyRef) await this.protectedPayloads.revokeKeyRef(row.keyRef);
      try {
        const termRefs = JSON.parse(row.termKeyRefs) as unknown;
        if (Array.isArray(termRefs)) {
          for (const ref of termRefs) {
            if (typeof ref === 'string') await this.protectedPayloads.revokeKeyRef(ref);
          }
        }
      } catch {
        /* ignore malformed tracking */
      }
      await this.protectedPayloads.revokeTarget(`${scopeKey}:${privView}:${row.targetKey}`);
      await this.protectedPayloads.revokeTarget(`${scopeKey}:${privView}:${row.targetKey}:term`);
    }
    await this.protectedPayloads.revokeViewKey(privView);

    // 3. Erase private derived indexes & key tracking rows with secure_delete enabled
    this.kernel.engine.db.exec('PRAGMA secure_delete = ON');
    this.#withImmediateTx(() => {
      this.kernel.engine.db
        .prepare(
          `DELETE FROM cm_live_private_derived_index
           WHERE scope_key = ? AND clone_id = ? AND worktree_id = ?`,
        )
        .run(scopeKey, revocation.cloneId, revocation.worktreeId);
      this.kernel.engine.db
        .prepare(
          `DELETE FROM cm_live_private_active_keys
           WHERE scope_key = ? AND clone_id = ? AND worktree_id = ?`,
        )
        .run(scopeKey, revocation.cloneId, revocation.worktreeId);
    });

    // 4. Execute physical disposal via S3 SqlitePurgeStore (private view only; committed view untouched!)
    const maintainCtx = this.#buildMaintainCtx(scope, grant);
    const completedJob = await this.kernel.purge!.executePhysicalDisposal({
      scope,
      intentId: unregReceipt.purgeIntentId,
      moduleId: LIVE_MODULE_ID,
      storeIncarnation: this.kernel.incarnation,
      targetViews: [privView],
      targetChains: [],
      privacy: 'private',
      generations: this.kernel.generations,
      backend: this.kernel.backend,
      ctx: maintainCtx,
    });

    this.#emitDiagnostic({
      event: 'private-unregister-purged',
      scopeKey,
      cloneId: revocation.cloneId,
      worktreeId: revocation.worktreeId,
      state: completedJob.state,
      reason: completedJob.payloadDisposition,
    });

    return Object.freeze({
      withdrawn: true,
      purgeIntentId: unregReceipt.purgeIntentId,
      purgeJobState: completedJob.state,
      payloadDisposition: completedJob.payloadDisposition,
      decryptabilityRevoked: true,
      derivedIndexesPurged: true,
      committedHistoryPreserved: true,
    });
  }
}
