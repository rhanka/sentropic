// K3 neutral in-memory backend state (L3a v4.1 frozen §5, §17.1 K3).
// Data-only: plain maps scoped by module/tenant/workspace. No pg, no
// drizzle, no engram imports. Semantics live in record-runtime.ts; binding
// lives in scope-runtime.ts. Public types documented for S1/P1 adapters.
// E1 additive: exact-u64 allocation paths are opt-in; the legacy safe
// increment below keeps its frozen behavior.

import { compareU64Counter, isU64Counter, nextU64Counter } from './contracts.js';
import type {
  GenerationBeginOptions,
  GenerationRebaseOptions,
  GenerationRebaseResult,
  GenerationRetention,
  GenerationRetirement,
  GenerationStageInput,
  GenerationPinV2,
  PinAcquisitionOptionsV2,
  QualifiedAuthorityCommitContext,
  QualifiedAuthorityReadContext,
  RebaseBackendMaxima,
  StorageScope,
} from './contracts.js';
import type { CommitReceipt } from './atomic.js';
import { IndexedMap, forkIndexedMap } from './indexed-map.js';
import type { IndexedHistory } from './indexed-history.js';
import { StorageInvalidCommandError } from './errors.js';
import type { GenerationBase, GenerationHandle, GenerationPin, GenerationReceipt, GenerationState, GenerationStore } from './generations.js';
import type { GenerationFamilyClaim } from './profiles.js';

export interface BackendChainRecord {
  readonly id: string;
  readonly seq: number;
  readonly hash: string;
  readonly bytes: string;
}

export interface BackendChainState {
  allocation: string;
  head: string | null;
  /** Memory representation only: dense append order, records.at(i).seq === i.
   * Restoring adapters must preserve positions, including retained disposed bytes.
   * This is unrelated to DAG topological order or another backend's layout. */
  records: BackendChainRecord[] | IndexedHistory<BackendChainRecord>;
  disposed: boolean;
}

export interface BackendGenesisState {
  readonly hash: string;
  readonly value: unknown;
}

export interface BackendIndexEntry {
  readonly digest: string;
  readonly resultIds: readonly string[];
  readonly resultHash: string | null;
}

export interface BackendAtomicRecord {
  readonly bytes: { readonly format: 'utf8' | 'base64'; readonly data: string };
  readonly contentHash: string;
}

export interface BackendAggregate {
  readonly version: number;
  readonly value: { readonly format: 'utf8' | 'base64'; readonly data: string };
}

export interface BackendIdempotencyEntry {
  readonly receipt: CommitReceipt;
  readonly unitHash: string;
}

export interface BackendScopeState {
  chains: Map<string, BackendChainState>;
  genesis: Map<string, BackendGenesisState>;
  index: Map<string, BackendIndexEntry>;
  records: Map<string, BackendAtomicRecord>;
  aggregates: Map<string, BackendAggregate>;
  commits: Map<string, BackendIdempotencyEntry>;
  readonly indexed?: boolean;
  readonly version?: string;
  readonly attachment?: unknown;
}

export const backendScopeKey = (scope: { readonly tenantId: string; readonly workspaceId: string }): string =>
  JSON.stringify(['scope', scope.tenantId, scope.workspaceId]);

export const createBackendScopeState = (): BackendScopeState => ({
  chains: new Map(),
  genesis: new Map(),
  index: new Map(),
  records: new Map(),
  aggregates: new Map(),
  commits: new Map(),
});

export const createIndexedBackendScopeState = (): BackendScopeState => ({
  chains: new IndexedMap(), genesis: new IndexedMap(), index: new IndexedMap(),
  records: new IndexedMap(), aggregates: new IndexedMap(), commits: new IndexedMap(),
  indexed: true, version: '0',
});

export const forkBackendScope = (base: BackendScopeState): BackendScopeState => ({
  ...base, chains: forkIndexedMap(base.chains), genesis: forkIndexedMap(base.genesis),
  index: forkIndexedMap(base.index), records: forkIndexedMap(base.records),
  aggregates: forkIndexedMap(base.aggregates), commits: forkIndexedMap(base.commits),
});

export const lockBackendScope = (state: BackendScopeState): BackendScopeState => {
  for (const map of [state.chains, state.genesis, state.index, state.records, state.aggregates, state.commits]) {
    if (map instanceof IndexedMap) map.lock();
  }
  return Object.freeze(state);
};

const validateBackendSequences = (state: BackendScopeState): void => {
  for (const chain of state.chains.values()) {
    for (let index = 0; index < chain.records.length; index++) {
      if (chain.records.at(index)?.seq !== index) {
        throw new StorageInvalidCommandError('memory records require a dense zero-based sequence');
      }
    }
  }
};

/** K5b-1 (AMEND-L3A-2 §12.2 C, AMEND-L3A-3 §8.3 (b)): indexed generation backend SPI. */
export interface GenerationLifecycleEvidence {
  readonly generation: string;
  readonly viewRef: string;
  readonly lineage: string;
  readonly base: GenerationBase;
  readonly state: GenerationState;
  readonly retention: GenerationRetention;
  readonly retirement: GenerationRetirement;
}

export interface GenerationLineageEvidence {
  readonly lineage: string;
  readonly viewRef: string;
  readonly tip: string;
  readonly steps: number;
  readonly binding: 'unbound' | 'active' | 'consumed' | 'released';
  readonly purged: null | 'committed' | 'private';
}

export interface LeasedSnapshotsV2Policy {
  readonly maxPinTtlMs: number;
  readonly pinMetadataRetentionMs: number;
}

export interface LeasedSnapshotBackendPort {
  acquirePinV1(ctx: QualifiedAuthorityReadContext, views: readonly string[], ttlMs: number): Promise<GenerationPin>;
  readPinnedV1(ctx: QualifiedAuthorityReadContext, pin: GenerationPin, view: string, key: string): Promise<string | null>;
  releasePinV1(ctx: QualifiedAuthorityReadContext, pin: GenerationPin): Promise<void>;
  acquirePinV2(ctx: QualifiedAuthorityReadContext, views: readonly string[], ttlMs: number, options: PinAcquisitionOptionsV2): Promise<GenerationPinV2>;
  readPinnedV2(ctx: QualifiedAuthorityReadContext, pin: GenerationPinV2, view: string, key: string): Promise<string | null>;
  releasePinV2(ctx: QualifiedAuthorityReadContext, pin: GenerationPinV2): Promise<void>;
}

export interface GenerationBackendPort {
  readonly claims: readonly GenerationFamilyClaim[];
  readonly rebaseMaxima: Readonly<RebaseBackendMaxima>;
  readonly leasePolicyV2?: Readonly<LeasedSnapshotsV2Policy>;
  beginGeneration(ctx: QualifiedAuthorityCommitContext, view: string, options: GenerationBeginOptions): Promise<GenerationHandle>;
  stageGeneration(ctx: QualifiedAuthorityCommitContext, handle: GenerationHandle, input: GenerationStageInput): Promise<void>;
  sealGenerationStep(ctx: QualifiedAuthorityCommitContext, handle: GenerationHandle, budget: number): Promise<{ readonly state: GenerationState; readonly remaining: number }>;
  publishGeneration(ctx: QualifiedAuthorityCommitContext, handle: GenerationHandle, input: { readonly metadata: string }): Promise<GenerationReceipt>;
  rebaseGeneration(ctx: QualifiedAuthorityCommitContext, handle: GenerationHandle, options: GenerationRebaseOptions, effectiveLimits: Readonly<RebaseBackendMaxima>): Promise<GenerationRebaseResult>;
  abortGeneration(ctx: QualifiedAuthorityCommitContext, handle: GenerationHandle): Promise<void>;
  readGenerationState(ctx: QualifiedAuthorityReadContext, view: string, generation: string): Promise<GenerationState | null>;
  readViewPointer(ctx: QualifiedAuthorityReadContext, view: string): Promise<{ readonly generation: string | null; readonly version: number; readonly metadata: string | null }>;
  readCurrentRecord(ctx: QualifiedAuthorityReadContext, view: string, key: string): Promise<string | null>;
  readCurrentProjection(ctx: QualifiedAuthorityReadContext, view: string, key: string): Promise<string | null>;
  readGenerationReceipt(ctx: QualifiedAuthorityReadContext, view: string, generation: string): Promise<GenerationReceipt | null>;
  readGenerationJournal(ctx: QualifiedAuthorityReadContext, view: string): Promise<readonly { readonly generation: string; readonly pointerVersion: number; readonly receipt: string }[]>;
  reclaimGenerations(ctx: QualifiedAuthorityCommitContext, view: string): Promise<readonly string[]>;
  disposeGenerationsMandatory(ctx: QualifiedAuthorityCommitContext, view: string): Promise<readonly string[]>;
  purgeViewGenerations(ctx: QualifiedAuthorityCommitContext, view: string, privacy: 'committed' | 'private'): Promise<readonly string[]>;
  lifecycleEvidence(ctx: QualifiedAuthorityCommitContext, generation: string): Promise<{ readonly e1: GenerationLifecycleEvidence; readonly lineage: GenerationLineageEvidence } | null>;
  readonly leases?: LeasedSnapshotBackendPort;
}

/** Neutral per-kernel store: one map of scopes, no durability claim. */
export class MemoryBackend {
  readonly scopes = new Map<string, BackendScopeState>();
  private identity: { readonly moduleId: string; readonly incarnation: string } | null = null;
  private readonly controls = new Map<string, unknown>();

  /** K5/K5b: optional legacy GenerationStore or indexed GenerationBackendPort;
   * declared qualification bounds which generation profiles are advertised. */
  constructor(
    private readonly createScope: () => BackendScopeState = createBackendScopeState,
    readonly generationStore?: GenerationStore,
    readonly generationBackend?: GenerationBackendPort,
  ) {}

  bindIdentity(moduleId: string, incarnation: string | undefined, create: () => string): string {
    // Validate restored state at composition, never during bounded publication.
    for (const state of this.scopes.values()) validateBackendSequences(state);
    if (this.identity && (this.identity.moduleId !== moduleId || (incarnation !== undefined && incarnation !== this.identity.incarnation))) {
      throw new StorageInvalidCommandError('backend already belongs to another module or incarnation');
    }
    if (!this.identity) this.identity = { moduleId, incarnation: incarnation ?? create() };
    return this.identity.incarnation;
  }

  controlState<T>(scope: StorageScope, namespace: string, create: () => T): T {
    if (!this.identity) throw new StorageInvalidCommandError('backend identity is not bound');
    const key = JSON.stringify([this.identity.moduleId, this.identity.incarnation, namespace, scope.tenantId, scope.workspaceId]);
    if (!this.controls.has(key)) this.controls.set(key, create());
    return this.controls.get(key) as T;
  }

  scopeState(scope: { readonly tenantId: string; readonly workspaceId: string }): BackendScopeState {
    const key = backendScopeKey(scope);
    const existing = this.scopes.get(key);
    if (existing) return existing;
    const created = this.createScope();
    validateBackendSequences(created);
    this.scopes.set(key, created);
    return created;
  }
}

export const incrementBackendAllocation = (allocation: string): string => {
  const parsed = Number(allocation);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`invalid allocation: ${allocation}`);
  return String(parsed + 1);
};

// E1 opt-in exact-u64 backend allocation: BigInt end to end, never Number.
// Returns undefined at 2^64-1 exhaustion instead of wrapping.
export const isU64BackendAllocation = (allocation: unknown): boolean => isU64Counter(allocation);

export const compareBackendAllocationU64 = (left: string, right: string): -1 | 0 | 1 => compareU64Counter(left, right);

export const incrementBackendAllocationU64 = (allocation: string): string | undefined => nextU64Counter(allocation);

// The backend addresses every handle of every kernel in this realm:
// freezing the shared prototype closes the cross-module channel (O1, same
// realm limit as Sol-1), so replacing scopeState throws instead of
// redirecting all handles to another tenant.
Object.freeze(MemoryBackend.prototype);
