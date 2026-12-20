// Row 18 (L3a-L1) & Row 21 (L4b-S) — SQLite live storage composition binding
// (SPEC_L3A §§3.2, 4, 12.1–12.2, 13.4, 14.1, 17.3–17.4; SPEC_LIVE §10; plan/09 L3a-L1, L4b-S).

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { StorageScope, WriterFence } from '../storage/contracts.js';
import { StorageDeniedError, StorageInvalidCommandError, StorageUnavailableError } from '../storage/errors.js';
import type { ProfileClaim } from '../storage/profiles.js';
import {
  satisfiesClaimRequirements,
  satisfiesRequirements,
  type GenerationFamilyClaim,
} from '../storage/profiles.js';
import { CanonicalOwnershipError } from '../storage/instance-ownership.js';
import {
  createSqliteKernel,
  type SqliteKernel,
  type SqlitePrivateKeyProvider,
  type SqliteWriterSchedulerOptions,
} from '../storage/sqlite/index.js';
import type { WorkspaceDeclarationDto } from '../live-storage/registration.js';
import {
  LiveStorageAdapter,
  writerFenceFromToken,
  type VerifyLiveFenceExpected,
  type VerifyLiveFenceInTxFn,
} from './adapter.js';
import type { LiveViewKind, ScopeFencingTokenDto } from './codecs.js';
import { LiveDeclarationRegistry, type LiveFenceBindingRow } from './declarations.js';
import {
  committedViewName,
  LIVE_GENERATION_DESCRIPTOR,
  LIVE_GENERATION_DESCRIPTOR_DIGEST,
  LIVE_LOCAL_REQUIRED_CLAIMS,
  LIVE_MODULE_ID,
  privateViewName,
} from './descriptor.js';
import { LivePrivateLifecycle } from './private-lifecycle.js';
import {
  LiveProtectedPayloadStore,
  sanitizeLiveDiagnostic,
  type ContentProtectionKeyPort,
  type LiveStorageDiagnosticEvent,
} from './protected-payload.js';
import { LivePinnedReader } from './readers.js';
import { LiveSqliteSlocStore } from './sloc-sqlite.js';
import { LiveTransferCoordinator } from './transfer.js';

export interface OpenLiveSqliteStoreOptions {
  readonly path: string;
  readonly incarnation?: string;
  readonly cursorSecret?: string;
  readonly now?: () => string;
  readonly scheduler?: SqliteWriterSchedulerOptions;
  /** External L4b-H content protection key port (Row 22 in rhanka/h2a; test provider in cluster-mesh). */
  readonly protectionKeyPort?: ContentProtectionKeyPort;
  /** External L4b-H disposable key provider seam for private generation E2/E3/metadata (never stored in SQLite).
   * Required for private views (directly or via protectionKeyPort); without one, private sealing refuses fail-closed. */
  readonly privateKeyProvider?: SqlitePrivateKeyProvider;
  readonly onDiagnostic?: (event: LiveStorageDiagnosticEvent) => void;
}

export interface IssueLiveFencingTokenInput {
  readonly scope: StorageScope;
  readonly declaration: WorkspaceDeclarationDto;
  readonly view: LiveViewKind;
  readonly ownerId: string;
  readonly ttlMs: number;
  /** Test seam to issue a token without checking active registration (for withdrawn-declaration tests). */
  readonly skipDeclarationCheck?: boolean;
}

export interface LiveFencingTokenRecord {
  readonly token: ScopeFencingTokenDto;
  readonly writerFence: WriterFence;
}

export interface LiveSqliteBackupReceipt {
  readonly backupPath: string;
  readonly createdAt: string;
  readonly keysIncluded: false;
}

export interface LiveSqliteStore {
  readonly kernel: SqliteKernel;
  readonly incarnation: string;
  readonly descriptorDigest: string;
  readonly declarations: LiveDeclarationRegistry;
  readonly adapter: LiveStorageAdapter;
  readonly readers: LivePinnedReader;
  readonly protectedPayloads: LiveProtectedPayloadStore;
  readonly privateLifecycle: LivePrivateLifecycle;
  readonly transfer: LiveTransferCoordinator;
  readonly sloc: LiveSqliteSlocStore;
  issueFencingToken(input: IssueLiveFencingTokenInput): Promise<LiveFencingTokenRecord>;
  revokeFencingToken(scope: StorageScope, token: ScopeFencingTokenDto): void;
  createBackup(backupPath: string): LiveSqliteBackupReceipt;
  profiles(): readonly ProfileClaim[];
  close(): void;
}

const MAINTENANCE_FENCE_ID = 'live-maintenance-lane';
const MAINTENANCE_OWNER_ID = 'live-maintenance-root';

const isBusyError = (error: unknown): boolean => /busy|locked/i.test((error as Error)?.message ?? '');

export const openLiveSqliteStore = (options: OpenLiveSqliteStoreOptions): LiveSqliteStore => {
  const clock = options.now ?? (() => new Date().toISOString());
  const maintenanceEpochs = new Map<string, number>();
  const emitDiagnostic = options.onDiagnostic
    ? (event: LiveStorageDiagnosticEvent) => options.onDiagnostic!(sanitizeLiveDiagnostic(event))
    : undefined;

  const ensureMaintenanceFence = (scope: StorageScope): WriterFence => {
    const key = `${scope.tenantId}\0${scope.workspaceId}`;
    const existing = kernel.fences!.inspectFence(scope, MAINTENANCE_FENCE_ID);
    if (existing) {
      return Object.freeze({ fenceId: existing.fenceId, epoch: existing.epoch });
    }
    const nextEpoch = (maintenanceEpochs.get(key) ?? 0) + 1;
    maintenanceEpochs.set(key, nextEpoch);
    const fence: WriterFence = Object.freeze({ fenceId: MAINTENANCE_FENCE_ID, epoch: String(nextEpoch) });
    kernel.fences!.provisionFence(scope, MAINTENANCE_OWNER_ID, fence, kernel.incarnation, null);
    return fence;
  };

  const kernel = createSqliteKernel({
    path: options.path,
    moduleId: LIVE_MODULE_ID,
    incarnation: options.incarnation,
    cursorSecret: options.cursorSecret,
    now: clock,
    durable: {
      journal: true,
      fences: true,
      generations: true,
      lifecycle: true,
      ...(options.scheduler ? { scheduler: options.scheduler } : {}),
      ...((options.privateKeyProvider ?? options.protectionKeyPort?.privateKeyProvider)
        ? { privateKeyProvider: options.privateKeyProvider ?? options.protectionKeyPort?.privateKeyProvider }
        : {}),
    },
    generation: {
      descriptor: LIVE_GENERATION_DESCRIPTOR,
      requiredClaims: LIVE_LOCAL_REQUIRED_CLAIMS,
      fencing: 'required',
      maintenance: {
        maintenanceFence: (scope) => ensureMaintenanceFence(scope),
      },
    },
  });

  // GL4-FIX1 F9: temp_store=MEMORY and secure_delete=ON are applied and verified
  // by openSqliteEngine before bootstrap/migrations; nothing to re-apply here.

  // Verify local-live profile & exact ratified claim qualification at composition
  const advertised = kernel.profiles(true);
  if (!satisfiesRequirements(advertised.map((c) => c.profile), 'local-live')) {
    kernel.close();
    throw new StorageInvalidCommandError('SQLite backend does not advertise all local-live profiles');
  }
  const genClaims = advertised.filter(
    (c): c is GenerationFamilyClaim =>
      c.profile === 'generations-v1' ||
      c.profile === 'leased-snapshots-v1' ||
      c.profile === 'leased-snapshots-v2',
  );
  if (!satisfiesClaimRequirements(genClaims, 'local-live')) {
    kernel.close();
    throw new StorageInvalidCommandError('SQLite backend does not satisfy exact local-live generation claims');
  }

  const withImmediateTx = <T>(operation: () => T): T => {
    const db = kernel.engine.db;
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (!isBusyError(error)) throw error;
      throw new CanonicalOwnershipError('instance-busy', `SQLite live fence tx could not start: ${(error as Error).message}`);
    }
    try {
      kernel.engine.assertOwnership();
      const result = operation();
      kernel.engine.assertOwnership();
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
  };

  const declarations = new LiveDeclarationRegistry(kernel.engine, clock, kernel.fences);
  const sloc = new LiveSqliteSlocStore(kernel.engine, clock);

  const verifyLiveFenceInTx: VerifyLiveFenceInTxFn = (
    scope: StorageScope,
    fence: WriterFence | null | undefined,
    op: 'write' | 'publish' | 'maintain',
    expected?: VerifyLiveFenceExpected,
  ): LiveFenceBindingRow | null => {
    if (!fence) {
      throw new StorageDeniedError('generation operation requires a valid writer fence');
    }
    const row = kernel.fences!.inspectFence(scope, fence.fenceId);
    if (!row) {
      throw new StorageDeniedError('unknown writer fence lane');
    }
    if (op === 'maintain') {
      if (row.ownerId !== MAINTENANCE_OWNER_ID) {
        throw new StorageDeniedError('maintenance operation requires composition maintenance fence');
      }
      kernel.fences!.verifyFence(scope, row.ownerId, fence, kernel.incarnation);
      return null;
    }
    if (row.ownerId === MAINTENANCE_OWNER_ID) {
      throw new StorageDeniedError('maintenance fence cannot authorize writer or publish operations');
    }

    const binding = declarations.findFenceBinding(scope, fence.fenceId);
    if (!binding) {
      throw new StorageDeniedError('writer fence lacks durable declaration binding');
    }
    if (binding.revoked) {
      throw new StorageDeniedError('writer fence binding has been revoked');
    }
    if (binding.epoch !== fence.epoch) {
      throw new StorageDeniedError('writer fence epoch does not match bound epoch');
    }
    if (binding.expiresAtMs <= Date.parse(clock())) {
      throw new StorageDeniedError('writer fence binding has expired');
    }
    if (expected?.principalId !== undefined && binding.principalId !== expected.principalId) {
      throw new StorageDeniedError('writer fence principal does not match caller grant');
    }
    if (expected?.view !== undefined && binding.viewKind !== expected.view) {
      throw new StorageDeniedError('writer fence view kind does not match requested view');
    }
    if (expected?.viewName !== undefined && binding.viewName !== expected.viewName) {
      throw new StorageDeniedError('writer fence view name does not match requested view');
    }
    if (expected?.cloneId !== undefined && binding.cloneId !== expected.cloneId) {
      throw new StorageDeniedError('writer fence clone does not match requested scope');
    }
    if (
      expected?.worktreeId !== undefined &&
      binding.viewKind === 'private' &&
      binding.worktreeId !== expected.worktreeId
    ) {
      throw new StorageDeniedError('writer fence worktree does not match requested private scope');
    }
    if (expected?.declarationId !== undefined && binding.declarationId !== expected.declarationId) {
      throw new StorageDeniedError('writer fence declaration does not match authorizing declaration');
    }
    if (
      expected?.declarationRevision !== undefined &&
      binding.declarationRevision !== expected.declarationRevision
    ) {
      throw new StorageDeniedError('writer fence declaration revision does not match authorizing declaration');
    }

    kernel.fences!.verifyFence(scope, binding.principalId, fence, kernel.incarnation);

    // Confirm the exact authorizing declaration (no sibling substitution) remains active at this exact revision
    const activeDecl = declarations.find(scope, {
      declarationId: binding.declarationId,
      cloneId: binding.cloneId,
      worktreeId: binding.worktreeId,
    });
    if (!activeDecl || activeDecl.status !== 'declared') {
      throw new StorageDeniedError('authorizing live declaration is unknown or withdrawn');
    }
    if (activeDecl.declaration.declarationRevision !== binding.declarationRevision) {
      throw new StorageDeniedError(
        `writer fence bound to stale declaration revision ${binding.declarationRevision} (current is ${activeDecl.declaration.declarationRevision})`,
      );
    }
    return binding;
  };

  // Wire durable bound-fence + active-declaration checking INSIDE SqliteGenerationBackend's linearizing BEGIN IMMEDIATE tx (m8)
  kernel.generations!.setFenceChecker((scope, fence, op) => {
    verifyLiveFenceInTx(scope, fence, op);
  });

  const adapter = new LiveStorageAdapter(kernel, declarations, clock, verifyLiveFenceInTx);
  const readers = new LivePinnedReader(kernel);
  const protectedPayloads = new LiveProtectedPayloadStore(options.protectionKeyPort);
  const privateLifecycle = new LivePrivateLifecycle(
    kernel,
    declarations,
    adapter,
    protectedPayloads,
    ensureMaintenanceFence,
    clock,
    emitDiagnostic,
  );
  const transfer = new LiveTransferCoordinator(kernel, declarations, readers, clock);

  const issueFencingToken = async (input: IssueLiveFencingTokenInput): Promise<LiveFencingTokenRecord> => {
    if (!Number.isSafeInteger(input.ttlMs) || input.ttlMs <= 0) {
      throw new StorageInvalidCommandError('fencing token ttlMs must be a positive safe integer');
    }
    const viewName =
      input.view === 'private'
        ? privateViewName(input.declaration.cloneId, input.declaration.worktreeId)
        : committedViewName(input.declaration.cloneId);

    const issuedAt = Date.parse(clock());
    const expiresAt = issuedAt + input.ttlMs;
    const tokenId = `fence-${randomUUID()}`;
    const epoch = 1;
    const token: ScopeFencingTokenDto = Object.freeze({
      tokenId,
      scope: Object.freeze({
        tenant: input.scope.tenantId,
        clone: input.declaration.cloneId,
        ...(input.view === 'private' ? { worktree: input.declaration.worktreeId } : {}),
      }),
      epoch,
      epochId: `epoch-${randomUUID()}`,
      declarationRevision: input.declaration.declarationRevision,
      projectionIncarnation: kernel.incarnation,
      issuedAt,
      expiresAt,
    });
    const writerFence = writerFenceFromToken(token);

    withImmediateTx(() => {
      if (!input.skipDeclarationCheck) {
        const reg = declarations.find(input.scope, {
          declarationId: input.declaration.declarationId,
          cloneId: input.declaration.cloneId,
          worktreeId: input.declaration.worktreeId,
        });
        if (!reg || reg.status !== 'declared') {
          throw new StorageDeniedError('cannot issue fencing token for an unregistered or withdrawn declaration');
        }
        if (reg.declaration.declarationRevision !== input.declaration.declarationRevision) {
          throw new StorageDeniedError('cannot issue fencing token for a stale declaration revision');
        }
      }

      kernel.fences!.provisionFence(
        input.scope,
        input.ownerId,
        writerFence,
        kernel.incarnation,
        new Date(expiresAt).toISOString(),
        true,
      );
      declarations.recordFenceBindingInTx(input.scope, {
        fenceId: tokenId,
        epoch: writerFence.epoch,
        principalId: input.ownerId,
        declarationId: input.declaration.declarationId,
        cloneId: input.declaration.cloneId,
        worktreeId: input.declaration.worktreeId,
        declarationRevision: input.declaration.declarationRevision,
        viewKind: input.view,
        viewName,
        expiresAtMs: expiresAt,
      });
    });

    return Object.freeze({ token, writerFence });
  };

  const revokeFencingToken = (scope: StorageScope, token: ScopeFencingTokenDto): void => {
    withImmediateTx(() => {
      const existing = kernel.fences!.inspectFence(scope, token.tokenId);
      const nextEpoch = existing ? String(BigInt(existing.epoch) + 1n) : String(token.epoch + 1);
      const revokedFence: WriterFence = Object.freeze({
        fenceId: token.tokenId,
        epoch: nextEpoch,
      });
      kernel.fences!.rotateFence(scope, revokedFence, kernel.incarnation, 'revoked-fence', null, true);
      declarations.markFenceBindingRevokedInTx(scope, token.tokenId);
    });
  };

  /** Creates a consistent SQLite backup via VACUUM INTO while keeping protection keys
   * strictly outside the database and backup file (L4b-S; SPEC_LIVE §10). */
  const createBackup = (backupPath: string): LiveSqliteBackupReceipt => {
    kernel.engine.assertOwnership();
    if (typeof backupPath !== 'string' || backupPath.length === 0 || backupPath === ':memory:') {
      throw new StorageInvalidCommandError('backupPath must be a non-empty filesystem path');
    }
    const resolvedTarget = resolve(backupPath);
    if (resolvedTarget === kernel.engine.receipt.realPath) {
      throw new StorageInvalidCommandError('backupPath must not overwrite the live SQLite database');
    }
    if (existsSync(resolvedTarget)) {
      throw new StorageInvalidCommandError('backupPath already exists; refusing to overwrite');
    }
    // GL4-FIX1 F2: keysIncluded:false is asserted from inspection, never assumed.
    const legacyKeyTable = kernel.engine.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cm_gen_private_keys'")
      .get() as { name: string } | undefined;
    if (legacyKeyTable) {
      throw new StorageUnavailableError('refusing backup: legacy cm_gen_private_keys table present (run the 003 migration first)');
    }
    kernel.engine.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    kernel.engine.db.prepare('VACUUM INTO ?').run(resolvedTarget);
    const createdAt = clock();
    emitDiagnostic?.({
      event: 'sqlite-backup-created',
      timestamp: createdAt,
      scopeKey: 'store',
      state: 'complete',
    });
    return Object.freeze({
      backupPath: resolvedTarget,
      createdAt,
      keysIncluded: false,
    });
  };

  return Object.freeze({
    kernel,
    incarnation: kernel.incarnation,
    descriptorDigest: LIVE_GENERATION_DESCRIPTOR_DIGEST,
    declarations,
    adapter,
    readers,
    protectedPayloads,
    privateLifecycle,
    transfer,
    sloc,
    issueFencingToken,
    revokeFencingToken,
    createBackup,
    profiles: () => kernel.profiles(true),
    close: () => kernel.close(),
  });
};
