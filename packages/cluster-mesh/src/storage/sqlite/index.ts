// @sentropic/cluster-mesh/storage/sqlite — durable node:sqlite backend.
// Lot 1 boundary: committed ordinary state persists per mutation in one
// SQLite transaction that re-verifies ownership before COMMIT. Staged
// attachment, boundary manifests, consumers and grant issuance stay
// session-local: reopening replays ordinary reads and commits, while
// staged-family calls on a reloaded populated scope refuse loudly until
// restart recovery lands. S1b makes the journal lanes and fence lanes of
// the extended modules durable inside the scope's cm_scopes row. No Python,
// no addon, no helper binary.

import { createHash } from 'node:crypto';
import type { ScopeGrant } from '../authority.js';
import type { StorageScope, WriterFence } from '../contracts.js';
import { StorageInvalidCommandError, UnsupportedProfileError } from '../errors.js';
import { CanonicalOwnershipError } from '../instance-ownership.js';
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
import {
  CANONICAL_INSTANCE_OWNERSHIP_CONTRACT,
  CanonicalInstanceRegistry,
} from '../instance-ownership.js';
import { openSqliteEngine, type SqliteEngine, type SqliteOpenOptions } from './engine.js';
import { SqliteStateBackend } from './backend.js';
import type { KernelTransaction } from '../scope-runtime.js';
import { withSqliteTransaction } from './transaction-port.js';

const SQLITE_MEANINGS = {
  'atomic-units-v1':
    'owned bounded plans;single-writer sequential transactions;one root CAS;durable complete receipts;immutable flush retries only',
  'immutable-chains-v1': 'canonical byte payloads;per-chain allocation;ordered head CAS;retained identities',
  'immutable-boundaries-v1':
    'exact head sequence allocation HMAC;owner scope incarnation root manifests;current coverage;no TTL;full page envelopes;owner-session manifests',
  'scope-outbox-v1':
    'one committed segment in selected log;durable contiguous replay across close and reopen;contiguous fenced checkpoints;registered snapshot resync;poison retained;durable journal lanes per owner',
  'visibility-barriers-v1':
    'persistent ancestry;atomic barrier and content publication;current getter/page denial;covered reparenting refused',
  'staged-units-v1':
    'comments framed SHA256 v1;owned ordinals and authenticated owner capabilities;portable bounded preparation;frozen root CAS;terminal recovery',
  'fenced-writers-v1':
    'durable owner epoch incarnation lanes;host-clock leases surviving reopen;post-wait gate checks;explicit recovery and rotation;durable fence lanes per owner',
  'purge-jobs-v1':
    'durable bounded jobs;holds and shared references;canonical bytes and staged-item erasure;one verified outcome and notification;no archive restore claim',
} as const;

type TransactionalProfile = keyof typeof SQLITE_MEANINGS;

// Lot 1 restart-durable subset for the comments module: only state inside
// the persisted scope snapshot (records, chains/heads, index, aggregates,
// idempotency commits) survives close/reopen. Staged attachment, journal
// lanes, consumers, barriers, fences, purge jobs and boundary manifests
// stay session-local there, so their profiles remain disabled until S1b,
// S2g and S3 deliver and qualify them. immutable-boundaries-v1 is withheld
// in particular: its manifest registry and staged attachment are not
// persisted, so advertised manifests would disappear on reopen.
const LOT1_DURABLE_PROFILES: ReadonlySet<TransactionalProfile> = new Set([
  'atomic-units-v1',
  'immutable-chains-v1',
]);

// Row 18 (6A-S0b) extension, made durable by S1b: session-db and
// engram-memory additionally provide the fenced-writer, boundary-manifest
// and scope-outbox profiles. Their journal lanes, fences and consumer
// checkpoints persist inside the scope's cm_scopes row (journal.ts,
// fences.ts), so EXTENDED_DURABLE_PROFILES holds the durable claims. The
// claims are advertised only while the backend runs its durable lane store
// (lanesDurable, i.e. after the S1b durable corpus passed); before that the
// two lane profiles stay withheld (EXTENDED_SESSION_PROFILES), so the claim
// digests never read as the durable promises.
const EXTENDED_DURABLE_PROFILES: ReadonlySet<TransactionalProfile> = new Set([
  'atomic-units-v1',
  'immutable-chains-v1',
  'fenced-writers-v1',
  'immutable-boundaries-v1',
  'scope-outbox-v1',
]);

const EXTENDED_SESSION_PROFILES: ReadonlySet<TransactionalProfile> = new Set([
  'atomic-units-v1',
  'immutable-chains-v1',
  'immutable-boundaries-v1',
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

const SQLITE_CLAIMS: readonly ProfileClaim[] = Object.freeze(
  Object.entries(SQLITE_MEANINGS).map(([profile, meaning]) =>
    Object.freeze({
      profile: profile as ProfileId,
      version: '1',
      digest: createHash('sha256').update(JSON.stringify(['storage-profile', 'v1', profile, meaning])).digest('hex'),
    }),
  ),
);

export const sqliteProfileClaims = (module: string, resync: boolean, lanesDurable = true): readonly ProfileClaim[] =>
  Object.freeze(
    SQLITE_CLAIMS.filter(
      (claim) =>
        (EXTENDED_PROFILE_MODULES.has(module)
          ? (lanesDurable ? EXTENDED_DURABLE_PROFILES : EXTENDED_SESSION_PROFILES)
          : LOT1_DURABLE_PROFILES
        ).has(claim.profile as TransactionalProfile) &&
        (module === 'comments' || claim.profile !== 'staged-units-v1') &&
        (resync || claim.profile !== 'scope-outbox-v1'),
    ),
  );

const READONLY_METHODS = new Set([
  'capability', 'requireOperation', 'readHead', 'readChain', 'readRecord', 'readAggregate', 'readPage',
  'indexGet', 'inspectStaged', 'journalFence', 'journalRead', 'journalInspect', 'externalRead', 'snapshotRead',
  'auditRead', 'purgeProgress', 'purgeJobIds', 'purgeEvidence', 'recoveryEvidence', 'verifyManifest',
  'manifestReadPage', 'readBlob', 'query',
]);

const SYNC_METHODS = new Set(['requireOperation', 'capability']);

const persistAfter = <T extends object>(bound: T, backend: SqliteStateBackend, engine: SqliteEngine, scope: StorageScope): T =>
  new Proxy(bound, {
    get(target, property, receiver) {
      const claims = sqliteProfileClaims((target as RootScopedRuntime).moduleId, true, backend.lanesDurable);
      if (property === 'profiles') return claims;
      if (property === 'capability') return (profile: ProfileId) => {
        engine.assertOwnership();
        const claim = claims.find(entry => entry.profile === profile);
        if (!claim) throw new UnsupportedProfileError(profile);
        const original = (target as RootScopedRuntime).capability(profile);
        // Bind ports to the guarded facade, including previously issued
        // ports. Never return methods bound to the memory runtime.
        return Object.freeze({ ...('port' in original ? rootCapability(receiver as RootScopedRuntime, profile) : {}), ...claim });
      };
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== 'function') return value;
      const withheld = EXTENDED_PROFILE_MODULES.has((target as RootScopedRuntime).moduleId)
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
          return (value as (...args: never[]) => unknown).apply(target, args);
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

export interface SqliteKernelOptions extends Omit<StagedKernelOptions, 'backend' | 'coordinator' | 'moduleId'> {
  readonly path: string;
  readonly moduleId: string;
  readonly open?: Omit<SqliteOpenOptions, 'path'>;
}

export interface SqliteKernel {
  readonly engine: SqliteEngine;
  readonly backend: SqliteStateBackend;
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
  const { path, moduleId, open, ...neutral } = options;
  if (typeof moduleId !== 'string' || moduleId.length === 0) {
    throw new StorageInvalidCommandError('sqlite kernel requires a moduleId');
  }
  const engine = openSqliteEngine({ ...(open ?? {}), path, moduleId });
  const backend = new SqliteStateBackend(engine, { durableLanes: moduleId === 'session-db' || moduleId === 'engram-memory' });
  const staged = moduleId === 'comments';
  const extended = moduleId === 'session-db' || moduleId === 'engram-memory';
  let inner: StagedKernelRoot | KernelRoot;
  if (staged) {
    inner = createRootStagedKernel({ ...neutral, backend, moduleId });
  } else if (extended) {
    try {
      inner = createExtendedStagedRoot({ ...neutral, moduleId }, backend);
    } catch (error) {
      // A refused construction must not leak the engine child, its
      // exclusive lock or the registry handle.
      engine.close();
      throw error;
    }
  } else {
    inner = createKernel({ ...neutral, backend, moduleId });
  }
  // S1b: bind the durable lanes to this store incarnation.
  backend.noteIncarnation(inner.incarnation);
  const wrapScope = <T extends object>(bound: T, grant: ScopeGrant<unknown>): T =>
    persistAfter(bound, backend, engine, { tenantId: grant.scope.tenantId, workspaceId: grant.scope.workspaceId });
  const kernel: SqliteKernel = {
    engine,
    backend,
    moduleId: inner.moduleId,
    incarnation: inner.incarnation,
    ownershipContract: CANONICAL_INSTANCE_OWNERSHIP_CONTRACT,
    bind: (grant) => wrapScope(inner.bind(grant) as object, grant),
    bindNew: (grant) => wrapScope(inner.bindNew(grant) as object, grant),
    revoke: (token) => inner.revoke(token),
    // The fencing and recovery surfaces check ownership like every bound
    // call; a plain kernel refuses the fenced-writer claim loudly.
    provisionFence: (...args: Parameters<StagedKernelRoot['provisionFence']>): unknown => {
      if (!('provisionFence' in inner)) throw new UnsupportedProfileError('fenced-writers-v1');
      engine.assertOwnership();
      return (inner as StagedKernelRoot).provisionFence(...args);
    },
    rotateFence: (...args: Parameters<StagedKernelRoot['rotateFence']>): void => {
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
    profiles: (resync) => sqliteProfileClaims(moduleId, resync, backend.lanesDurable),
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

export { CanonicalInstanceRegistry };
