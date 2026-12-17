// Row 18 (L3a-L1) — Hardened durable live workspace declaration registry
// (SPEC_L3A §§1.3, 4.5–4.6, 20; LIVE §§4, 12; plan/09 L3a-L1).
//
// Enforces:
// - Exact L6a identity triangle (declarationId, cloneId, worktreeId) with ZERO
//   fingerprint fallback.
// - Monotonic predecessor-revision predicate on every revision / rebind (no blind upsert).
// - Atomic unregister in ONE SQLite BEGIN IMMEDIATE transaction:
//     (1) withdraw declaration,
//     (2) cancel delayed work and revoke active declaration fences,
//     (3) activate private visibility barrier,
//     (4) create durable private purge job.
//   Any injected or runtime failure rolls back ALL steps atomically.

import { randomUUID } from 'node:crypto';
import { backendScopeKey } from '../storage/backend.js';
import type { StorageScope } from '../storage/contracts.js';
import {
  StorageCasConflictError,
  StorageDeniedError,
  StorageInvalidCommandError,
} from '../storage/errors.js';
import { CanonicalOwnershipError } from '../storage/instance-ownership.js';
import type { SqliteEngine } from '../storage/sqlite/engine.js';
import type { SqliteFenceStore } from '../storage/sqlite/fences.js';
import type { LiveViewKind } from './codecs.js';
import {
  deriveDeclarationIdentity,
  INITIAL_BINDING_REVISION,
  INITIAL_DECLARATION_REVISION,
  validateDeclarationRevocation,
  validateWorkspaceDeclaration,
  type DeclarationIdentityDto,
  type DeclarationRevocationDto,
  type DeriveDeclarationIdentityInput,
  type WorkspaceDeclarationDto,
} from '../live-storage/registration.js';
import { privateViewName } from './descriptor.js';

export interface RegisteredLiveDeclaration {
  readonly scopeKey: string;
  readonly declaration: WorkspaceDeclarationDto;
  readonly status: 'declared' | 'withdrawn';
  readonly updatedAt: string;
}

export interface LiveDelayedWorkInput {
  readonly workId: string;
  readonly declarationId: string;
  readonly cloneId: string;
  readonly worktreeId: string;
  readonly kind: string;
}

export interface LiveDelayedWorkRow extends LiveDelayedWorkInput {
  readonly status: 'pending' | 'cancelled' | 'completed';
  readonly createdAt: string;
}

export interface RebindDeclarationInput {
  readonly declarationId: string;
  readonly cloneId: string;
  readonly worktreeId: string;
  readonly serverWorkspaceId: string;
  readonly serverIssuer: string;
  readonly bindingRevision: number;
}

export interface LiveFenceBindingRow {
  readonly scopeKey: string;
  readonly fenceId: string;
  readonly epoch: string;
  readonly principalId: string;
  readonly declarationId: string;
  readonly cloneId: string;
  readonly worktreeId: string;
  readonly declarationRevision: number;
  readonly viewKind: LiveViewKind;
  readonly viewName: string;
  readonly expiresAtMs: number;
  readonly revoked: boolean;
  readonly createdAt: string;
}

export interface RecordLiveFenceBindingInput {
  readonly fenceId: string;
  readonly epoch: string;
  readonly principalId: string;
  readonly declarationId: string;
  readonly cloneId: string;
  readonly worktreeId: string;
  readonly declarationRevision: number;
  readonly viewKind: LiveViewKind;
  readonly viewName: string;
  readonly expiresAtMs: number;
}

export interface AtomicUnregisterOptions {
  /** Test seam for crash/failure injection between atomic unregister steps. */
  readonly injectFailureAfterStep?: 'withdraw' | 'cancel-work' | 'barrier';
  /**
   * Runs inside the same `BEGIN IMMEDIATE` transaction that makes the withdrawal visible, so any
   * dependent durable state (e.g. the private purge op) commits atomically with it.
   */
  readonly onWithdrawnInTx?: (receipt: AtomicUnregisterReceipt) => void;
}

export interface AtomicUnregisterReceipt {
  readonly withdrawn: true;
  readonly declarationId: string;
  readonly cloneId: string;
  readonly worktreeId: string;
  readonly cancelledDelayedWork: number;
  readonly privateBarrierActivated: true;
  readonly privateView: string;
  readonly purgeIntentId: string;
}

export type RebindInvalidationHook = (
  scope: StorageScope,
  declaration: WorkspaceDeclarationDto,
  previousBindingRevision: number | undefined,
) => void;

export type RevocationInvalidationHook = (
  scope: StorageScope,
  revocation: DeclarationRevocationDto,
) => void;

const isBusyError = (error: unknown): boolean => /busy|locked/i.test((error as Error)?.message ?? '');

export class LiveDeclarationRegistry {
  private readonly rebindHooks: RebindInvalidationHook[] = [];
  private readonly revocationHooks: RevocationInvalidationHook[] = [];

  constructor(
    private readonly engine: SqliteEngine,
    private readonly clock: () => string = () => new Date().toISOString(),
    private readonly fences?: SqliteFenceStore,
  ) {
    this.#ensureSchema();
  }

  #ensureSchema(): void {
    this.engine.db.exec(`
      CREATE TABLE IF NOT EXISTS cm_live_declarations (
        scope_key TEXT NOT NULL,
        declaration_id TEXT NOT NULL,
        clone_id TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        declaration_revision INTEGER NOT NULL,
        binding_revision INTEGER,
        status TEXT NOT NULL,
        declaration_json TEXT NOT NULL,
        revocation_json TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, declaration_id, clone_id, worktree_id)
      );
      CREATE INDEX IF NOT EXISTS idx_cm_live_decl_clone
        ON cm_live_declarations(scope_key, clone_id, status);
      CREATE TABLE IF NOT EXISTS cm_live_delayed_work (
        scope_key TEXT NOT NULL,
        work_id TEXT NOT NULL,
        declaration_id TEXT NOT NULL,
        clone_id TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, work_id)
      );
      CREATE INDEX IF NOT EXISTS idx_cm_live_delayed_decl
        ON cm_live_delayed_work(scope_key, declaration_id, status);
      CREATE TABLE IF NOT EXISTS cm_live_fence_bindings (
        scope_key TEXT NOT NULL,
        fence_id TEXT NOT NULL,
        epoch TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        declaration_id TEXT NOT NULL,
        clone_id TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        declaration_revision INTEGER NOT NULL,
        view_kind TEXT NOT NULL,
        view_name TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, fence_id)
      );
      CREATE INDEX IF NOT EXISTS idx_cm_live_fence_bindings_decl
        ON cm_live_fence_bindings(scope_key, declaration_id, clone_id, worktree_id, revoked);
    `);
  }

  recordFenceBindingInTx(scope: StorageScope, input: RecordLiveFenceBindingInput): void {
    this.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    this.engine.db
      .prepare(
        `INSERT INTO cm_live_fence_bindings(
           scope_key, fence_id, epoch, principal_id,
           declaration_id, clone_id, worktree_id, declaration_revision,
           view_kind, view_name, expires_at_ms, revoked, created_at
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        scopeKey,
        input.fenceId,
        input.epoch,
        input.principalId,
        input.declarationId,
        input.cloneId,
        input.worktreeId,
        input.declarationRevision,
        input.viewKind,
        input.viewName,
        input.expiresAtMs,
        nowIso,
      );
  }

  markFenceBindingRevokedInTx(scope: StorageScope, fenceId: string): void {
    this.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    this.engine.db
      .prepare(
        `UPDATE cm_live_fence_bindings
         SET revoked = 1
         WHERE scope_key = ? AND fence_id = ?`,
      )
      .run(scopeKey, fenceId);
  }

  findFenceBinding(scope: StorageScope, fenceId: string): LiveFenceBindingRow | null {
    this.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const row = this.engine.db
      .prepare(
        `SELECT scope_key AS scopeKey, fence_id AS fenceId, epoch, principal_id AS principalId,
                declaration_id AS declarationId, clone_id AS cloneId, worktree_id AS worktreeId,
                declaration_revision AS declarationRevision, view_kind AS viewKind,
                view_name AS viewName, expires_at_ms AS expiresAtMs, revoked, created_at AS createdAt
         FROM cm_live_fence_bindings
         WHERE scope_key = ? AND fence_id = ?`,
      )
      .get(scopeKey, fenceId) as
      | (Omit<LiveFenceBindingRow, 'revoked' | 'declarationRevision' | 'expiresAtMs'> & {
          revoked: number;
          declarationRevision: number;
          expiresAtMs: number;
        })
      | undefined;
    if (!row) return null;
    return Object.freeze({
      ...row,
      declarationRevision: Number(row.declarationRevision),
      expiresAtMs: Number(row.expiresAtMs),
      revoked: Number(row.revoked) !== 0,
    });
  }

  #revokeDeclarationFencesInTx(
    scope: StorageScope,
    triangle: DeclarationIdentityDto,
    maxRevisionExclusive?: number,
  ): number {
    const scopeKey = backendScopeKey(scope);
    const activeBindings = (
      maxRevisionExclusive !== undefined
        ? this.engine.db
            .prepare(
              `SELECT fence_id AS fenceId
               FROM cm_live_fence_bindings
               WHERE scope_key = ? AND declaration_id = ? AND clone_id = ? AND worktree_id = ?
                 AND revoked = 0 AND declaration_revision < ?`,
            )
            .all(scopeKey, triangle.declarationId, triangle.cloneId, triangle.worktreeId, maxRevisionExclusive)
        : this.engine.db
            .prepare(
              `SELECT fence_id AS fenceId
               FROM cm_live_fence_bindings
               WHERE scope_key = ? AND declaration_id = ? AND clone_id = ? AND worktree_id = ?
                 AND revoked = 0`,
            )
            .all(scopeKey, triangle.declarationId, triangle.cloneId, triangle.worktreeId)
    ) as unknown as readonly { fenceId: string }[];

    if (activeBindings.length === 0) return 0;

    if (maxRevisionExclusive !== undefined) {
      this.engine.db
        .prepare(
          `UPDATE cm_live_fence_bindings
           SET revoked = 1
           WHERE scope_key = ? AND declaration_id = ? AND clone_id = ? AND worktree_id = ?
             AND revoked = 0 AND declaration_revision < ?`,
        )
        .run(scopeKey, triangle.declarationId, triangle.cloneId, triangle.worktreeId, maxRevisionExclusive);
    } else {
      this.engine.db
        .prepare(
          `UPDATE cm_live_fence_bindings
           SET revoked = 1
           WHERE scope_key = ? AND declaration_id = ? AND clone_id = ? AND worktree_id = ?
             AND revoked = 0`,
        )
        .run(scopeKey, triangle.declarationId, triangle.cloneId, triangle.worktreeId);
    }

    if (this.fences) {
      for (const { fenceId } of activeBindings) {
        const existing = this.fences.inspectFence(scope, fenceId);
        if (existing) {
          this.fences.rotateFence(
            scope,
            Object.freeze({ fenceId, epoch: String(BigInt(existing.epoch) + 1n) }),
            existing.incarnation,
            'revoked-fence',
            null,
            true,
          );
        }
      }
    }
    return activeBindings.length;
  }

  onRebind(hook: RebindInvalidationHook): void {
    this.rebindHooks.push(hook);
  }

  onRevocation(hook: RevocationInvalidationHook): void {
    this.revocationHooks.push(hook);
  }

  #withImmediateTx<T>(operation: () => T): T {
    const db = this.engine.db;
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (!isBusyError(error)) throw error;
      throw new CanonicalOwnershipError('instance-busy', `SQLite declaration tx could not start: ${(error as Error).message}`);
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

  #assertExactTriangle(
    declaration: WorkspaceDeclarationDto,
    expectedDerivation?: DeriveDeclarationIdentityInput,
  ): void {
    const checked = validateWorkspaceDeclaration(declaration);
    if (!checked.ok) {
      throw new StorageInvalidCommandError(`invalid workspace declaration: ${checked.errors.join('; ')}`);
    }
    if (
      !declaration.declarationId ||
      !declaration.cloneId ||
      !declaration.worktreeId
    ) {
      throw new StorageInvalidCommandError('declaration requires the exact identity triangle (declarationId, cloneId, worktreeId)');
    }
    if (expectedDerivation) {
      const derived = deriveDeclarationIdentity(expectedDerivation);
      if (
        derived.declarationId !== declaration.declarationId ||
        derived.cloneId !== declaration.cloneId ||
        derived.worktreeId !== declaration.worktreeId
      ) {
        throw new StorageInvalidCommandError('declaration identity triangle does not match canonical L6a derivation');
      }
    }
  }

  register(
    scope: StorageScope,
    declaration: WorkspaceDeclarationDto,
    options?: { readonly expectedDerivation?: DeriveDeclarationIdentityInput },
  ): RegisteredLiveDeclaration {
    this.#assertExactTriangle(declaration, options?.expectedDerivation);
    if (declaration.tenant !== scope.tenantId) {
      throw new StorageDeniedError('declaration tenant does not match storage scope');
    }
    if (declaration.declarationRevision !== INITIAL_DECLARATION_REVISION) {
      throw new StorageInvalidCommandError(`initial declaration must start at revision ${INITIAL_DECLARATION_REVISION}`);
    }
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();

    return this.#withImmediateTx(() => {
      const existing = this.engine.db
        .prepare(
          `SELECT status FROM cm_live_declarations
           WHERE scope_key = ? AND declaration_id = ? AND clone_id = ? AND worktree_id = ?`,
        )
        .get(scopeKey, declaration.declarationId, declaration.cloneId, declaration.worktreeId) as
        | { status: string }
        | undefined;
      if (existing) {
        throw new StorageCasConflictError('declaration already exists; use revise() with incremented revision');
      }
      this.engine.db
        .prepare(
          `INSERT INTO cm_live_declarations(
             scope_key, declaration_id, clone_id, worktree_id,
             declaration_revision, binding_revision, status,
             declaration_json, revocation_json, updated_at
           ) VALUES(?, ?, ?, ?, ?, ?, 'declared', ?, NULL, ?)`,
        )
        .run(
          scopeKey,
          declaration.declarationId,
          declaration.cloneId,
          declaration.worktreeId,
          declaration.declarationRevision,
          declaration.bindingRevision ?? null,
          JSON.stringify(declaration),
          nowIso,
        );
      return Object.freeze({
        scopeKey,
        declaration: Object.freeze({ ...declaration }),
        status: 'declared',
        updatedAt: nowIso,
      });
    });
  }

  revise(scope: StorageScope, declaration: WorkspaceDeclarationDto): RegisteredLiveDeclaration {
    this.#assertExactTriangle(declaration);
    if (declaration.tenant !== scope.tenantId) {
      throw new StorageDeniedError('declaration tenant does not match storage scope');
    }
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();

    return this.#withImmediateTx(() => {
      const current = this.engine.db
        .prepare(
          `SELECT declaration_revision AS declarationRevision, binding_revision AS bindingRevision,
                  status, declaration_json AS declarationJson
           FROM cm_live_declarations
           WHERE scope_key = ? AND declaration_id = ? AND clone_id = ? AND worktree_id = ?`,
        )
        .get(scopeKey, declaration.declarationId, declaration.cloneId, declaration.worktreeId) as
        | {
            declarationRevision: number;
            bindingRevision: number | null;
            status: string;
            declarationJson: string;
          }
        | undefined;

      if (!current) {
        throw new StorageInvalidCommandError('unknown declaration; register revision 1 first');
      }
      if (current.status !== 'declared') {
        throw new StorageDeniedError('cannot revise a withdrawn declaration');
      }
      const expectedNext = Number(current.declarationRevision) + 1;
      if (declaration.declarationRevision !== expectedNext) {
        throw new StorageCasConflictError(
          `declaration revision must strictly increment from ${current.declarationRevision} to ${expectedNext}`,
        );
      }
      if (
        current.bindingRevision !== null &&
        declaration.bindingRevision !== undefined &&
        declaration.bindingRevision < Number(current.bindingRevision)
      ) {
        throw new StorageCasConflictError('binding revision cannot decrease');
      }

      const prevBinding = current.bindingRevision !== null ? Number(current.bindingRevision) : undefined;
      this.engine.db
        .prepare(
          `UPDATE cm_live_declarations
           SET declaration_revision = ?, binding_revision = ?, declaration_json = ?, updated_at = ?
           WHERE scope_key = ? AND declaration_id = ? AND clone_id = ? AND worktree_id = ?`,
        )
        .run(
          declaration.declarationRevision,
          declaration.bindingRevision ?? null,
          JSON.stringify(declaration),
          nowIso,
          scopeKey,
          declaration.declarationId,
          declaration.cloneId,
          declaration.worktreeId,
        );

      // Atomically revoke fences issued under older revisions of this exact declaration
      this.#revokeDeclarationFencesInTx(
        scope,
        {
          declarationId: declaration.declarationId,
          cloneId: declaration.cloneId,
          worktreeId: declaration.worktreeId,
        },
        declaration.declarationRevision,
      );

      if (declaration.bindingRevision !== prevBinding) {
        for (const hook of this.rebindHooks) {
          hook(scope, declaration, prevBinding);
        }
      }

      return Object.freeze({
        scopeKey,
        declaration: Object.freeze({ ...declaration }),
        status: 'declared',
        updatedAt: nowIso,
      });
    });
  }

  rebind(scope: StorageScope, input: RebindDeclarationInput): RegisteredLiveDeclaration {
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();

    return this.#withImmediateTx(() => {
      const current = this.engine.db
        .prepare(
          `SELECT declaration_revision AS declarationRevision, binding_revision AS bindingRevision,
                  status, declaration_json AS declarationJson
           FROM cm_live_declarations
           WHERE scope_key = ? AND declaration_id = ? AND clone_id = ? AND worktree_id = ?`,
        )
        .get(scopeKey, input.declarationId, input.cloneId, input.worktreeId) as
        | {
            declarationRevision: number;
            bindingRevision: number | null;
            status: string;
            declarationJson: string;
          }
        | undefined;
      if (!current) throw new StorageInvalidCommandError('unknown declaration for rebind');
      if (current.status !== 'declared') throw new StorageDeniedError('cannot rebind a withdrawn declaration');

      const prevBinding = current.bindingRevision !== null ? Number(current.bindingRevision) : undefined;
      const minExpected = prevBinding === undefined ? INITIAL_BINDING_REVISION : prevBinding + 1;
      if (!Number.isSafeInteger(input.bindingRevision) || input.bindingRevision < minExpected) {
        throw new StorageCasConflictError(`rebind requires bindingRevision >= ${minExpected}`);
      }

      const existingDecl = JSON.parse(current.declarationJson) as WorkspaceDeclarationDto;
      const updated: WorkspaceDeclarationDto = {
        ...existingDecl,
        declarationRevision: Number(current.declarationRevision) + 1,
        serverWorkspaceId: input.serverWorkspaceId,
        serverIssuer: input.serverIssuer,
        bindingRevision: input.bindingRevision,
      };
      this.#assertExactTriangle(updated);

      this.engine.db
        .prepare(
          `UPDATE cm_live_declarations
           SET declaration_revision = ?, binding_revision = ?, declaration_json = ?, updated_at = ?
           WHERE scope_key = ? AND declaration_id = ? AND clone_id = ? AND worktree_id = ?`,
        )
        .run(
          updated.declarationRevision,
          updated.bindingRevision ?? null,
          JSON.stringify(updated),
          nowIso,
          scopeKey,
          input.declarationId,
          input.cloneId,
          input.worktreeId,
        );

      // Atomically revoke fences issued under older revisions of this exact declaration
      this.#revokeDeclarationFencesInTx(
        scope,
        {
          declarationId: input.declarationId,
          cloneId: input.cloneId,
          worktreeId: input.worktreeId,
        },
        updated.declarationRevision,
      );

      for (const hook of this.rebindHooks) {
        hook(scope, updated, prevBinding);
      }

      return Object.freeze({
        scopeKey,
        declaration: Object.freeze({ ...updated }),
        status: 'declared',
        updatedAt: nowIso,
      });
    });
  }

  find(scope: StorageScope, triangle: DeclarationIdentityDto): RegisteredLiveDeclaration | null {
    this.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const row = this.engine.db
      .prepare(
        `SELECT status, declaration_json AS declarationJson, updated_at AS updatedAt
         FROM cm_live_declarations
         WHERE scope_key = ? AND declaration_id = ? AND clone_id = ? AND worktree_id = ?`,
      )
      .get(scopeKey, triangle.declarationId, triangle.cloneId, triangle.worktreeId) as
      | { status: 'declared' | 'withdrawn'; declarationJson: string; updatedAt: string }
      | undefined;
    if (!row) return null;
    return Object.freeze({
      scopeKey,
      declaration: Object.freeze(JSON.parse(row.declarationJson) as WorkspaceDeclarationDto),
      status: row.status,
      updatedAt: row.updatedAt,
    });
  }

  findActiveByClone(scope: StorageScope, cloneId: string, worktreeId?: string): readonly RegisteredLiveDeclaration[] {
    this.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const rows = (
      worktreeId !== undefined
        ? this.engine.db
            .prepare(
              `SELECT status, declaration_json AS declarationJson, updated_at AS updatedAt
               FROM cm_live_declarations
               WHERE scope_key = ? AND clone_id = ? AND worktree_id = ? AND status = 'declared'`,
            )
            .all(scopeKey, cloneId, worktreeId)
        : this.engine.db
            .prepare(
              `SELECT status, declaration_json AS declarationJson, updated_at AS updatedAt
               FROM cm_live_declarations
               WHERE scope_key = ? AND clone_id = ? AND status = 'declared'`,
            )
            .all(scopeKey, cloneId)
    ) as unknown as readonly { status: 'declared'; declarationJson: string; updatedAt: string }[];
    return Object.freeze(
      rows.map((r) =>
        Object.freeze({
          scopeKey,
          declaration: Object.freeze(JSON.parse(r.declarationJson) as WorkspaceDeclarationDto),
          status: r.status,
          updatedAt: r.updatedAt,
        }),
      ),
    );
  }

  list(scope: StorageScope): readonly RegisteredLiveDeclaration[] {
    this.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const rows = this.engine.db
      .prepare(
        `SELECT status, declaration_json AS declarationJson, updated_at AS updatedAt
         FROM cm_live_declarations
         WHERE scope_key = ? AND status = 'declared'`,
      )
      .all(scopeKey) as unknown as readonly { status: 'declared'; declarationJson: string; updatedAt: string }[];
    return Object.freeze(
      rows.map((r) =>
        Object.freeze({
          scopeKey,
          declaration: Object.freeze(JSON.parse(r.declarationJson) as WorkspaceDeclarationDto),
          status: r.status,
          updatedAt: r.updatedAt,
        }),
      ),
    );
  }

  status(scope: StorageScope, triangle: DeclarationIdentityDto): 'declared' | 'withdrawn' | 'unknown' {
    const found = this.find(scope, triangle);
    return found ? found.status : 'unknown';
  }

  enqueueDelayedWork(scope: StorageScope, input: LiveDelayedWorkInput): LiveDelayedWorkRow {
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    return this.#withImmediateTx(() => {
      const decl = this.engine.db
        .prepare(
          `SELECT status FROM cm_live_declarations
           WHERE scope_key = ? AND declaration_id = ? AND clone_id = ? AND worktree_id = ?`,
        )
        .get(scopeKey, input.declarationId, input.cloneId, input.worktreeId) as { status: string } | undefined;
      if (!decl || decl.status !== 'declared') {
        throw new StorageDeniedError('cannot enqueue delayed work for an inactive or unknown declaration');
      }
      this.engine.db
        .prepare(
          `INSERT INTO cm_live_delayed_work(
             scope_key, work_id, declaration_id, clone_id, worktree_id, kind, status, created_at
           ) VALUES(?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .run(scopeKey, input.workId, input.declarationId, input.cloneId, input.worktreeId, input.kind, nowIso);
      return Object.freeze({ ...input, status: 'pending', createdAt: nowIso });
    });
  }

  listPendingDelayedWork(scope: StorageScope, declarationId: string): readonly LiveDelayedWorkRow[] {
    this.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const rows = this.engine.db
      .prepare(
        `SELECT work_id AS workId, declaration_id AS declarationId, clone_id AS cloneId,
                worktree_id AS worktreeId, kind, status, created_at AS createdAt
         FROM cm_live_delayed_work
         WHERE scope_key = ? AND declaration_id = ? AND status = 'pending'
         ORDER BY created_at ASC, work_id ASC`,
      )
      .all(scopeKey, declarationId) as unknown as readonly LiveDelayedWorkRow[];
    return Object.freeze(rows.map((r) => Object.freeze({ ...r })));
  }

  /**
   * Atomic unregister (plan/09 round-2 RED):
   * Withdraws declaration, cancels delayed work, activates private visibility barrier,
   * and records the durable private purge job inside ONE SQLite BEGIN IMMEDIATE transaction.
   */
  unregister(
    scope: StorageScope,
    revocation: DeclarationRevocationDto,
    options?: AtomicUnregisterOptions,
  ): AtomicUnregisterReceipt {
    const checked = validateDeclarationRevocation(revocation);
    if (!checked.ok) {
      throw new StorageInvalidCommandError(`invalid declaration revocation: ${checked.errors.join('; ')}`);
    }
    if (revocation.tenant !== scope.tenantId) {
      throw new StorageDeniedError('revocation tenant does not match storage scope');
    }

    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    const privView = privateViewName(revocation.cloneId, revocation.worktreeId);
    const purgeIntentId = `purge-priv-${randomUUID()}`;

    return this.#withImmediateTx(() => {
      // Step 1: Verify active declaration with exact triangle + revision and mark withdrawn
      const current = this.engine.db
        .prepare(
          `SELECT declaration_revision AS declarationRevision, status
           FROM cm_live_declarations
           WHERE scope_key = ? AND declaration_id = ? AND clone_id = ? AND worktree_id = ?`,
        )
        .get(scopeKey, revocation.declarationId, revocation.cloneId, revocation.worktreeId) as
        | { declarationRevision: number; status: string }
        | undefined;
      if (!current) {
        throw new StorageInvalidCommandError('cannot unregister unknown declaration');
      }
      if (current.status !== 'declared') {
        throw new StorageDeniedError('declaration is already withdrawn');
      }
      if (Number(current.declarationRevision) !== revocation.declarationRevision) {
        throw new StorageCasConflictError(
          `revocation revision ${revocation.declarationRevision} does not match active revision ${current.declarationRevision}`,
        );
      }

      this.engine.db
        .prepare(
          `UPDATE cm_live_declarations
           SET status = 'withdrawn', revocation_json = ?, updated_at = ?
           WHERE scope_key = ? AND declaration_id = ? AND clone_id = ? AND worktree_id = ?`,
        )
        .run(
          JSON.stringify(revocation),
          nowIso,
          scopeKey,
          revocation.declarationId,
          revocation.cloneId,
          revocation.worktreeId,
        );

      if (options?.injectFailureAfterStep === 'withdraw') {
        throw new Error('injected atomic unregister failure after withdraw');
      }

      // Step 2: Cancel all delayed work and revoke all fences issued for this exact declaration
      const cancelled = this.engine.db
        .prepare(
          `UPDATE cm_live_delayed_work
           SET status = 'cancelled'
           WHERE scope_key = ? AND declaration_id = ? AND status = 'pending'`,
        )
        .run(scopeKey, revocation.declarationId) as { changes?: number };

      this.#revokeDeclarationFencesInTx(scope, {
        declarationId: revocation.declarationId,
        cloneId: revocation.cloneId,
        worktreeId: revocation.worktreeId,
      });

      if (options?.injectFailureAfterStep === 'cancel-work') {
        throw new Error('injected atomic unregister failure after cancel-work');
      }

      // Step 3: Activate immediate private visibility barrier in cm_visibility_barriers
      this.engine.db
        .prepare(
          `INSERT INTO cm_visibility_barriers(scope_key, boundary, reason, created_at)
           VALUES(?, ?, ?, ?)
           ON CONFLICT(scope_key, boundary) DO UPDATE SET reason = excluded.reason`,
        )
        .run(scopeKey, privView, `unregister:${revocation.reason}`, nowIso);

      if (options?.injectFailureAfterStep === 'barrier') {
        throw new Error('injected atomic unregister failure after barrier');
      }

      // Step 4: Create durable private purge job in cm_purge_jobs
      this.engine.db
        .prepare(
          `INSERT INTO cm_purge_jobs(
             scope_key, intent_id, target, privacy, state, outcome_id,
             payload_disposition, created_at, completed_at
           ) VALUES(?, ?, ?, 'private', 'pending', NULL, 'pending', ?, NULL)`,
        )
        .run(scopeKey, purgeIntentId, privView, nowIso);

      // Step 5: Notify revocation hooks (e.g. transfer invalidation inside the same SQLite tx!)
      for (const hook of this.revocationHooks) {
        hook(scope, revocation);
      }

      const receipt: AtomicUnregisterReceipt = Object.freeze({
        withdrawn: true,
        declarationId: revocation.declarationId,
        cloneId: revocation.cloneId,
        worktreeId: revocation.worktreeId,
        cancelledDelayedWork: Number(cancelled.changes ?? 0),
        privateBarrierActivated: true,
        privateView: privView,
        purgeIntentId,
      });

      // Step 6: Persist dependent durable state in the SAME commit that withdraws the declaration
      options?.onWithdrawnInTx?.(receipt);

      return receipt;
    });
  }
}
