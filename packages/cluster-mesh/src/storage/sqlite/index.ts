// @sentropic/cluster-mesh/storage/sqlite — durable node:sqlite backend.
// Lot 1 boundary: committed ordinary state persists per mutation in one
// SQLite transaction that re-verifies ownership before COMMIT. Durable
// journal lanes and writer fences (S1b) persist in SQLite when enabled;
// generations and leased pins (S2g) and barriers, disposal and migrations (S3)
// extend the same coordinated writer. No Python, no addon, no helper binary.

import { createHash } from 'node:crypto';
import type { ScopeGrant } from '../authority.js';
import type { StorageScope, WriterFence } from '../contracts.js';
import { StorageInvalidCommandError, UnsupportedProfileError } from '../errors.js';
import {
  CANONICAL_INSTANCE_OWNERSHIP_CONTRACT,
  CanonicalInstanceRegistry,
  CanonicalOwnershipError,
} from '../instance-ownership.js';
import { createKernel, type KernelRoot } from '../kernel.js';
import { RootMutationCoordinator } from '../mutation-coordinator.js';
import type { ProfileClaim, ProfileId } from '../profiles.js';
import { RootScopedRuntime } from '../root-facade.js';
import { rootCapability } from '../root-profiles.js';
import { StagedCore } from '../staged-core.js';
import { prepareStagedRootNotice } from '../staged-effects.js';
import {
  createRootStagedKernel,
  type StagedKernelOptions,
  type StagedKernelRoot,
} from '../staged-factory.js';
import {
  recoverStagedOperation,
  readRecoveryEvidence,
  type OperationRecovery,
  type RecoveryEvidence,
} from '../staged-recovery.js';
import { indexedGenerationClaims } from '../generations-indexed.js';
import type { KernelTransaction, ScopedRuntime } from '../scope-runtime.js';
import { SqliteStateBackend } from './backend.js';
import { SqliteBarrierStore } from './barriers.js';
import {
  ADVERTISED_SQLITE_NODE_LINES,
  evaluateSqliteEnginePredicate,
  inspectSqliteWriterExclusivity,
  openSqliteEngine,
  probeCurrentNodeSqliteLine,
  SQLITE_MIN_ENGINE,
  SQLITE_QUALIFIED_BACKPORT_VERSIONS,
  type SqliteEngine,
  type SqliteEnginePredicateResult,
  type SqliteNodeLineAdvertisement,
  type SqliteNodeLineProbe,
  type SqliteOpenOptions,
  type SqliteQualifiedBackportVersion,
  type SqliteWriterExclusivityProbe,
} from './engine.js';
import {
  SqliteFenceStore,
  type DurableJournalFence,
  type DurableWriterFenceRow,
} from './fences.js';
import {
  SqliteGenerationBackend,
  type SqliteGenerationBackendOptions,
} from './generations.js';
import {
  SqliteJournalStore,
  type DurableJournalConsumerState,
  type DurableJournalEvent,
  type DurableSnapshotPage,
} from './journal.js';
import {
  applySqliteMigrations,
  computeSqliteSchemaFingerprint,
  loadSqliteAssets,
  SqliteSchemaDriftError,
  verifySqliteInstallation,
  type SqliteAsset,
  type SqliteMigrationReceipt,
} from './migrations.js';
import { DEFAULT_SQLITE_LEASE_POLICY_V2, SqlitePinStore } from './pins.js';
import {
  SqlitePurgeStore,
  type CompactionResult,
  type DurableIdempotenceReceipt,
  type DurableProgressEntry,
  type ExecutePhysicalDisposalInput,
  type RecordProgressInput,
  type SqlitePayloadDisposition,
  type SqlitePurgeJobRow,
  type SqlitePurgeJobState,
} from './purge.js';
import {
  SqliteWriterScheduler,
  type SqliteSchedulerMetrics,
  type SqliteWriterLane,
  type SqliteWriterSchedulerOptions,
} from './scheduler.js';
import { withSqliteTransaction } from './transaction-port.js';

const SQLITE_MEANINGS = {
  'atomic-units-v1':
    'owned bounded plans;single-writer sequential transactions;one root CAS;durable complete receipts;immutable flush retries only',
  'immutable-chains-v1': 'canonical byte payloads;per-chain allocation;ordered head CAS;retained identities',
  'immutable-boundaries-v1':
    'exact head sequence allocation HMAC;owner scope incarnation root manifests;current coverage;no TTL;full page envelopes;owner-session manifests',
  'scope-outbox-v1':
    'one committed segment in selected log;same-session append replay;contiguous fenced checkpoints;registered snapshot resync;poison retained;owner-session journal segments',
  'visibility-barriers-v1':
    'persistent ancestry;atomic barrier and content publication;current getter/page denial;covered reparenting refused',
  'staged-units-v1':
    'comments framed SHA256 v1;owned ordinals and authenticated owner capabilities;portable bounded preparation;frozen root CAS;terminal recovery',
  'fenced-writers-v1':
    'durable owner epoch incarnation lanes;host-clock leases;post-wait gate checks;explicit recovery and rotation;owner-session fence lanes',
  'purge-jobs-v1':
    'durable bounded jobs;holds and shared references;canonical bytes and staged-item erasure;one verified outcome and notification;no archive restore claim',
} as const;

const SQLITE_DURABLE_MEANINGS = {
  'scope-outbox-v1':
    'sqlite-durable-s1b;one committed segment in sqlite log;restart-durable watermark and contiguous replay;fenced checkpoints;durable snapshot resync;poison retained',
  'fenced-writers-v1':
    'sqlite-durable-s1b;restart-durable owner epoch incarnation lanes;host-clock leases;post-lock-wait and commit-time verification;explicit rotation',
  'visibility-barriers-v1':
    'sqlite-durable-s3;persistent coverage hierarchy;immediate getter page and generation denial;covered reparenting refused',
  'purge-jobs-v1':
    'sqlite-durable-s3;durable purge jobs and holds;secure_delete WAL truncate VACUUM physical erasure;temp file scrubbing;m12 terminal progress compaction with retained idempotence receipts',
} as const;

type TransactionalProfile = keyof typeof SQLITE_MEANINGS;

// Lot 1 restart-durable subset: only state inside the persisted scope
// snapshot (records, chains/heads, index, aggregates, idempotency commits)
// survives close/reopen. Staged attachment, journal lanes, consumers,
// barriers, fences, purge jobs and boundary manifests stay session-local
// unless their durable SQLite lots (S1b, S2g, S3) are enabled and qualified.
// immutable-boundaries-v1 is withheld in particular: its manifest registry
// and staged attachment are not persisted, so advertised manifests would
// disappear on reopen.
const LOT1_DURABLE_PROFILES: ReadonlySet<TransactionalProfile> = new Set([
  'atomic-units-v1',
  'immutable-chains-v1',
]);

// Row 18 (6A-S0b) extension: session-db and engram-memory additionally
// provide the fenced-writer, boundary-manifest and scope-outbox profiles.
// Fences, manifests and journal segments stay owner-session-local (no
// sidecar table is added); only committed ordinary state, the owner epoch
// lane and the module identity survive close/reopen. The trio is therefore
// session-scoped: its meanings qualify the owner-session surfaces so the
// claim digests never read as the durable postgres promises.
const EXTENDED_SESSION_PROFILES: ReadonlySet<TransactionalProfile> = new Set([
  'atomic-units-v1',
  'immutable-chains-v1',
  'fenced-writers-v1',
  'immutable-boundaries-v1',
  'scope-outbox-v1',
]);

const EXTENDED_PROFILE_MODULES: ReadonlySet<string> = new Set(['session-db', 'engram-memory']);

// The extended modules advertise only the durable base plus the row-18 trio;
// their staged, barrier and purge facade methods stay refused so the withheld
// claims are not callable through the advertised ports or directly. Comments
// keeps its qualified staged codec through createRootStagedKernel.
const EXTENDED_WITHHELD_METHODS: ReadonlyMap<string, ProfileId> = new Map([
  ['beginStaged', 'staged-units-v1'], ['stageFragment', 'staged-units-v1'], ['sealStep', 'staged-units-v1'],
  ['commitStaged', 'staged-units-v1'], ['abortStaged', 'staged-units-v1'], ['inspectStaged', 'staged-units-v1'],
  ['declareCoverage', 'visibility-barriers-v1'],
  ['configureLifecycle', 'purge-jobs-v1'], ['completePurge', 'purge-jobs-v1'], ['holdTarget', 'purge-jobs-v1'],
  ['releaseHold', 'purge-jobs-v1'], ['shareBlob', 'purge-jobs-v1'], ['releaseBlob', 'purge-jobs-v1'],
  ['purgeProgress', 'purge-jobs-v1'], ['purgeJobIds', 'purge-jobs-v1'], ['purgeEvidence', 'purge-jobs-v1'],
]);

const makeProfileClaim = (profile: ProfileId, meaning: string): ProfileClaim =>
  Object.freeze({
    profile,
    version: '1',
    digest: createHash('sha256').update(JSON.stringify(['storage-profile', 'v1', profile, meaning])).digest('hex'),
  });

const SQLITE_CLAIMS: readonly ProfileClaim[] = Object.freeze(
  Object.entries(SQLITE_MEANINGS).map(([profile, meaning]) => makeProfileClaim(profile as ProfileId, meaning)),
);

const SQLITE_DURABLE_CLAIMS: Readonly<
  Record<'scope-outbox-v1' | 'fenced-writers-v1' | 'visibility-barriers-v1' | 'purge-jobs-v1', ProfileClaim>
> = Object.freeze({
  'scope-outbox-v1': makeProfileClaim('scope-outbox-v1', SQLITE_DURABLE_MEANINGS['scope-outbox-v1']),
  'fenced-writers-v1': makeProfileClaim('fenced-writers-v1', SQLITE_DURABLE_MEANINGS['fenced-writers-v1']),
  'visibility-barriers-v1': makeProfileClaim('visibility-barriers-v1', SQLITE_DURABLE_MEANINGS['visibility-barriers-v1']),
  'purge-jobs-v1': makeProfileClaim('purge-jobs-v1', SQLITE_DURABLE_MEANINGS['purge-jobs-v1']),
});

export interface SqliteDurableOptions {
  readonly journal?: boolean;
  readonly fences?: boolean;
  readonly generations?: boolean | SqliteGenerationBackendOptions;
  readonly lifecycle?: boolean;
  readonly scheduler?: SqliteWriterSchedulerOptions;
}

interface ResolvedDurableOptions {
  readonly journal: boolean;
  readonly fences: boolean;
  readonly generations: boolean;
  readonly lifecycle: boolean;
  readonly generationOptions?: SqliteGenerationBackendOptions;
  readonly schedulerOptions?: SqliteWriterSchedulerOptions;
}

const resolveDurableOptions = (
  durable: boolean | SqliteDurableOptions | undefined,
  hasGenerationComposition: boolean,
): ResolvedDurableOptions => {
  if (durable === true) {
    return { journal: true, fences: true, generations: true, lifecycle: true };
  }
  if (!durable) {
    return { journal: false, fences: false, generations: hasGenerationComposition, lifecycle: false };
  }
  const genOpt = typeof durable.generations === 'object' ? durable.generations : undefined;
  return {
    journal: durable.journal === true,
    fences: durable.fences === true,
    generations: durable.generations === true || genOpt !== undefined || hasGenerationComposition,
    lifecycle: durable.lifecycle === true,
    generationOptions: genOpt,
    schedulerOptions: durable.scheduler,
  };
};

export const sqliteProfileClaims = (
  module: string,
  resync: boolean,
  durable?: boolean | SqliteDurableOptions,
  generationBackend?: SqliteGenerationBackend,
): readonly ProfileClaim[] => {
  const opts = resolveDurableOptions(durable, generationBackend !== undefined);
  const base = SQLITE_CLAIMS.filter(
    (claim) =>
      (EXTENDED_PROFILE_MODULES.has(module) ? EXTENDED_SESSION_PROFILES : LOT1_DURABLE_PROFILES).has(
        claim.profile as TransactionalProfile,
      ) &&
      (module === 'comments' || claim.profile !== 'staged-units-v1') &&
      (resync || claim.profile !== 'scope-outbox-v1'),
  );
  if (!opts.journal && !opts.fences && !opts.lifecycle && !generationBackend) {
    return Object.freeze(base);
  }
  const byProfile = new Map<ProfileId, ProfileClaim>(base.map((claim) => [claim.profile, claim]));
  if (opts.fences) {
    byProfile.set('fenced-writers-v1', SQLITE_DURABLE_CLAIMS['fenced-writers-v1']);
  }
  if (opts.journal && resync) {
    byProfile.set('scope-outbox-v1', SQLITE_DURABLE_CLAIMS['scope-outbox-v1']);
  }
  if (opts.lifecycle) {
    byProfile.set('visibility-barriers-v1', SQLITE_DURABLE_CLAIMS['visibility-barriers-v1']);
    byProfile.set('purge-jobs-v1', SQLITE_DURABLE_CLAIMS['purge-jobs-v1']);
  }
  if (generationBackend) {
    for (const claim of indexedGenerationClaims(generationBackend)) {
      byProfile.set(claim.profile, claim);
    }
  }
  return Object.freeze([...byProfile.values()]);
};

const READONLY_METHODS = new Set([
  'capability', 'requireOperation', 'readHead', 'readChain', 'readRecord', 'readAggregate', 'readPage',
  'indexGet', 'inspectStaged', 'journalFence', 'journalRead', 'journalInspect', 'externalRead', 'snapshotRead',
  'auditRead', 'purgeProgress', 'purgeJobIds', 'purgeEvidence', 'recoveryEvidence', 'verifyManifest',
  'manifestReadPage', 'readBlob', 'query',
]);

const SYNC_METHODS = new Set([
  'requireOperation', 'capability', 'generations', 'generationsExact', 'leasedSnapshotsV1', 'leasedSnapshotsV2',
]);

interface DurableAuxServices {
  readonly durable: ResolvedDurableOptions;
  readonly incarnation: string;
  readonly fences?: SqliteFenceStore;
  readonly journal?: SqliteJournalStore;
  readonly generations?: SqliteGenerationBackend;
}

export interface SqliteDurableBoundRuntime extends ScopedRuntime {
  journalFence(): Promise<DurableJournalFence>;
  journalRead(consumer: string, after: number, limit: number): Promise<{ readonly events: readonly DurableJournalEvent[]; readonly watermark: number }>;
  externalRead(after: number, limit: number): Promise<{ readonly events: readonly DurableJournalEvent[]; readonly watermark: number }>;
  journalCheckpoint(consumer: string, expected: number, next: number, fence: DurableJournalFence): Promise<void>;
  journalInspect(consumer: string): Promise<DurableJournalConsumerState>;
  journalMarkPoison(consumer: string, eventId: string, reason: string): Promise<void>;
  journalPause(consumer: string, fence: DurableJournalFence): Promise<void>;
  journalRetry(consumer: string, expectedFailure: string | null, fence: DurableJournalFence): Promise<void>;
  journalResync(consumer: string, fence: DurableJournalFence): Promise<{ readonly snapshotRoot: string; readonly journalSeq: number }>;
  snapshotRead(snapshotRoot: string, after: number, limit: number): Promise<DurableSnapshotPage>;
}

const buildDurableExtras = (
  target: ScopedRuntime,
  backend: SqliteStateBackend,
  engine: SqliteEngine,
  aux: DurableAuxServices,
): Record<string, (...args: never[]) => unknown> => {
  const scope = target.scope;
  const ownerId = target.grant.principalId;
  const leaseExpiresAt = target.grant.lifetime.kind === 'lease' ? target.grant.lifetime.expiresAt : null;
  const extras: Record<string, (...args: never[]) => unknown> = {};

  if (aux.fences) {
    const fences = aux.fences;
    extras['journalFence'] = async (): Promise<DurableJournalFence> => {
      engine.assertOwnership();
      target.requireOperation('maintain');
      return fences.acquireJournalFence(scope, ownerId, aux.incarnation, leaseExpiresAt);
    };
  }

  if (aux.journal) {
    const journal = aux.journal;
    extras['journalRead'] = async (consumer: string, after: number, limit: number) => {
      engine.assertOwnership();
      target.requireOperation('read');
      return journal.read(scope, after, limit, consumer);
    };
    extras['externalRead'] = async (after: number, limit: number) => {
      engine.assertOwnership();
      target.requireOperation('read');
      return journal.read(scope, after, limit);
    };
    extras['journalCheckpoint'] = async (consumer: string, expected: number, next: number, fence: DurableJournalFence) => {
      engine.assertOwnership();
      target.requireOperation('maintain');
      journal.checkpoint(scope, ownerId, consumer, expected, next, fence, aux.incarnation);
    };
    extras['journalInspect'] = async (consumer: string) => {
      engine.assertOwnership();
      target.requireOperation('read');
      return journal.inspect(scope, consumer);
    };
    extras['journalMarkPoison'] = async (consumer: string, eventId: string, reason: string) => {
      engine.assertOwnership();
      target.requireOperation('maintain');
      journal.markPoison(scope, consumer, eventId, reason);
    };
    extras['journalPause'] = async (consumer: string, fence: DurableJournalFence) => {
      engine.assertOwnership();
      target.requireOperation('maintain');
      journal.pause(scope, ownerId, consumer, fence, aux.incarnation);
    };
    extras['journalRetry'] = async (consumer: string, expectedFailure: string | null, fence: DurableJournalFence) => {
      engine.assertOwnership();
      target.requireOperation('maintain');
      journal.retry(scope, ownerId, consumer, expectedFailure, fence, aux.incarnation);
    };
    extras['journalResync'] = async (consumer: string, fence: DurableJournalFence) => {
      engine.assertOwnership();
      target.requireOperation('maintain');
      const rows = backend.snapshotRows(scope);
      return journal.resync(scope, ownerId, consumer, fence, aux.incarnation, rows);
    };
    extras['snapshotRead'] = async (snapshotRoot: string, after: number, limit: number) => {
      engine.assertOwnership();
      target.requireOperation('read');
      return journal.snapshotRead(scope, snapshotRoot, after, limit);
    };
  }

  return extras;
};

const durableCapabilityPort = (receiver: Record<string, unknown>, profile: ProfileId): Record<string, unknown> | undefined => {
  if (profile === 'scope-outbox-v1') {
    return Object.freeze({
      read: (receiver['journalRead'] as (...args: unknown[]) => unknown).bind(receiver),
      checkpoint: (receiver['journalCheckpoint'] as (...args: unknown[]) => unknown).bind(receiver),
      inspect: (receiver['journalInspect'] as (...args: unknown[]) => unknown).bind(receiver),
      pause: (receiver['journalPause'] as (...args: unknown[]) => unknown).bind(receiver),
      retry: (receiver['journalRetry'] as (...args: unknown[]) => unknown).bind(receiver),
      resync: (receiver['journalResync'] as (...args: unknown[]) => unknown).bind(receiver),
      snapshotRead: (receiver['snapshotRead'] as (...args: unknown[]) => unknown).bind(receiver),
    });
  }
  if (profile === 'fenced-writers-v1') {
    return Object.freeze({
      journalFence: (receiver['journalFence'] as (...args: unknown[]) => unknown).bind(receiver),
      commitAtomic: (receiver['commitAtomic'] as (...args: unknown[]) => unknown).bind(receiver),
    });
  }
  return undefined;
};

const guardPortOwnership = <T extends object>(port: T, engine: SqliteEngine): T =>
  new Proxy(port, {
    get(target, property) {
      const val = Reflect.get(target, property, target) as unknown;
      if (typeof val !== 'function') return val;
      return async (...args: unknown[]) => {
        engine.assertOwnership();
        return (val as (...args: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as T;

const GENERATION_PORT_METHODS = new Set(['generationsExact', 'leasedSnapshotsV1', 'leasedSnapshotsV2']);

const persistAfter = <T extends object>(
  bound: T,
  backend: SqliteStateBackend,
  engine: SqliteEngine,
  scope: StorageScope,
  aux: DurableAuxServices,
): T => {
  const extras = aux.fences || aux.journal
    ? buildDurableExtras(bound as unknown as ScopedRuntime, backend, engine, aux)
    : {};
  return new Proxy(bound, {
    get(target, property, receiver) {
      const moduleId = (target as RootScopedRuntime).moduleId;
      const claims = sqliteProfileClaims(moduleId, true, aux.durable, aux.generations);
      if (property === 'profiles') return claims;
      if (property === 'capability') {
        return (profile: ProfileId) => {
          engine.assertOwnership();
          const claim = claims.find((entry) => entry.profile === profile);
          if (!claim) throw new UnsupportedProfileError(profile);
          if (
            (profile === 'scope-outbox-v1' && aux.durable.journal) ||
            (profile === 'fenced-writers-v1' && aux.durable.fences)
          ) {
            const port = durableCapabilityPort(receiver as Record<string, unknown>, profile);
            return Object.freeze({ ...(port ? { port } : {}), ...claim });
          }
          if (
            (aux.generations &&
              (profile === 'generations-v1' || profile === 'leased-snapshots-v1' || profile === 'leased-snapshots-v2')) ||
            (aux.durable.lifecycle && (profile === 'visibility-barriers-v1' || profile === 'purge-jobs-v1'))
          ) {
            return Object.freeze({ ...claim });
          }
          const original = (target as RootScopedRuntime).capability(profile);
          // Bind ports to the guarded facade, including previously issued
          // ports. Never return methods bound to the memory runtime.
          return Object.freeze({ ...('port' in original ? rootCapability(receiver as RootScopedRuntime, profile) : {}), ...claim });
        };
      }
      if (typeof property === 'string' && Object.hasOwn(extras, property)) {
        return extras[property];
      }
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== 'function') return value;
      const withheld = EXTENDED_PROFILE_MODULES.has(moduleId)
        ? EXTENDED_WITHHELD_METHODS.get(String(property))
        : undefined;
      if (withheld) {
        return async (..._args: unknown[]): Promise<never> => {
          throw new UnsupportedProfileError(withheld);
        };
      }
      // Possession is verified before every call, reads included: loss is
      // terminal and revokes dependent readers. Only mutations persist.
      // Sync ports keep their sync contract; async refusals reject.
      if (SYNC_METHODS.has(String(property))) {
        return (...args: never[]) => {
          engine.assertOwnership();
          const result = (value as (...args: never[]) => unknown).apply(target, args);
          if (GENERATION_PORT_METHODS.has(String(property)) && typeof result === 'object' && result !== null) {
            return guardPortOwnership(result as object, engine);
          }
          return result;
        };
      }
      return async (...args: unknown[]) => {
        const joined = property === 'transact' && backend.joinsTransaction(scope);
        const release = joined ? () => {} : backend.admit();
        try {
          engine.assertOwnership();
          if (property === 'transact' && typeof args[1] === 'function') {
            const callback = args[1] as (tx: KernelTransaction) => Promise<unknown>;
            args[1] = (tx: KernelTransaction) => withSqliteTransaction(engine, tx, callback);
          }
          if (READONLY_METHODS.has(String(property)) || joined) {
            const outcome = await (value as (...args: unknown[]) => unknown).apply(target, args);
            engine.assertOwnership();
            return outcome;
          }
          // Admission excludes readers and other mutations until rollback
          // or durable publication has completed. Inner-op atomicity stays
          // with the coordinator and its captured root identity.
          const snapshot = backend.snapshotScope(scope);
          const invoke = async () => (value as (...args: unknown[]) => unknown).apply(target, args);
          const outcome = property === 'transact' ? await backend.withTransaction(scope, invoke) : await invoke();
          try {
            engine.assertOwnership();
            backend.flushScope(scope);
          } catch (error) {
            backend.restoreScope(scope, snapshot);
            throw error;
          }
          return outcome;
        } finally {
          release();
        }
      };
    },
  }) as T;
};

export interface SqliteKernelOptions extends Omit<StagedKernelOptions, 'backend' | 'coordinator' | 'moduleId'> {
  readonly path: string;
  readonly moduleId: string;
  readonly open?: Omit<SqliteOpenOptions, 'path'>;
  readonly durable?: boolean | SqliteDurableOptions;
}

export interface SqliteKernel {
  readonly engine: SqliteEngine;
  readonly backend: SqliteStateBackend;
  readonly fences?: SqliteFenceStore;
  readonly journal?: SqliteJournalStore;
  readonly generations?: SqliteGenerationBackend;
  readonly scheduler?: SqliteWriterScheduler;
  readonly barriers?: SqliteBarrierStore;
  readonly purge?: SqlitePurgeStore;
  readonly moduleId: string;
  readonly incarnation: string;
  readonly ownershipContract: typeof CANONICAL_INSTANCE_OWNERSHIP_CONTRACT;
  bind(grant: ScopeGrant<unknown>): unknown;
  bindNew(grant: ScopeGrant<unknown>): unknown;
  revoke(token: string): void | Promise<void>;
  provisionFence(...args: Parameters<StagedKernelRoot['provisionFence']>): unknown;
  rotateFence(...args: Parameters<StagedKernelRoot['rotateFence']>): void;
  recoverOperation(...args: Parameters<StagedKernelRoot['recoverOperation']>): ReturnType<StagedKernelRoot['recoverOperation']>;
  recoveryEvidence(...args: Parameters<StagedKernelRoot['recoveryEvidence']>): readonly RecoveryEvidence[];
  profiles(resync: boolean): readonly ProfileClaim[];
  close(): void;
}

// Row 18 (6A-S0b): the same root-staged composition as
// createRootStagedKernel, for session-db and engram-memory. The factory's
// comments-only commitment-policy guard lives in staged-factory.ts and is
// not editable here; its descriptor guard is replicated below, and
// staged-units-v1 stays unadvertised for these modules in
// sqliteProfileClaims above.
const createExtendedStagedRoot = (options: StagedKernelOptions, backend: SqliteStateBackend): StagedKernelRoot => {
  if (options.descriptor?.queryNames.some((name) => !options.queries || !Object.hasOwn(options.queries, name))) throw new StorageInvalidCommandError('descriptor query has no registered implementation');
  const coordinator: RootMutationCoordinator = new RootMutationCoordinator(
    backend,
    {
      prepare: (...args) => prepareStagedRootNotice(core, ...args),
      accessible: (root, _kind, key) => core.accessible(root, key),
      fence: (grant, fence) => core.assertFence(grant, fence),
    },
    options.limits,
  );
  const plain = createKernel({ ...options, backend, coordinator });
  const core: StagedCore = new StagedCore(plain, backend, coordinator, options);
  const bindRoot = (grant: ScopeGrant<unknown>): RootScopedRuntime => new RootScopedRuntime(core, plain.bind(grant));
  const bindNewRoot = (grant: ScopeGrant<unknown>): RootScopedRuntime => new RootScopedRuntime(core, plain.bindNew(grant));
  const adapter = Object.freeze({ moduleId: plain.moduleId, incarnation: plain.incarnation, bind: bindRoot });
  return Object.freeze({
    ...adapter,
    bindNew: bindNewRoot,
    revoke: (token: string): void => {
      plain.revoke(token);
    },
    adapter: () => adapter,
    provisionFence: (scope: StorageScope, ownerId: string, fence: WriterFence, expiresAt?: string | null): void =>
      core.provisionFence(scope, ownerId, fence, expiresAt),
    rotateFence: (scope: StorageScope, fence: WriterFence, ownerId?: string, expiresAt?: string | null): void =>
      core.rotateFence(scope, fence, ownerId, expiresAt),
    recoverOperation: (operator: ScopeGrant<unknown>, request: OperationRecovery): ReturnType<typeof recoverStagedOperation> =>
      recoverStagedOperation(core, operator, request),
    recoveryEvidence: (operator: ScopeGrant<unknown>, key: string, after?: number, limit?: number): readonly RecoveryEvidence[] =>
      readRecoveryEvidence(core, operator, key, after, limit),
  });
};

export const createSqliteKernel = (options: SqliteKernelOptions): SqliteKernel => {
  const { path, moduleId, open, durable: rawDurable, ...neutral } = options;
  if (typeof moduleId !== 'string' || moduleId.length === 0) {
    throw new StorageInvalidCommandError('sqlite kernel requires a moduleId');
  }
  const durable = resolveDurableOptions(rawDurable, neutral.generation !== undefined);
  const clock = neutral.now ?? (() => new Date().toISOString());
  const engine = openSqliteEngine({ ...(open ?? {}), path, moduleId });
  const staged = moduleId === 'comments';
  const extended = moduleId === 'session-db' || moduleId === 'engram-memory';
  const durableEnabled = durable.journal || durable.fences || durable.generations || durable.lifecycle;

  let fences: SqliteFenceStore | undefined;
  let journal: SqliteJournalStore | undefined;
  let scheduler: SqliteWriterScheduler | undefined;
  let generations: SqliteGenerationBackend | undefined;
  let barriers: SqliteBarrierStore | undefined;
  let purge: SqlitePurgeStore | undefined;
  let backend!: SqliteStateBackend;
  let inner: StagedKernelRoot | KernelRoot;
  let boundIncarnation = '';

  try {
    if (durable.lifecycle) {
      const assets = loadSqliteAssets();
      applySqliteMigrations(engine, assets, clock);
      verifySqliteInstallation(engine, assets);
      barriers = new SqliteBarrierStore(engine, clock);
      purge = new SqlitePurgeStore(engine, barriers, clock);
    }
    if (durable.generations) {
      scheduler = durable.generationOptions?.scheduler ?? new SqliteWriterScheduler(durable.schedulerOptions);
      generations = new SqliteGenerationBackend(engine, {
        ...(durable.generationOptions ?? {}),
        scheduler,
        backendClock: durable.generationOptions?.backendClock ?? clock,
      });
      if (barriers) {
        const durableBarriers = barriers;
        generations.setBarrierChecker((scope, view) => !durableBarriers.isAccessible(scope, view));
      }
    }
    backend = new SqliteStateBackend(engine, generations);

    if (durableEnabled) {
      if (durable.fences || durable.journal) {
        fences = new SqliteFenceStore(engine, clock);
      }
      if (durable.journal && fences) {
        journal = new SqliteJournalStore(engine, fences, moduleId, clock);
      }
      const coordinator = new RootMutationCoordinator(
        backend,
        {
          ...(durable.journal
            ? {
                prepare: (_base, _prepared, grant, notice) => {
                  backend.stagePendingJournalEvent(grant.scope, {
                    commitId: notice.receipt.commitId,
                    committedAt: notice.receipt.committedAt,
                  });
                },
              }
            : {}),
          ...(barriers
            ? {
                accessible: (_root, _kind, key, grant) => barriers!.isAccessible(grant.scope, key),
              }
            : {}),
          ...(durable.fences && fences
            ? {
                fence: (grant, fence) => {
                  fences!.verifyFence(grant.scope, grant.principalId, fence, boundIncarnation);
                },
              }
            : {}),
        },
        neutral.limits,
      );
      inner = createKernel({ ...neutral, backend, coordinator, moduleId });
      boundIncarnation = inner.incarnation;
      if (durable.journal && journal) {
        const durableJournal = journal;
        backend.setFlushHook((scope, pending) => {
          if (pending) {
            durableJournal.appendSegment(scope, boundIncarnation, pending, true);
          }
        });
      }
    } else if (staged) {
      inner = createRootStagedKernel({ ...neutral, backend, moduleId });
      boundIncarnation = inner.incarnation;
    } else if (extended) {
      inner = createExtendedStagedRoot({ ...neutral, moduleId }, backend);
      boundIncarnation = inner.incarnation;
    } else {
      inner = createKernel({ ...neutral, backend, moduleId });
      boundIncarnation = inner.incarnation;
    }
  } catch (error) {
    // A refused construction must not leak the engine child, its
    // exclusive lock or the registry handle.
    engine.close();
    throw error;
  }

  const aux: DurableAuxServices = { durable, incarnation: boundIncarnation, fences, journal, generations };
  const wrapScope = <T extends object>(bound: T, grant: ScopeGrant<unknown>): T =>
    persistAfter(bound, backend, engine, { tenantId: grant.scope.tenantId, workspaceId: grant.scope.workspaceId }, aux);

  const kernel: SqliteKernel = {
    engine,
    backend,
    ...(fences ? { fences } : {}),
    ...(journal ? { journal } : {}),
    ...(generations ? { generations } : {}),
    ...(scheduler ? { scheduler } : {}),
    ...(barriers ? { barriers } : {}),
    ...(purge ? { purge } : {}),
    moduleId: inner.moduleId,
    incarnation: inner.incarnation,
    ownershipContract: CANONICAL_INSTANCE_OWNERSHIP_CONTRACT,
    bind: (grant) => wrapScope(inner.bind(grant) as object, grant),
    bindNew: (grant) => wrapScope(inner.bindNew(grant) as object, grant),
    revoke: (token) => inner.revoke(token),
    // The fencing and recovery surfaces check ownership like every bound
    // call; a plain kernel refuses the fenced-writer claim loudly.
    provisionFence: (...args: Parameters<StagedKernelRoot['provisionFence']>): unknown => {
      if (durable.fences && fences) {
        engine.assertOwnership();
        const [scope, ownerId, fence, expiresAt] = args;
        return fences.provisionFence(scope, ownerId, fence, boundIncarnation, expiresAt ?? null);
      }
      if (!('provisionFence' in inner)) throw new UnsupportedProfileError('fenced-writers-v1');
      engine.assertOwnership();
      return (inner as StagedKernelRoot).provisionFence(...args);
    },
    rotateFence: (...args: Parameters<StagedKernelRoot['rotateFence']>): void => {
      if (durable.fences && fences) {
        engine.assertOwnership();
        const [scope, fence, ownerId, expiresAt] = args;
        fences.rotateFence(scope, fence, boundIncarnation, ownerId, expiresAt ?? null);
        return;
      }
      if (!('rotateFence' in inner)) throw new UnsupportedProfileError('fenced-writers-v1');
      engine.assertOwnership();
      (inner as StagedKernelRoot).rotateFence(...args);
    },
    recoverOperation: (...args: Parameters<StagedKernelRoot['recoverOperation']>): ReturnType<StagedKernelRoot['recoverOperation']> => {
      if (!('recoverOperation' in inner)) throw new UnsupportedProfileError('fenced-writers-v1');
      engine.assertOwnership();
      return (inner as StagedKernelRoot).recoverOperation(...args);
    },
    recoveryEvidence: (...args: Parameters<StagedKernelRoot['recoveryEvidence']>): readonly RecoveryEvidence[] => {
      if (!('recoveryEvidence' in inner)) throw new UnsupportedProfileError('fenced-writers-v1');
      engine.assertOwnership();
      return (inner as StagedKernelRoot).recoveryEvidence(...args);
    },
    profiles: (resync) => sqliteProfileClaims(moduleId, resync, durable, generations),
    close: (): void => {
      backend.assertIdle();
      try {
        backend.flushAll();
      } catch (error) {
        if (!(error instanceof CanonicalOwnershipError)) throw error;
      }
      engine.close();
    },
  };
  return Object.freeze(kernel);
};

export {
  ADVERTISED_SQLITE_NODE_LINES,
  applySqliteMigrations,
  CanonicalInstanceRegistry,
  computeSqliteSchemaFingerprint,
  DEFAULT_SQLITE_LEASE_POLICY_V2,
  evaluateSqliteEnginePredicate,
  inspectSqliteWriterExclusivity,
  loadSqliteAssets,
  probeCurrentNodeSqliteLine,
  SQLITE_MIN_ENGINE,
  SQLITE_QUALIFIED_BACKPORT_VERSIONS,
  SqliteBarrierStore,
  SqliteFenceStore,
  SqliteGenerationBackend,
  SqliteJournalStore,
  SqlitePinStore,
  SqlitePurgeStore,
  SqliteSchemaDriftError,
  SqliteWriterScheduler,
  verifySqliteInstallation,
  type CompactionResult,
  type DurableIdempotenceReceipt,
  type DurableJournalConsumerState,
  type DurableJournalEvent,
  type DurableJournalFence,
  type DurableProgressEntry,
  type DurableSnapshotPage,
  type DurableWriterFenceRow,
  type ExecutePhysicalDisposalInput,
  type RecordProgressInput,
  type SqliteAsset,
  type SqliteEnginePredicateResult,
  type SqliteGenerationBackendOptions,
  type SqliteMigrationReceipt,
  type SqliteNodeLineAdvertisement,
  type SqliteNodeLineProbe,
  type SqlitePayloadDisposition,
  type SqlitePurgeJobRow,
  type SqlitePurgeJobState,
  type SqliteQualifiedBackportVersion,
  type SqliteSchedulerMetrics,
  type SqliteWriterExclusivityProbe,
  type SqliteWriterLane,
  type SqliteWriterSchedulerOptions,
};
