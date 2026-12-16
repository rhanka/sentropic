// Row 18 (L3a-L1) & Row 21 (L4b-S) — SQLite live storage composition binding
// (SPEC_L3A §§3.2, 4, 12.1–12.2, 13.4, 14.1, 17.3–17.4; SPEC_LIVE §10; plan/09 L3a-L1, L4b-S).

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { StorageScope, WriterFence } from '../storage/contracts.js';
import { StorageDeniedError, StorageInvalidCommandError } from '../storage/errors.js';
import type { ProfileClaim } from '../storage/profiles.js';
import {
  satisfiesClaimRequirements,
  satisfiesRequirements,
  type GenerationFamilyClaim,
} from '../storage/profiles.js';
import {
  createSqliteKernel,
  type SqliteKernel,
  type SqliteWriterSchedulerOptions,
} from '../storage/sqlite/index.js';
import type { WorkspaceDeclarationDto } from '../live-storage/registration.js';
import { LiveStorageAdapter, writerFenceFromToken } from './adapter.js';
import type { LiveViewKind, ScopeFencingTokenDto } from './codecs.js';
import { LiveDeclarationRegistry } from './declarations.js';
import {
  LIVE_GENERATION_DESCRIPTOR,
  LIVE_GENERATION_DESCRIPTOR_DIGEST,
  LIVE_LOCAL_REQUIRED_CLAIMS,
  LIVE_MODULE_ID,
} from './descriptor.js';
import { LivePrivateLifecycle } from './private-lifecycle.js';
import {
  LiveProtectedPayloadStore,
  sanitizeLiveDiagnostic,
  type ContentProtectionKeyPort,
  type LiveStorageDiagnosticEvent,
} from './protected-payload.js';
import { LivePinnedReader } from './readers.js';
import { LiveTransferCoordinator } from './transfer.js';

export interface OpenLiveSqliteStoreOptions {
  readonly path: string;
  readonly incarnation?: string;
  readonly cursorSecret?: string;
  readonly now?: () => string;
  readonly scheduler?: SqliteWriterSchedulerOptions;
  readonly protectionKeyPort?: ContentProtectionKeyPort;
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
  issueFencingToken(input: IssueLiveFencingTokenInput): Promise<LiveFencingTokenRecord>;
  revokeFencingToken(scope: StorageScope, token: ScopeFencingTokenDto): void;
  createBackup(backupPath: string): LiveSqliteBackupReceipt;
  profiles(): readonly ProfileClaim[];
  close(): void;
}

const MAINTENANCE_FENCE_ID = 'live-maintenance-lane';
const MAINTENANCE_OWNER_ID = 'live-maintenance-root';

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

  // L4b-S hardening: keep SQLite temporary B-trees/sorts strictly in memory and zero freed pages immediately
  kernel.engine.db.exec('PRAGMA temp_store = MEMORY');
  kernel.engine.db.exec('PRAGMA secure_delete = ON');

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

  // Wire durable fence checking INSIDE SqliteGenerationBackend's linearizing BEGIN IMMEDIATE tx (m8)
  kernel.generations!.setFenceChecker((scope, fence, op) => {
    if (!fence) {
      throw new StorageDeniedError('generation operation requires a valid writer fence');
    }
    const row = kernel.fences!.inspectFence(scope, fence.fenceId);
    if (!row) {
      throw new StorageDeniedError('unknown writer fence lane');
    }
    if (op === 'maintain' && row.ownerId !== MAINTENANCE_OWNER_ID) {
      throw new StorageDeniedError('maintenance operation requires composition maintenance fence');
    }
    kernel.fences!.verifyFence(scope, row.ownerId, fence, kernel.incarnation);
  });

  const declarations = new LiveDeclarationRegistry(kernel.engine, clock);
  const adapter = new LiveStorageAdapter(kernel, declarations, clock);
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
    kernel.fences!.provisionFence(
      input.scope,
      input.ownerId,
      writerFence,
      kernel.incarnation,
      new Date(expiresAt).toISOString(),
    );
    return Object.freeze({ token, writerFence });
  };

  const revokeFencingToken = (scope: StorageScope, token: ScopeFencingTokenDto): void => {
    const revokedFence: WriterFence = Object.freeze({
      fenceId: token.tokenId,
      epoch: String(token.epoch + 1),
    });
    kernel.fences!.rotateFence(scope, revokedFence, kernel.incarnation, 'revoked-fence', null);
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
    issueFencingToken,
    revokeFencingToken,
    createBackup,
    profiles: () => kernel.profiles(true),
    close: () => kernel.close(),
  });
};
