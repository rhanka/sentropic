// K5b-2 test-only reference implementation of GenerationBackendPort and
// LeasedSnapshotBackendPort (SPEC_L3A v4.2 §§8.3, 12.2, 15, 16.1).
// Executes on structured-cloned scope working copies committed whole or
// discarded on throw. No durability claim; proves executable semantics.

import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { RelationshipChange } from '../../src/storage/atomic.js';
import type {
  GenerationBackendPort,
  GenerationLifecycleEvidence,
  GenerationLineageEvidence,
  LeasedSnapshotBackendPort,
  LeasedSnapshotsV2Policy,
} from '../../src/storage/backend.js';
import {
  DEFAULT_REBASE_BACKEND_MAXIMA,
  MAX_REBASE_LINEAGE_STEPS,
  type DecimalCounter,
  type GenerationBeginOptions,
  type GenerationDependencyTarget,
  type GenerationLineageTip,
  type GenerationPinV2,
  type GenerationRebaseOptions,
  type GenerationRebaseResult,
  type GenerationRetention,
  type GenerationRetirement,
  type GenerationStageInput,
  type PinAcquisitionOptionsV2,
  type QualifiedAuthorityCommitContext,
  type QualifiedAuthorityReadContext,
  type RebaseBackendMaxima,
  type RebasedGenerationHandle,
  type RetiredGenerationRebaseResult,
  type RetiredRebaseReason,
  type StorageScope,
  type WriterFence,
} from '../../src/storage/contracts.js';
import type { GenerationDescriptorConfig } from '../../src/storage/descriptor.js';
import {
  StorageCapacityExceededError,
  StorageCasConflictError,
  StorageDeniedError,
  StorageIdempotencyConflictError,
  StorageInvalidCommandError,
  StorageNotFoundError,
  StorageUnavailableError,
} from '../../src/storage/errors.js';
import type {
  GenerationBase,
  GenerationHandle,
  GenerationPin,
  GenerationReceipt,
  GenerationState,
} from '../../src/storage/generations.js';
import {
  GENERATION_FAMILY_CATALOGUE,
  type GenerationFamilyClaim,
} from '../../src/storage/profiles.js';

export const DEFAULT_LEASE_POLICY_V2: Readonly<LeasedSnapshotsV2Policy> = Object.freeze({
  maxPinTtlMs: 3_600_000,
  pinMetadataRetentionMs: 86_400_000,
});

interface ViewRegistryRow {
  readonly viewRef: string;
  readonly view: string;
  readonly privacy: 'committed' | 'private';
}

interface StoredRelationship {
  readonly kind: 'add' | 'remove';
  readonly relation: string;
  readonly from: string;
  readonly to: string;
}

interface DeltaManifest {
  readonly records: Record<string, string | null>;
  readonly memberships: Record<string, boolean>;
  readonly projections: string[];
  readonly relationships: Record<string, StoredRelationship>;
}

interface GenerationPayloadRow {
  view: string;
  viewRef: string;
  state: GenerationState;
  base: GenerationBase;
  pointerVersion?: number;
  records: Record<string, string | null>;
  canonicalRefs: string[];
  projections: Record<string, string | null>;
  memberships: Record<string, boolean>;
  relationships: Record<string, StoredRelationship>;
  stamps: Record<string, DecimalCounter>;
  frozen: string[] | null;
  frozenValues: Record<string, string | boolean | null>;
  sealed: number;
  minStamp: Record<string, DecimalCounter>;
  content?: Record<string, string>;
  contentProjections?: Record<string, string>;
  contentMemberships?: Record<string, boolean>;
  contentRelationships?: Record<string, StoredRelationship>;
  delta?: DeltaManifest;
  corrupted?: boolean;
}

interface ViewStateRow {
  generation: string | null;
  version: number;
  metadata: string | null;
  frontier: Record<string, DecimalCounter>;
  journal: { generation: string; pointerVersion: number; receipt: string }[];
  receipts: Record<string, GenerationReceipt>;
}

interface RebaseIdempotencyRow {
  readonly semanticOptionsDigest: string;
  readonly effectiveProducer: string | null;
}

interface RebaseReportRow {
  reportAvailable: boolean;
  readonly advancedSteps: number;
  readonly droppedRecords: string[];
  readonly droppedMemberships: string[];
  readonly droppedProjections: string[];
}

interface StoredPinRow {
  readonly pin: string;
  /** Absent on legacy imported rows (R6-N06) — always read as 'leased-snapshots-v1'. */
  readonly profile?: 'leased-snapshots-v1' | 'leased-snapshots-v2';
  readonly moduleId?: string;
  readonly scope?: StorageScope;
  readonly storeIncarnation?: string;
  readonly authorityBinding?: unknown;
  /** Legacy imported rows only (R6-N06). Newly acquired pins use generationsByRef (no view names). */
  readonly generations?: Record<string, string | null>;
  readonly generationsByRef?: Record<string, string | null>;
  readonly token?: string;
  readonly issuedAt?: string | null;
  readonly expiresAt: string;
  readonly expiresAtMs?: number;
  released?: boolean;
  releasedAt?: string | null;
}

interface BoundaryTokenRecord {
  readonly token: string;
  readonly tokenId: string;
  readonly moduleId: string;
  readonly scope: StorageScope;
  readonly storeIncarnation: string;
  readonly viewRefs: string[];
  readonly authorityBinding?: unknown;
  readonly generationsByRef: Record<string, string | null>;
  readonly nullAtZeroByRef: Record<string, boolean>;
  readonly issuedAt: string;
  readonly expiresAtMs: number;
  readonly horizonMs: number;
}

interface ScopeStoreState {
  views: Record<string, ViewStateRow>;
  viewRegistry: Record<string, ViewRegistryRow>;
  privateViewRegistry: Record<string, ViewRegistryRow>;
  generations: Record<string, GenerationPayloadRow>;
  canonicalRecords: Record<string, string>;
  privateCanonicalRecords: Record<string, Record<string, string>>;
  e1: Record<string, GenerationLifecycleEvidence>;
  e1l: Record<string, GenerationLineageEvidence>;
  e2: Record<string, RebaseIdempotencyRow>;
  e3: Record<string, RebaseReportRow>;
  privateE2: Record<string, RebaseIdempotencyRow>;
  privateE3: Record<string, RebaseReportRow>;
  producerByLineage: Record<string, string>;
  lineageByProducer: Record<string, string>;
  privateProducerByLineage: Record<string, string>;
  privateLineageByProducer: Record<string, string>;
  pins: Record<string, StoredPinRow>;
  tokens: Record<string, BoundaryTokenRecord>;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const cmpUtf8 = (a: string, b: string): number => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

const canonicalJcs = (value: unknown): string => {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJcs(v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort(cmp);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJcs(obj[k])}`).join(',')}}`;
};

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const issue = (prefix: string): string => `${prefix}-${randomBytes(12).toString('hex')}`;
const own = <T>(map: Record<string, T>, key: string): T | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);

const checkName = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || value.length === 0 || value === '__proto__') {
    throw new StorageInvalidCommandError(`invalid ${what}`);
  }
  return value;
};

const handleOf = (view: string, generation: string, base: GenerationBase): GenerationHandle =>
  Object.freeze({ view, generation, base: Object.freeze({ generation: base.generation, pointerVersion: base.pointerVersion }) });

const relIdentity = (rel: { readonly relation: string; readonly from: string; readonly to: string }): string =>
  canonicalJcs([rel.relation, rel.from, rel.to]);

const emptyScopeState = (): ScopeStoreState => ({
  views: {},
  viewRegistry: {},
  privateViewRegistry: {},
  generations: {},
  canonicalRecords: {},
  privateCanonicalRecords: {},
  e1: {},
  e1l: {},
  e2: {},
  e3: {},
  privateE2: {},
  privateE3: {},
  producerByLineage: {},
  lineageByProducer: {},
  privateProducerByLineage: {},
  privateLineageByProducer: {},
  pins: {},
  tokens: {},
});

const descriptorOf = (ctx: QualifiedAuthorityCommitContext): GenerationDescriptorConfig | null =>
  (ctx as QualifiedAuthorityCommitContext & { readonly descriptor?: GenerationDescriptorConfig | null }).descriptor ?? null;

const matchRecordRule = (descriptor: GenerationDescriptorConfig | null, key: string) =>
  descriptor?.recordRules.find((r) => key.startsWith(r.prefix));

const matchMembershipRule = (descriptor: GenerationDescriptorConfig | null, key: string) =>
  descriptor?.membershipRules?.find((r) => key.startsWith(r.prefix));

const matchProjectionRule = (descriptor: GenerationDescriptorConfig | null, key: string) =>
  descriptor?.projectionRules?.find((r) => key.startsWith(r.prefix));

const matchRelationshipRule = (descriptor: GenerationDescriptorConfig | null, relation: string) =>
  descriptor?.relationshipRules?.find((r) => r.relationshipType === relation);

const domainForRecord = (descriptor: GenerationDescriptorConfig | null, key: string): string | undefined =>
  matchRecordRule(descriptor, key)?.observationDomain;

const domainForMembership = (descriptor: GenerationDescriptorConfig | null, key: string): string | undefined => {
  if (!descriptor) return undefined;
  if (descriptor.membershipRules) return matchMembershipRule(descriptor, key)?.observationDomain;
  return matchRecordRule(descriptor, key)?.observationDomain;
};

const domainForProjection = (descriptor: GenerationDescriptorConfig | null, key: string): string | undefined =>
  matchProjectionRule(descriptor, key)?.observationDomain;

const domainForRelationship = (descriptor: GenerationDescriptorConfig | null, relation: string): string | undefined =>
  matchRelationshipRule(descriptor, relation)?.observationDomain;

export interface TestIndexedGenerationBackendOptions {
  readonly claims?: readonly GenerationFamilyClaim[];
  readonly rebaseMaxima?: Readonly<RebaseBackendMaxima>;
  readonly leasePolicyV2?: Readonly<LeasedSnapshotsV2Policy> | undefined;
  readonly includeLeases?: boolean;
  readonly backendClock?: () => string;
  readonly tokenSecret?: string;
}

export class TestIndexedGenerationBackend implements GenerationBackendPort {
  readonly claims: readonly GenerationFamilyClaim[];
  readonly rebaseMaxima: Readonly<RebaseBackendMaxima>;
  readonly leasePolicyV2?: Readonly<LeasedSnapshotsV2Policy>;
  readonly leases?: LeasedSnapshotBackendPort;

  private readonly scopes = new Map<string, ScopeStoreState>();
  private readonly scopeLocks = new Map<string, Promise<void>>();
  private readonly incarnationDescriptors = new Map<string, string | null>();
  private readonly incarnationDescriptorConfigs = new Map<string, GenerationDescriptorConfig | null>();
  private readonly barriers = new Set<string>();
  private readonly tokenSecret: string;
  private readonly backendClockFn?: () => string;
  private pendingFailures = 0;
  private fenceValidator?: (scope: StorageScope, fence: WriterFence | null, op: 'write' | 'publish' | 'maintain') => void;
  private readAuthorityHook?: (views: readonly string[], binding?: unknown) => void;
  private commitDelayHook?: () => void;

  constructor(options: TestIndexedGenerationBackendOptions = {}) {
    this.claims = Object.freeze([...(options.claims ?? GENERATION_FAMILY_CATALOGUE)]);
    this.rebaseMaxima = Object.freeze({ ...(options.rebaseMaxima ?? DEFAULT_REBASE_BACKEND_MAXIMA) });
    if ('leasePolicyV2' in options) {
      this.leasePolicyV2 = options.leasePolicyV2;
    } else {
      this.leasePolicyV2 = DEFAULT_LEASE_POLICY_V2;
    }
    this.backendClockFn = options.backendClock;
    this.tokenSecret = options.tokenSecret ?? randomBytes(32).toString('hex');
    if (options.includeLeases !== false) {
      this.leases = Object.freeze({
        acquirePinV1: (ctx, views, ttlMs) => this.#acquirePinV1(ctx, views, ttlMs),
        readPinnedV1: (ctx, pin, view, key) => this.#readPinnedV1(ctx, pin, view, key),
        releasePinV1: (ctx, pin) => this.#releasePinV1(ctx, pin),
        acquirePinV2: (ctx, views, ttlMs, opts) => this.#acquirePinV2(ctx, views, ttlMs, opts),
        readPinnedV2: (ctx, pin, view, key) => this.#readPinnedV2(ctx, pin, view, key),
        releasePinV2: (ctx, pin) => this.#releasePinV2(ctx, pin),
      });
    }
  }

  // ---- Test seams ----

  failNextCommit(): void {
    this.pendingFailures += 1;
  }

  setFenceValidator(fn: ((scope: StorageScope, fence: WriterFence | null, op: 'write' | 'publish' | 'maintain') => void) | undefined): void {
    this.fenceValidator = fn;
  }

  setReadAuthorityHook(fn: ((views: readonly string[], binding?: unknown) => void) | undefined): void {
    this.readAuthorityHook = fn;
  }

  setViewBarrier(view: string, active: boolean): void {
    if (active) this.barriers.add(view);
    else this.barriers.delete(view);
  }

  setCommitDelayHook(fn: (() => void) | undefined): void {
    this.commitDelayHook = fn;
  }

  /** Test seam (E0-5 / B11): removes payload while keeping E1.retention === 'retained'. */
  corruptGeneration(generation: string): void {
    for (const state of this.scopes.values()) {
      const row = own(state.generations, generation);
      if (row) {
        row.corrupted = true;
        delete row.content;
        delete row.contentProjections;
      }
    }
  }

  /** Test seam (B8 a2): raises stored frontier without changing view pointer. */
  raiseObservationFrontier(view: string, domain: string, value: DecimalCounter): void {
    for (const state of this.scopes.values()) {
      const v = own(state.views, view);
      if (v) v.frontier[domain] = value;
    }
  }

  /** Test seam (round-2 finding 2): private rebase idempotency/report rows held for a generation. */
  hasPrivateRebaseRows(generation: string): boolean {
    for (const state of this.scopes.values()) {
      if (own(state.privateE2, generation) !== undefined || own(state.privateE3, generation) !== undefined) return true;
    }
    return false;
  }

  /** Test seam (B9 b): prunes E3 report for a rebase step without touching E1/E1L/E2. */
  pruneReport(predecessorGeneration: string): void {
    for (const state of this.scopes.values()) {
      const r1 = own(state.e3, predecessorGeneration);
      if (r1) r1.reportAvailable = false;
      const r2 = own(state.privateE3, predecessorGeneration);
      if (r2) r2.reportAvailable = false;
    }
  }

  /** Test seam (R6-N02): mutates a staged generation payload directly between seal steps. */
  tamperStaged(generation: string, mutator: (draft: {
    records: Record<string, string | null>;
    projections: Record<string, string | null>;
    memberships: Record<string, boolean>;
    relationships: Record<string, StoredRelationship>;
  }) => void): void {
    for (const state of this.scopes.values()) {
      const row = own(state.generations, generation);
      if (row) {
        mutator({
          records: row.records,
          projections: row.projections,
          memberships: row.memberships,
          relationships: row.relationships,
        });
      }
    }
  }

  /** Test seam (R6-N06): inserts a legacy pin row with NO profile field. */
  insertLegacyPinRow(
    moduleId: string,
    storeIncarnation: string,
    scope: StorageScope,
    pinId: string,
    row: { readonly generations: Record<string, string | null>; readonly expiresAt: string; readonly released: boolean },
  ): void {
    const key = this.#scopeKey(moduleId, storeIncarnation, scope);
    let state = this.scopes.get(key);
    if (!state) {
      state = emptyScopeState();
      this.scopes.set(key, state);
    }
    state.pins[pinId] = {
      pin: pinId,
      generations: { ...row.generations },
      expiresAt: row.expiresAt,
      released: row.released,
    };
  }

  /** Test seam (B9 e / Rule 2.6): inspects persisted state for leaked strings after private purge. */
  serializedStateContains(needle: string): boolean {
    for (const state of this.scopes.values()) {
      if (JSON.stringify(state).includes(needle)) return true;
    }
    return false;
  }

  /** Test seam (B10 i): checks whether a record key is in the staged records of a generation. */
  stagedRecordKeys(generation: string): readonly string[] {
    for (const state of this.scopes.values()) {
      const row = own(state.generations, generation);
      if (row) return Object.keys(row.records).sort(cmp);
    }
    return [];
  }

  /** Test seam (B10 ii): checks canonical storage directly. */
  hasCanonicalRecord(key: string): string | undefined {
    for (const state of this.scopes.values()) {
      const val = own(state.canonicalRecords, key);
      if (val !== undefined) return val;
    }
    return undefined;
  }

  /** Test seam (B11): plants a signed token record with custom generations/nullAtZero to test unpublished-id & invalid historical-null refusal. */
  plantBoundaryTokenForTest(
    moduleId: string,
    storeIncarnation: string,
    scope: StorageScope,
    views: readonly string[],
    generations: Record<string, string | null>,
    nullAtZero: Record<string, boolean>,
    nowIso: string,
  ): string {
    const normalizedViews = [...new Set(views)].sort(cmp);
    const scopeKey = this.#scopeKey(moduleId, storeIncarnation, scope);
    let state = this.scopes.get(scopeKey);
    if (!state) {
      state = emptyScopeState();
      this.scopes.set(scopeKey, state);
    }
    const nowMs = Date.parse(nowIso);
    const expiresAtMs = nowMs + (this.leasePolicyV2?.maxPinTtlMs ?? 60_000);
    const horizonMs = expiresAtMs + (this.leasePolicyV2?.pinMetadataRetentionMs ?? 60_000);
    const incKey = this.#incarnationKey(moduleId, storeIncarnation);
    const descriptor = this.incarnationDescriptorConfigs.get(incKey) ?? null;
    const viewRefs: string[] = [];
    const generationsByRef: Record<string, string | null> = {};
    const nullAtZeroByRef: Record<string, boolean> = {};
    for (const v of normalizedViews) {
      const reg = this.#ensureViewRegistry(state, v, descriptor);
      viewRefs.push(reg.viewRef);
      generationsByRef[reg.viewRef] = generations[v] ?? null;
      nullAtZeroByRef[reg.viewRef] = nullAtZero[v] === true;
    }
    const tokenId = issue('tok');
    const tokenValue = this.#signToken(
      canonicalJcs({
        authorityBinding: undefined,
        expiresAtMs,
        generations,
        horizonMs,
        issuedAt: nowIso,
        moduleId,
        nullAtZero,
        scope,
        storeIncarnation,
        tokenId,
        views: normalizedViews,
      }),
    );
    state.tokens[tokenValue] = {
      token: tokenValue,
      tokenId,
      moduleId,
      scope: { ...scope },
      storeIncarnation,
      viewRefs,
      generationsByRef,
      nullAtZeroByRef,
      issuedAt: nowIso,
      expiresAtMs,
      horizonMs,
    };
    return tokenValue;
  }

  /** Test seam (R6-N11): reclaims v2 pin metadata whose horizon has elapsed. */
  reclaimExpiredV2Metadata(nowIso?: string): number {
    const nowMs = Date.parse(nowIso ?? this.backendClockFn?.() ?? new Date().toISOString());
    const retentionMs = this.leasePolicyV2?.pinMetadataRetentionMs ?? 0;
    let removed = 0;
    for (const state of this.scopes.values()) {
      for (const [id, row] of Object.entries(state.pins)) {
        if (row.profile === 'leased-snapshots-v2' && row.expiresAtMs !== undefined && nowMs >= row.expiresAtMs + retentionMs) {
          delete state.pins[id];
          removed += 1;
        }
      }
      for (const [tok, rec] of Object.entries(state.tokens)) {
        if (nowMs >= rec.horizonMs) {
          delete state.tokens[tok];
        }
      }
    }
    return removed;
  }

  // ---- Internal helpers ----

  #scopeKey(moduleId: string, incarnation: string, scope: StorageScope): string {
    return JSON.stringify([moduleId, incarnation, scope.tenantId, scope.workspaceId]);
  }

  #incarnationKey(moduleId: string, incarnation: string): string {
    return JSON.stringify([moduleId, incarnation]);
  }

  #backendNowMs(ctx: { readonly kernelClock: () => string }): number {
    return Date.parse(this.backendClockFn ? this.backendClockFn() : ctx.kernelClock());
  }

  #kernelNowMs(ctx: { readonly kernelClock: () => string }): number {
    return Date.parse(ctx.kernelClock());
  }

  #signToken(payload: string): string {
    return `bdt-${createHmac('sha256', this.tokenSecret).update(payload, 'utf8').digest('hex')}`;
  }

  #viewOf(state: ScopeStoreState, view: string): ViewStateRow {
    const valid = checkName(view, 'view');
    const existing = own(state.views, valid);
    if (existing) return existing;
    return (state.views[valid] = { generation: null, version: 0, metadata: null, frontier: {}, journal: [], receipts: {} });
  }

  #registryOf(state: ScopeStoreState, view: string): ViewRegistryRow | undefined {
    return own(state.viewRegistry, view) ?? own(state.privateViewRegistry, view);
  }

  #ensureViewRegistry(state: ScopeStoreState, view: string, descriptor: GenerationDescriptorConfig | null): ViewRegistryRow {
    const valid = checkName(view, 'view');
    const existing = this.#registryOf(state, valid);
    if (existing) return existing;
    const isPrivate = descriptor?.privateViewPrefixes.some((p) => valid.startsWith(p)) === true;
    const row: ViewRegistryRow = { viewRef: issue('view'), view: valid, privacy: isPrivate ? 'private' : 'committed' };
    if (isPrivate) state.privateViewRegistry[valid] = row;
    else state.viewRegistry[valid] = row;
    return row;
  }

  #isPrivateLineage(state: ScopeStoreState, viewRef: string): boolean {
    return Object.values(state.privateViewRegistry).some((r) => r.viewRef === viewRef);
  }

  /** Rule 2.6 for the disposal lane: a private view's canonical payload and
   * private rebase rows are undisclosable material, so disposal carries the
   * same privacy duty as purge. Leaving them behind both leaks the payload and
   * keeps the disposed lineage claiming its immutable-canonical keys. */
  #dropPrivateDisposed(state: ScopeStoreState, view: string, disposed: readonly string[]): void {
    const reg = this.#registryOf(state, view);
    if (reg?.privacy !== 'private') return;
    delete state.privateCanonicalRecords[reg.viewRef];
    for (const generation of disposed) delete state.privateE2[generation];
    for (const generation of disposed) delete state.privateE3[generation];
  }

  #producerOfLineage(state: ScopeStoreState, lineage: string): string | null {
    return own(state.producerByLineage, lineage) ?? own(state.privateProducerByLineage, lineage) ?? null;
  }

  #liveRow(state: ScopeStoreState, handle: GenerationHandle): GenerationPayloadRow {
    const id = checkName(handle?.generation, 'generation');
    const row = own(state.generations, id);
    if (!row || row.view !== handle.view) throw new StorageNotFoundError('unknown generation');
    if (row.base.generation !== handle.base?.generation || row.base.pointerVersion !== handle.base?.pointerVersion) {
      throw new StorageInvalidCommandError('generation handle does not match the kernel record');
    }
    return row;
  }

  async #serializeScope<T>(scopeKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.scopeLocks.get(scopeKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(
      () => next,
      () => next,
    );
    this.scopeLocks.set(scopeKey, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.scopeLocks.get(scopeKey) === tail) {
        this.scopeLocks.delete(scopeKey);
      }
    }
  }

  #resolveDescriptor(
    incKey: string,
    explicit?: GenerationDescriptorConfig | null,
  ): GenerationDescriptorConfig | null {
    if (explicit !== undefined) {
      if (!this.incarnationDescriptorConfigs.has(incKey) || (explicit !== null && this.incarnationDescriptorConfigs.get(incKey) === null)) {
        this.incarnationDescriptorConfigs.set(incKey, explicit);
      }
      return explicit;
    }
    return this.incarnationDescriptorConfigs.get(incKey) ?? null;
  }

  #findCanonicalRecord(state: ScopeStoreState, key: string): string | undefined {
    const committed = own(state.canonicalRecords, key);
    if (committed !== undefined) return committed;
    for (const bucket of Object.values(state.privateCanonicalRecords)) {
      const val = own(bucket, key);
      if (val !== undefined) return val;
    }
    return undefined;
  }

  #viewNameForRef(state: ScopeStoreState, viewRef: string): string | undefined {
    for (const r of Object.values(state.viewRegistry)) {
      if (r.viewRef === viewRef) return r.view;
    }
    for (const r of Object.values(state.privateViewRegistry)) {
      if (r.viewRef === viewRef) return r.view;
    }
    return undefined;
  }

  #pinnedViewsForRow(state: ScopeStoreState, row: StoredPinRow): string[] {
    if (row.generationsByRef) {
      const views: string[] = [];
      for (const vRef of Object.keys(row.generationsByRef)) {
        const name = this.#viewNameForRef(state, vRef);
        if (name !== undefined) views.push(name);
      }
      return views;
    }
    return Object.keys(row.generations ?? {});
  }

  #resolvePinnedGeneration(
    state: ScopeStoreState,
    row: StoredPinRow,
    pin: { readonly generations?: Readonly<Record<string, string | null>> },
    view: string,
  ): string | null {
    if (row.generationsByRef) {
      const reg = this.#registryOf(state, view);
      if (reg) {
        if (!Object.hasOwn(row.generationsByRef, reg.viewRef)) {
          throw new StorageInvalidCommandError('view is not pinned');
        }
        return row.generationsByRef[reg.viewRef] ?? null;
      }
      // View registry entry was purged (committed or private purge). Match via opaque viewRef / E1 without retained view names.
      if (pin.generations && Object.hasOwn(pin.generations, view)) {
        const callerGen = pin.generations[view];
        if (typeof callerGen === 'string') {
          for (const [vRef, gId] of Object.entries(row.generationsByRef)) {
            if (gId === callerGen && this.#viewNameForRef(state, vRef) === undefined && own(state.e1, callerGen)?.viewRef === vRef) {
              return callerGen;
            }
          }
        } else if (callerGen === null) {
          for (const [vRef, gId] of Object.entries(row.generationsByRef)) {
            if (gId === null && this.#viewNameForRef(state, vRef) === undefined) {
              return null;
            }
          }
        }
      }
      throw new StorageInvalidCommandError('view is not pinned');
    }
    if (!row.generations || !Object.hasOwn(row.generations, view)) {
      throw new StorageInvalidCommandError('view is not pinned');
    }
    return row.generations[view] ?? null;
  }

  #commit<T>(
    ctx: QualifiedAuthorityCommitContext,
    targetViews: readonly string[],
    body: (state: ScopeStoreState) => T,
  ): Promise<T> {
    const incKey = this.#incarnationKey(ctx.moduleId, ctx.storeIncarnation);
    const scopeKey = this.#scopeKey(ctx.moduleId, ctx.storeIncarnation, ctx.scope);
    return this.#serializeScope(scopeKey, async () => {
      // Re-check commit authority, barriers & fence INSIDE the serialized critical section (§4.3, Rule 1.1)
      const txBarrierSnapshot = new Set(this.barriers);
      await ctx.assertCommitAuthority(txBarrierSnapshot);
      if (this.fenceValidator) this.fenceValidator(ctx.scope, ctx.fence, ctx.requiredOperation);
      this.#checkBarriers(targetViews);
      if (this.incarnationDescriptors.has(incKey)) {
        if (this.incarnationDescriptors.get(incKey) !== ctx.descriptorDigest) {
          throw new StorageInvalidCommandError('generation descriptor changed for this store incarnation');
        }
      }
      this.#resolveDescriptor(incKey, descriptorOf(ctx));
      const working = structuredClone(this.scopes.get(scopeKey) ?? emptyScopeState());
      const result = body(working);
      if (this.pendingFailures > 0) {
        this.pendingFailures -= 1;
        throw new StorageUnavailableError('injected commit failure');
      }
      if (!this.incarnationDescriptors.has(incKey)) {
        this.incarnationDescriptors.set(incKey, ctx.descriptorDigest);
      }
      this.scopes.set(scopeKey, working);
      return result;
    });
  }

  #read<T>(ctx: QualifiedAuthorityReadContext, requiredViews: readonly string[], body: (state: ScopeStoreState) => T): Promise<T> {
    const scopeKey = this.#scopeKey(ctx.moduleId, ctx.storeIncarnation, ctx.scope);
    const incKey = this.#incarnationKey(ctx.moduleId, ctx.storeIncarnation);
    return this.#serializeScope(scopeKey, async () => {
      await ctx.assertReadAuthority(requiredViews);
      if (this.readAuthorityHook) this.readAuthorityHook(requiredViews);
      this.#checkBarriers(requiredViews);
      this.#resolveDescriptor(incKey, ctx.descriptor);
      const state = this.scopes.get(scopeKey) ?? emptyScopeState();
      return body(state);
    });
  }

  #checkBarriers(views: readonly string[]): void {
    for (const v of views) {
      if (this.barriers.has(v)) throw new StorageDeniedError('Denied');
    }
  }

  // ---- GenerationBackendPort methods ----

  beginGeneration(ctx: QualifiedAuthorityCommitContext, view: string, options: GenerationBeginOptions): Promise<GenerationHandle> {
    const targetViews = typeof view === 'string' && view.length > 0 ? [view] : [];
    return this.#commit(ctx, targetViews, (state) => {
      const descriptor = descriptorOf(ctx);
      const validView = checkName(view, 'view');
      const reg = this.#ensureViewRegistry(state, validView, descriptor);
      const current = this.#viewOf(state, validView);

      const producer = options?.producerGenerationId;
      if (producer !== undefined) {
        checkName(producer, 'producerGenerationId');
        const existingLineageId = own(state.lineageByProducer, producer) ?? own(state.privateLineageByProducer, producer);
        if (existingLineageId !== undefined) {
          const existingLineage = own(state.e1l, existingLineageId);
          if (existingLineage?.binding === 'active') {
            throw new StorageIdempotencyConflictError('producer generation is bound to a live lineage');
          }
          if (existingLineage?.binding === 'consumed') {
            throw new StorageIdempotencyConflictError('producer generation already published');
          }
        }
      }

      const id = issue('gen');
      const base: GenerationBase = { generation: current.generation, pointerVersion: current.version };
      state.generations[id] = {
        view: validView,
        viewRef: reg.viewRef,
        state: 'staging',
        base,
        records: {},
        canonicalRefs: [],
        projections: {},
        memberships: {},
        relationships: {},
        stamps: {},
        frozen: null,
        frozenValues: {},
        sealed: 0,
        minStamp: {},
      };
      state.e1[id] = {
        generation: id,
        viewRef: reg.viewRef,
        lineage: id,
        base,
        state: 'staging',
        retention: 'retained',
        retirement: null,
      };
      state.e1l[id] = {
        lineage: id,
        viewRef: reg.viewRef,
        tip: id,
        steps: 0,
        binding: producer !== undefined ? 'active' : 'unbound',
        purged: null,
      };
      if (producer !== undefined) {
        if (reg.privacy === 'private') {
          state.privateProducerByLineage[id] = producer;
          state.privateLineageByProducer[producer] = id;
        } else {
          state.producerByLineage[id] = producer;
          state.lineageByProducer[producer] = id;
        }
      }
      return handleOf(validView, id, base);
    });
  }

  stageGeneration(ctx: QualifiedAuthorityCommitContext, handle: GenerationHandle, input: GenerationStageInput): Promise<void> {
    const targetViews = typeof handle?.view === 'string' && handle.view.length > 0 ? [handle.view] : [];
    return this.#commit(ctx, targetViews, (state) => {
      const descriptor = descriptorOf(ctx);
      const row = this.#liveRow(state, handle);
      if (row.state !== 'staging') throw new StorageInvalidCommandError('generation input is frozen');
      const frontierDomains = input.observationFrontier?.domains ?? {};

      const applyStamp = (entryKey: string, domain: string | undefined): void => {
        if (domain === undefined) return;
        const incoming = own(frontierDomains, domain);
        const existing = own(row.stamps, entryKey);
        if (incoming === undefined) {
          delete row.stamps[entryKey];
          return;
        }
        if (existing !== undefined && BigInt(incoming) < BigInt(existing)) {
          throw new StorageInvalidCommandError('observation frontier stamp cannot decrease');
        }
        row.stamps[entryKey] = incoming;
      };

      for (const [k, v] of Object.entries(input.records ?? {})) {
        row.records[k] = v;
        applyStamp(`r:${k}`, domainForRecord(descriptor, k));
      }
      for (const [k, v] of Object.entries(input.projections ?? {})) {
        row.projections[k] = v;
        applyStamp(`p:${k}`, domainForProjection(descriptor, k));
      }
      for (const [k, v] of Object.entries(input.memberships ?? {})) {
        row.memberships[k] = v;
        applyStamp(`m:${k}`, domainForMembership(descriptor, k));
      }
      for (const rel of input.relationships ?? []) {
        const key = relIdentity(rel);
        row.relationships[key] = { kind: rel.kind, relation: rel.relation, from: rel.from, to: rel.to };
        applyStamp(`l:${key}`, domainForRelationship(descriptor, rel.relation));
      }
    });
  }

  sealGenerationStep(
    ctx: QualifiedAuthorityCommitContext,
    handle: GenerationHandle,
    budget: number,
  ): Promise<{ readonly state: GenerationState; readonly remaining: number }> {
    const targetViews = typeof handle?.view === 'string' && handle.view.length > 0 ? [handle.view] : [];
    return this.#commit(ctx, targetViews, (state) => {
      const descriptor = descriptorOf(ctx);
      const row = this.#liveRow(state, handle);
      const e1 = state.e1[handle.generation]!;
      const current = this.#viewOf(state, row.view);

      if (row.state === 'staging') {
        row.state = 'sealing';
        e1.state = 'sealing';
        const frozen: string[] = [
          ...Object.keys(row.records).map((k) => `r:${k}`),
          ...Object.keys(row.projections).map((k) => `p:${k}`),
          ...Object.keys(row.memberships).map((k) => `m:${k}`),
          ...Object.keys(row.relationships).map((k) => `l:${k}`),
        ].sort();
        row.frozen = frozen;
        row.frozenValues = {};
        for (const entry of frozen) {
          const kind = entry.slice(0, 2);
          const key = entry.slice(2);
          if (kind === 'r:') row.frozenValues[entry] = row.records[key] ?? null;
          else if (kind === 'p:') row.frozenValues[entry] = row.projections[key] ?? null;
          else if (kind === 'm:') row.frozenValues[entry] = row.memberships[key]!;
          else row.frozenValues[entry] = row.relationships[key]!.kind;
        }
      }
      if (row.state !== 'sealing' && row.state !== 'sealed') {
        throw new StorageInvalidCommandError(`cannot seal a ${row.state} generation`);
      }

      const frozen = row.frozen ?? [];
      const baseRow = row.base.generation ? own(state.generations, row.base.generation) : undefined;
      const baseContent = baseRow?.content ?? {};
      const hasEffectiveRecord = (key: string): boolean => {
        if (Object.hasOwn(row.records, key)) return row.records[key] !== null;
        if (row.canonicalRefs.includes(key)) return true;
        return Object.hasOwn(baseContent, key);
      };

      const slice = frozen.slice(row.sealed, row.sealed + budget);
      for (const entry of slice) {
        const kind = entry.slice(0, 2);
        const key = entry.slice(2);
        const expectedFrozen = row.frozenValues[entry];

        // (a) Type-specific frozen-value check (Rule 8.1)
        let domain: string | undefined;
        if (kind === 'r:') {
          if (!Object.hasOwn(row.records, key)) throw new StorageInvalidCommandError('sealed input changed');
          const val = row.records[key];
          if (val !== expectedFrozen) throw new StorageInvalidCommandError('sealed input changed');
          if (val === null) {
            const rule = matchRecordRule(descriptor, key);
            if (!descriptor || rule?.mutability !== 'mutable-visibility') {
              throw new StorageInvalidCommandError('sealed input changed');
            }
          } else if (typeof val !== 'string') {
            throw new StorageInvalidCommandError('sealed input changed');
          }
          domain = domainForRecord(descriptor, key);
        } else if (kind === 'p:') {
          if (!Object.hasOwn(row.projections, key)) throw new StorageInvalidCommandError('sealed input changed');
          const val = row.projections[key];
          if (val !== expectedFrozen) throw new StorageInvalidCommandError('sealed input changed');
          if (val === null) {
            const rule = matchProjectionRule(descriptor, key);
            if (!descriptor || !descriptor.allowMutableProjectionTombstones || !rule?.allowTombstone) {
              throw new StorageInvalidCommandError('sealed input changed');
            }
          } else if (typeof val !== 'string') {
            throw new StorageInvalidCommandError('sealed input changed');
          }
          domain = domainForProjection(descriptor, key);
          // (c) Rule 4.4 seal-time consistency for dependent projections
          if (descriptor && val !== null) {
            for (const recRule of descriptor.recordRules) {
              for (const depProj of recRule.dependentProjections ?? []) {
                if (key.startsWith(depProj)) {
                  const suffix = key.slice(depProj.length);
                  const expectedRecordKey = `${recRule.prefix}${suffix}`;
                  if (!hasEffectiveRecord(expectedRecordKey)) {
                    throw new StorageInvalidCommandError(`inconsistent dependent projection: ${key}`);
                  }
                }
              }
            }
          }
        } else if (kind === 'm:') {
          if (!Object.hasOwn(row.memberships, key)) throw new StorageInvalidCommandError('sealed input changed');
          const val = row.memberships[key];
          if (typeof val !== 'boolean' || val !== expectedFrozen) {
            throw new StorageInvalidCommandError('sealed input changed');
          }
          if (val === false) {
            const mRule = matchMembershipRule(descriptor, key);
            const rRule = matchRecordRule(descriptor, key);
            const allowed = mRule ? mRule.allowRemoval : rRule?.mutability === 'mutable-visibility';
            if (!descriptor || !allowed) throw new StorageInvalidCommandError('sealed input changed');
          }
          domain = domainForMembership(descriptor, key);
        } else if (kind === 'l:') {
          if (!Object.hasOwn(row.relationships, key)) throw new StorageInvalidCommandError('sealed input changed');
          const rel = row.relationships[key]!;
          if (rel.kind !== expectedFrozen || (rel.kind !== 'add' && rel.kind !== 'remove')) {
            throw new StorageInvalidCommandError('sealed input changed');
          }
          const relRule = matchRelationshipRule(descriptor, rel.relation);
          if (!descriptor || !relRule) throw new StorageInvalidCommandError('sealed input changed');
          if (rel.kind === 'remove' && relRule.mutability === 'immutable-canonical') {
            throw new StorageInvalidCommandError('sealed input changed');
          }
          domain = domainForRelationship(descriptor, rel.relation);
          // (c) Rule 4.4 relationship endpoint consistency
          if (rel.kind === 'add') {
            if (Object.hasOwn(row.records, rel.from) && row.records[rel.from] === null) {
              throw new StorageInvalidCommandError(`inconsistent relationship endpoint: ${rel.from}`);
            }
            if (Object.hasOwn(row.records, rel.to) && row.records[rel.to] === null) {
              throw new StorageInvalidCommandError(`inconsistent relationship endpoint: ${rel.to}`);
            }
          }
        } else {
          throw new StorageInvalidCommandError('sealed input changed');
        }

        // (b) Rule 3.5 frontier validation
        if (domain !== undefined) {
          const w = own(row.stamps, entry);
          const publishedFrontier = own(current.frontier, domain);
          if (w === undefined) {
            if (publishedFrontier !== undefined) {
              throw new StorageCasConflictError('stale observation frontier');
            }
            throw new StorageInvalidCommandError(`missing observation frontier stamp for domain ${domain}`);
          }
          if (publishedFrontier !== undefined && BigInt(publishedFrontier) > BigInt(w)) {
            throw new StorageCasConflictError('stale observation frontier');
          }
          const prevMin = own(row.minStamp, domain);
          if (prevMin === undefined || BigInt(w) < BigInt(prevMin)) {
            row.minStamp[domain] = w;
          }
        }
      }

      row.sealed += slice.length;
      if (row.sealed === frozen.length) {
        row.state = 'sealed';
        e1.state = 'sealed';
      }
      return { state: row.state, remaining: frozen.length - row.sealed };
    });
  }

  publishGeneration(
    ctx: QualifiedAuthorityCommitContext,
    handle: GenerationHandle,
    input: { readonly metadata: string },
  ): Promise<GenerationReceipt> {
    const targetViews = typeof handle?.view === 'string' && handle.view.length > 0 ? [handle.view] : [];
    return this.#commit(ctx, targetViews, (state) => {
      const descriptor = descriptorOf(ctx);
      const row = this.#liveRow(state, handle);
      const e1 = state.e1[handle.generation]!;
      const e1l = state.e1l[e1.lineage]!;
      const reg = this.#registryOf(state, row.view);
      // Order (Rule 3.5 & 8.2): state -> metadata -> frontier -> base CAS
      if (row.state !== 'sealed') throw new StorageInvalidCommandError('only a sealed generation publishes');
      if (typeof input?.metadata !== 'string') throw new StorageInvalidCommandError('publication requires metadata');
      const current = this.#viewOf(state, row.view);
      for (const [domain, minStamp] of Object.entries(row.minStamp)) {
        const currentFrontier = own(current.frontier, domain);
        if (currentFrontier !== undefined && BigInt(currentFrontier) > BigInt(minStamp)) {
          throw new StorageCasConflictError('stale observation frontier');
        }
      }
      if (current.generation !== row.base.generation || current.version !== row.base.pointerVersion) {
        throw new StorageCasConflictError('stale generation base');
      }

      // Enforce immutable-canonical byte identity before any state mutation
      if (descriptor) {
        for (const [k, v] of Object.entries(row.records)) {
          if (v !== null && matchRecordRule(descriptor, k)?.mutability === 'immutable-canonical') {
            const existingCanonical = this.#findCanonicalRecord(state, k);
            if (existingCanonical !== undefined && existingCanonical !== v) {
              throw new StorageIdempotencyConflictError(`immutable-canonical byte conflict: ${k}`);
            }
          }
        }
      }

      const previous = current.generation === null ? undefined : own(state.generations, current.generation);
      if (previous) {
        previous.state = 'superseded';
        const prevE1 = own(state.e1, current.generation!);
        if (prevE1) prevE1.state = 'superseded';
      }

      const content: Record<string, string> = { ...(previous?.content ?? {}) };
      const deltaRecords: Record<string, string | null> = { ...row.records };
      for (const k of row.canonicalRefs) {
        const canonicalVal =
          own(state.canonicalRecords, k) ?? own(state.privateCanonicalRecords[row.viewRef] ?? {}, k);
        if (canonicalVal !== undefined) {
          content[k] = canonicalVal;
          if (!Object.hasOwn(deltaRecords, k)) deltaRecords[k] = canonicalVal;
          if (reg?.privacy === 'private') {
            if (!Object.hasOwn(state.canonicalRecords, k)) {
              const bucket = (state.privateCanonicalRecords[row.viewRef] ??= {});
              bucket[k] = canonicalVal;
            }
          } else {
            state.canonicalRecords[k] = canonicalVal;
          }
        }
      }
      for (const [k, v] of Object.entries(row.records)) {
        if (v === null) {
          delete content[k];
        } else {
          content[k] = v;
          if (matchRecordRule(descriptor, k)?.mutability === 'immutable-canonical') {
            if (reg?.privacy === 'private') {
              if (!Object.hasOwn(state.canonicalRecords, k)) {
                const bucket = (state.privateCanonicalRecords[row.viewRef] ??= {});
                bucket[k] = v;
              }
            } else {
              state.canonicalRecords[k] = v;
            }
          }
        }
      }
      const contentProjections: Record<string, string> = { ...(previous?.contentProjections ?? {}) };
      for (const [k, v] of Object.entries(row.projections)) {
        if (v === null) delete contentProjections[k];
        else contentProjections[k] = v;
      }
      const contentMemberships: Record<string, boolean> = { ...(previous?.contentMemberships ?? {}), ...row.memberships };
      const contentRelationships: Record<string, StoredRelationship> = { ...(previous?.contentRelationships ?? {}) };
      for (const [k, rel] of Object.entries(row.relationships)) {
        if (rel.kind === 'add') contentRelationships[k] = rel;
        else delete contentRelationships[k];
      }

      row.content = content;
      row.contentProjections = contentProjections;
      row.contentMemberships = contentMemberships;
      row.contentRelationships = contentRelationships;
      row.delta = {
        records: deltaRecords,
        memberships: { ...row.memberships },
        projections: Object.keys(row.projections),
        relationships: { ...row.relationships },
      };

      // Rule 3.6: untouched-domain preservation
      const nextFrontier: Record<string, DecimalCounter> = { ...current.frontier };
      const maxDomainStamp: Record<string, DecimalCounter> = {};
      for (const [entry, stamp] of Object.entries(row.stamps)) {
        const kind = entry.slice(0, 2);
        const key = entry.slice(2);
        let domain: string | undefined;
        if (kind === 'r:') domain = domainForRecord(descriptor, key);
        else if (kind === 'p:') domain = domainForProjection(descriptor, key);
        else if (kind === 'm:') domain = domainForMembership(descriptor, key);
        else if (kind === 'l:') {
          const rel = own(row.relationships, key);
          domain = rel ? domainForRelationship(descriptor, rel.relation) : undefined;
        }
        if (domain !== undefined) {
          const prev = own(maxDomainStamp, domain);
          if (prev === undefined || BigInt(stamp) > BigInt(prev)) maxDomainStamp[domain] = stamp;
        }
      }
      for (const [domain, stamp] of Object.entries(maxDomainStamp)) {
        const cur = own(nextFrontier, domain);
        if (cur === undefined || BigInt(stamp) > BigInt(cur)) nextFrontier[domain] = stamp;
      }

      const nextVersion = current.version + 1;
      row.pointerVersion = nextVersion;
      row.state = 'published';
      e1.state = 'published';
      if (e1l.binding === 'active') e1l.binding = 'consumed';

      const receipt: GenerationReceipt = {
        receipt: issue('receipt'),
        view: row.view,
        generation: handle.generation,
        pointerVersion: nextVersion,
      };
      current.generation = handle.generation;
      current.version = nextVersion;
      current.metadata = input.metadata;
      current.frontier = nextFrontier;
      current.journal.push({ generation: handle.generation, pointerVersion: nextVersion, receipt: receipt.receipt });
      current.receipts[handle.generation] = receipt;
      return Object.freeze({ ...receipt });
    });
  }

  abortGeneration(ctx: QualifiedAuthorityCommitContext, handle: GenerationHandle): Promise<void> {
    const targetViews = typeof handle?.view === 'string' && handle.view.length > 0 ? [handle.view] : [];
    return this.#commit(ctx, targetViews, (state) => {
      const row = this.#liveRow(state, handle);
      if (!['staging', 'sealing', 'sealed'].includes(row.state)) {
        throw new StorageInvalidCommandError(`cannot abort a ${row.state} generation`);
      }
      row.state = 'aborted';
      const e1 = state.e1[handle.generation]!;
      e1.state = 'aborted';
      e1.retirement = { kind: 'aborted' };
      const e1l = state.e1l[e1.lineage]!;
      if (e1l.tip === handle.generation && e1l.binding === 'active') {
        e1l.binding = 'released';
        const prod = this.#producerOfLineage(state, e1.lineage);
        if (prod !== null) {
          if (own(state.lineageByProducer, prod) === e1.lineage) delete state.lineageByProducer[prod];
          if (own(state.privateLineageByProducer, prod) === e1.lineage) delete state.privateLineageByProducer[prod];
        }
      }
    });
  }

  rebaseGeneration(
    ctx: QualifiedAuthorityCommitContext,
    handle: GenerationHandle,
    options: GenerationRebaseOptions,
    effectiveLimits: Readonly<RebaseBackendMaxima>,
  ): Promise<GenerationRebaseResult> {
    const targetViews = typeof handle?.view === 'string' && handle.view.length > 0 ? [handle.view] : [];
    return this.#commit(ctx, targetViews, (state) => {
      const startMs = Date.now();
      const descriptor = descriptorOf(ctx);
      const id = checkName(handle?.generation, 'generation');
      const liveRow = own(state.generations, id);
      let e1: GenerationLifecycleEvidence;

      // Handle resolution (Rule 2.2)
      if (liveRow) {
        if (liveRow.view !== handle.view) throw new StorageNotFoundError('unknown generation');
        if (liveRow.base.generation !== handle.base?.generation || liveRow.base.pointerVersion !== handle.base?.pointerVersion) {
          throw new StorageInvalidCommandError('generation handle does not match the kernel record');
        }
        e1 = state.e1[id]!;
      } else {
        const candidate = own(state.e1, id);
        if (!candidate || candidate.retirement?.kind !== 'rebased') {
          throw new StorageNotFoundError('unknown generation');
        }
        const lineage = state.e1l[candidate.lineage]!;
        if (lineage.purged === null) {
          const reg = this.#registryOf(state, handle.view);
          if (!reg || reg.viewRef !== candidate.viewRef) {
            throw new StorageNotFoundError('unknown generation');
          }
        }
        if (candidate.base.generation !== handle.base?.generation || candidate.base.pointerVersion !== handle.base?.pointerVersion) {
          throw new StorageInvalidCommandError('generation handle does not match the kernel record');
        }
        e1 = candidate;
      }

      const e1l = state.e1l[e1.lineage]!;
      const computeDigest = (producerEffective: string | null): string => {
        const guardedRecords = [...new Set(options.guardedRecords ?? [])].sort(cmp);
        const coupledGroups = (options.coupledGroups ?? [])
          .map((group) =>
            [...group]
              .map((t) => ({ kind: t.kind, key: t.key }))
              .sort((a, b) => cmp(a.kind, b.kind) || cmp(a.key, b.key)),
          )
          .sort((a, b) => cmp(canonicalJcs(a), canonicalJcs(b)));
        const payload = {
          base: { generation: handle.base.generation, pointerVersion: handle.base.pointerVersion },
          coupledGroups,
          guardedRecords,
          maxLineageSteps: options.maxLineageSteps ?? MAX_REBASE_LINEAGE_STEPS,
          predecessor: handle.generation,
          producer: producerEffective,
        };
        return sha256(canonicalJcs(payload));
      };

      const resolveProducer = (): string | null => {
        const pPred = this.#producerOfLineage(state, e1.lineage);
        const x = options.producerGenerationId;
        if (x === undefined) return pPred;
        if (pPred === null) throw new StorageInvalidCommandError('producer binding is fixed at begin');
        if (x !== pPred) throw new StorageIdempotencyConflictError('producer generation mismatch');
        return pPred;
      };

      // ---- Recovery Path (Rule 2.4) ----
      if (e1.retirement?.kind === 'rebased') {
        const successorId = e1.retirement.successor;
        const S = state.e1[successorId]!;
        const T = state.e1[e1l.tip]!;
        const tipHandle = T.retention === 'retained' ? handleOf(handle.view, T.generation, T.base) : null;
        const tip: GenerationLineageTip = Object.freeze({
          generation: T.generation,
          state: T.state,
          retention: T.retention,
          retirement: T.retirement as null | { readonly kind: 'aborted' } | { readonly kind: 'purged' },
          handle: tipHandle,
          steps: e1l.steps,
          binding: e1l.binding,
        });

        const retired = (retiredReason: RetiredRebaseReason): RetiredGenerationRebaseResult =>
          Object.freeze({
            outcome: 'retired-unavailable' as const,
            rebasedFrom: handle.generation,
            view: handle.view,
            successor: S.generation,
            successorState: S.state,
            successorRetention: S.retention,
            successorRetirement: S.retirement ? Object.freeze({ ...S.retirement }) : null,
            retiredReason,
            tip,
          });

        // 1. Private purge: no digest comparison
        if (e1l.purged === 'private') return retired('private-disposed');

        // 2. Digest check
        const pEff = resolveProducer();
        const digest = computeDigest(pEff);
        const e2 = own(state.e2, handle.generation) ?? own(state.privateE2, handle.generation);
        if (!e2 || e2.semanticOptionsDigest !== digest) {
          throw new StorageIdempotencyConflictError('rebase retry options do not match original step');
        }

        // 3..6 Retired reasons in exact order
        if (S.retirement?.kind === 'rebased') return retired('successor-rebased');
        if (S.retention === 'disposed') return retired('successor-disposed');
        if (S.retention === 'reclaimed') return retired('successor-reclaimed');
        const e3 = own(state.e3, handle.generation) ?? own(state.privateE3, handle.generation);
        if (!e3 || !e3.reportAvailable) return retired('report-pruned');

        // 7. Retained & report available -> RebasedGenerationHandle
        return Object.freeze({
          outcome: 'rebased' as const,
          view: handle.view,
          generation: S.generation,
          base: Object.freeze({ generation: S.base.generation, pointerVersion: S.base.pointerVersion }),
          state: S.state,
          retirement: (S.retirement ? Object.freeze({ ...S.retirement }) : null) as null | { readonly kind: 'aborted' },
          rebasedFrom: handle.generation,
          advancedSteps: e3.advancedSteps,
          droppedRecords: Object.freeze([...e3.droppedRecords]),
          droppedMemberships: Object.freeze([...e3.droppedMemberships]),
          droppedProjections: Object.freeze([...e3.droppedProjections]),
        });
      }

      // ---- First-Execution Path ----
      const pEff = resolveProducer();
      const digest = computeDigest(pEff);

      const row = liveRow!;
      if (!['staging', 'sealing', 'sealed'].includes(row.state)) {
        throw new StorageInvalidCommandError(`cannot rebase a ${row.state} generation`);
      }
      const current = this.#viewOf(state, row.view);
      if (current.generation === row.base.generation && current.version === row.base.pointerVersion) {
        throw new StorageInvalidCommandError('generation base is current');
      }

      const maxSteps = options.maxLineageSteps ?? MAX_REBASE_LINEAGE_STEPS;
      let examinedRows = 0;
      let examinedBytes = 0;
      let comparisonBytes = 0;

      const checkTime = (): void => {
        if (Date.now() - startMs > effectiveLimits.maxTransactionDurationMs) {
          throw new StorageCapacityExceededError('rebase exceeded maxTransactionDurationMs');
        }
      };

      // Walk lineage (handle.base, current] (Rule 5.1)
      const deltaRec = new Map<string, string | null>();
      const deltaMem = new Map<string, boolean>();
      const deltaProj = new Set<string>();
      const deltaRel = new Map<string, StoredRelationship>();
      let hops = 0;
      let cursor = current.generation;
      let expectedVersion = current.version;

      while (cursor !== row.base.generation) {
        checkTime();
        if (hops >= maxSteps) {
          throw new StorageInvalidCommandError('rebase lineage exceeds maxLineageSteps');
        }
        const published = cursor === null ? undefined : own(state.generations, cursor);
        if (!published || published.view !== row.view || published.pointerVersion !== expectedVersion || !published.delta) {
          throw new StorageInvalidCommandError('rebase lineage is not retained');
        }
        const delta = published.delta;
        const rowCount =
          Object.keys(delta.records).length +
          Object.keys(delta.memberships).length +
          delta.projections.length +
          Object.keys(delta.relationships).length;
        examinedRows += Math.max(1, rowCount);
        examinedBytes += Buffer.byteLength(JSON.stringify(delta), 'utf8');
        if (examinedRows > effectiveLimits.maxExaminedRows) {
          throw new StorageCapacityExceededError('rebase exceeded maxExaminedRows');
        }
        if (examinedBytes > effectiveLimits.maxExaminedBytes) {
          throw new StorageCapacityExceededError('rebase exceeded maxExaminedBytes');
        }
        for (const [k, v] of Object.entries(delta.records)) {
          if (!deltaRec.has(k)) deltaRec.set(k, v);
        }
        for (const [k, v] of Object.entries(delta.memberships)) {
          if (!deltaMem.has(k)) deltaMem.set(k, v);
        }
        for (const k of delta.projections) deltaProj.add(k);
        for (const [k, rel] of Object.entries(delta.relationships)) {
          if (!deltaRel.has(k)) deltaRel.set(k, rel);
        }
        expectedVersion = published.base.pointerVersion;
        cursor = published.base.generation;
        hops += 1;
      }
      if (expectedVersion !== row.base.pointerVersion) {
        throw new StorageInvalidCommandError('rebase lineage is not retained');
      }

      // Rule 3.2: guarded heads
      for (const gKey of options.guardedRecords ?? []) {
        if (deltaRec.has(gKey)) {
          throw new StorageCasConflictError(`guarded record changed: ${gKey}`);
        }
      }

      // Rule 3.7 (Pipeline stage i): immutable-canonical dedup (only with descriptor)
      const payloadRedundant = new Set<string>();
      const ownPrivateCanonical = state.privateCanonicalRecords[row.viewRef] ?? {};
      const targetBaseContent = current.generation ? own(state.generations, current.generation)?.content : undefined;
      if (descriptor) {
        for (const [k, val] of Object.entries(row.records)) {
          if (matchRecordRule(descriptor, k)?.mutability === 'immutable-canonical') {
            const existing = deltaRec.has(k) ? deltaRec.get(k) : this.#findCanonicalRecord(state, k);
            if (existing !== undefined) {
              comparisonBytes += Buffer.byteLength(val ?? '', 'utf8') + Buffer.byteLength(existing ?? '', 'utf8');
              if (comparisonBytes > effectiveLimits.maxComparisonBytes) {
                throw new StorageCapacityExceededError('rebase exceeded maxComparisonBytes');
              }
              if (val !== existing) {
                throw new StorageIdempotencyConflictError(`immutable-canonical byte conflict: ${k}`);
              }
              const physicallyDurableForView =
                deltaRec.has(k) ||
                Object.hasOwn(state.canonicalRecords, k) ||
                Object.hasOwn(ownPrivateCanonical, k);
              if (physicallyDurableForView) {
                payloadRedundant.add(k);
              }
            }
          }
        }
        for (const k of row.canonicalRefs) {
          if (matchRecordRule(descriptor, k)?.mutability === 'immutable-canonical' && deltaRec.has(k)) {
            const existing = deltaRec.get(k);
            const ownVal = this.#findCanonicalRecord(state, k);
            if (ownVal !== undefined && existing !== ownVal) {
              throw new StorageIdempotencyConflictError(`immutable-canonical byte conflict: ${k}`);
            }
            payloadRedundant.add(k);
          }
        }
      }

      // Rule 4.2 (Pipeline stage ii): membership reconciliation
      const alreadyPublishedMem = new Set<string>();
      for (const [k, val] of Object.entries(row.memberships)) {
        if (deltaMem.has(k) && deltaMem.get(k) === val) {
          alreadyPublishedMem.add(k);
        }
      }

      // Rule 4.1 & 4.2 (Pipeline stage iii): typed dependency graph & closure eviction
      const adj = new Map<string, Set<string>>();
      let edgeCount = 0;
      const nodeId = (kind: GenerationDependencyTarget['kind'], key: string): string => `${kind}:${key}`;
      const link = (a: string, b: string): void => {
        if (a === b) return;
        let sa = adj.get(a);
        if (!sa) adj.set(a, (sa = new Set()));
        if (!sa.has(b)) {
          edgeCount += 1;
          if (edgeCount > effectiveLimits.maxDependencyEdges) {
            throw new StorageCapacityExceededError('rebase exceeded maxDependencyEdges');
          }
          sa.add(b);
          let sb = adj.get(b);
          if (!sb) adj.set(b, (sb = new Set()));
          sb.add(a);
        }
      };

      for (const group of options.coupledGroups ?? []) {
        for (let i = 1; i < group.length; i++) {
          link(nodeId(group[0]!.kind, group[0]!.key), nodeId(group[i]!.kind, group[i]!.key));
        }
      }

      if (descriptor) {
        const allMemKeys = new Set([...Object.keys(row.memberships), ...deltaMem.keys()]);
        const allProjKeys = new Set([...Object.keys(row.projections), ...deltaProj]);
        const allRecKeys = new Set([
          ...Object.keys(row.records),
          ...row.canonicalRefs,
          ...deltaRec.keys(),
          ...Object.values(row.relationships).flatMap((r) => [r.from, r.to]),
          ...[...deltaRel.values()].flatMap((r) => [r.from, r.to]),
        ]);
        for (const recRule of descriptor.recordRules) {
          for (const rKey of allRecKeys) {
            if (!rKey.startsWith(recRule.prefix)) continue;
            const suffix = rKey.slice(recRule.prefix.length);
            for (const depMem of recRule.dependentMemberships ?? []) {
              const candidate1 = `${depMem}${suffix}`;
              const candidate2 = `${depMem}${rKey}`;
              if (allMemKeys.has(candidate1)) link(nodeId('record', rKey), nodeId('membership', candidate1));
              if (allMemKeys.has(candidate2)) link(nodeId('record', rKey), nodeId('membership', candidate2));
            }
            for (const depProj of recRule.dependentProjections ?? []) {
              const candidate1 = `${depProj}${suffix}`;
              const candidate2 = `${depProj}${rKey}`;
              if (allProjKeys.has(candidate1)) link(nodeId('record', rKey), nodeId('projection', candidate1));
              if (allProjKeys.has(candidate2)) link(nodeId('record', rKey), nodeId('projection', candidate2));
            }
          }
        }
      }

      // Rule 4.1: staged relationships link from/to record nodes AND their membership endpoints
      for (const rel of Object.values(row.relationships)) {
        link(nodeId('record', rel.from), nodeId('record', rel.to));
        link(nodeId('record', rel.from), nodeId('membership', rel.from));
        link(nodeId('record', rel.to), nodeId('membership', rel.to));
      }

      // Δ' = (Δ_rec \ payloadRedundant) U (Δ_mem \ alreadyPublishedMem) U Δ_proj U Δ_rel
      const conflictSeeds = new Set<string>();
      for (const k of deltaRec.keys()) {
        if (!payloadRedundant.has(k)) conflictSeeds.add(nodeId('record', k));
      }
      for (const k of deltaMem.keys()) {
        if (!alreadyPublishedMem.has(k)) conflictSeeds.add(nodeId('membership', k));
      }
      for (const k of deltaProj) conflictSeeds.add(nodeId('projection', k));
      for (const rel of deltaRel.values()) {
        conflictSeeds.add(nodeId('record', rel.from));
        conflictSeeds.add(nodeId('record', rel.to));
        conflictSeeds.add(nodeId('membership', rel.from));
        conflictSeeds.add(nodeId('membership', rel.to));
      }

      const evictedNodes = new Set<string>();
      const queue = [...conflictSeeds];
      while (queue.length > 0) {
        const cur = queue.pop()!;
        if (evictedNodes.has(cur)) continue;
        evictedNodes.add(cur);
        for (const next of adj.get(cur) ?? []) {
          if (!evictedNodes.has(next)) queue.push(next);
        }
      }

      const nextRecords: Record<string, string | null> = {};
      const nextCanonicalRefs: string[] = [];
      const nextProjections: Record<string, string | null> = {};
      const nextMemberships: Record<string, boolean> = {};
      const nextRelationships: Record<string, StoredRelationship> = {};
      const nextStamps: Record<string, DecimalCounter> = {};
      const droppedRecords: string[] = [];
      const droppedMemberships: string[] = [];
      const droppedProjections: string[] = [];

      for (const [k, v] of Object.entries(row.records)) {
        if (evictedNodes.has(nodeId('record', k))) {
          droppedRecords.push(k);
        } else if (payloadRedundant.has(k)) {
          // Physical payload already stored canonically; preserve logical visibility if target base lacks k
          if (!targetBaseContent || !Object.hasOwn(targetBaseContent, k)) {
            nextCanonicalRefs.push(k);
          }
        } else {
          nextRecords[k] = v;
          const st = own(row.stamps, `r:${k}`);
          if (st !== undefined) nextStamps[`r:${k}`] = st;
        }
      }
      for (const k of row.canonicalRefs) {
        if (evictedNodes.has(nodeId('record', k))) {
          if (!droppedRecords.includes(k)) droppedRecords.push(k);
        } else if (!Object.hasOwn(nextRecords, k) && !nextCanonicalRefs.includes(k)) {
          if (!targetBaseContent || !Object.hasOwn(targetBaseContent, k)) {
            nextCanonicalRefs.push(k);
          }
        }
      }
      for (const [k, v] of Object.entries(row.memberships)) {
        if (alreadyPublishedMem.has(k)) continue;
        if (evictedNodes.has(nodeId('membership', k))) {
          droppedMemberships.push(k);
        } else {
          nextMemberships[k] = v;
          const st = own(row.stamps, `m:${k}`);
          if (st !== undefined) nextStamps[`m:${k}`] = st;
        }
      }
      for (const [k, v] of Object.entries(row.projections)) {
        if (evictedNodes.has(nodeId('projection', k))) {
          droppedProjections.push(k);
        } else {
          nextProjections[k] = v;
          const st = own(row.stamps, `p:${k}`);
          if (st !== undefined) nextStamps[`p:${k}`] = st;
        }
      }
      for (const [k, rel] of Object.entries(row.relationships)) {
        if (
          deltaRel.has(k) ||
          evictedNodes.has(nodeId('record', rel.from)) ||
          evictedNodes.has(nodeId('record', rel.to)) ||
          evictedNodes.has(nodeId('membership', rel.from)) ||
          evictedNodes.has(nodeId('membership', rel.to))
        ) {
          continue;
        }
        nextRelationships[k] = rel;
        const st = own(row.stamps, `l:${k}`);
        if (st !== undefined) nextStamps[`l:${k}`] = st;
      }

      nextCanonicalRefs.sort(cmpUtf8);
      droppedRecords.sort(cmpUtf8);
      droppedMemberships.sort(cmpUtf8);
      droppedProjections.sort(cmpUtf8);

      const outputBytes = Buffer.byteLength(
        JSON.stringify({
          nextRecords,
          nextCanonicalRefs,
          nextProjections,
          nextMemberships,
          nextRelationships,
          nextStamps,
          droppedRecords,
          droppedMemberships,
          droppedProjections,
        }),
        'utf8',
      );
      if (outputBytes > effectiveLimits.maxOutputBytes) {
        throw new StorageCapacityExceededError('rebase exceeded maxOutputBytes');
      }
      if (this.commitDelayHook) this.commitDelayHook();
      checkTime();

      const nextId = issue('gen');
      const nextBase: GenerationBase = { generation: current.generation, pointerVersion: current.version };
      row.state = 'aborted';
      e1.state = 'aborted';
      e1.retirement = { kind: 'rebased', successor: nextId };

      state.generations[nextId] = {
        view: row.view,
        viewRef: row.viewRef,
        state: 'staging',
        base: nextBase,
        records: nextRecords,
        canonicalRefs: nextCanonicalRefs,
        projections: nextProjections,
        memberships: nextMemberships,
        relationships: nextRelationships,
        stamps: nextStamps,
        frozen: null,
        frozenValues: {},
        sealed: 0,
        minStamp: {},
      };
      state.e1[nextId] = {
        generation: nextId,
        viewRef: e1.viewRef,
        lineage: e1.lineage,
        base: nextBase,
        state: 'staging',
        retention: 'retained',
        retirement: null,
      };
      e1l.tip = nextId;
      e1l.steps += 1;

      const isPriv = this.#isPrivateLineage(state, e1.viewRef);
      const e2Row: RebaseIdempotencyRow = { semanticOptionsDigest: digest, effectiveProducer: pEff };
      const e3Row: RebaseReportRow = {
        reportAvailable: true,
        advancedSteps: hops,
        droppedRecords,
        droppedMemberships,
        droppedProjections,
      };
      if (isPriv) {
        state.privateE2[handle.generation] = e2Row;
        state.privateE3[handle.generation] = e3Row;
      } else {
        state.e2[handle.generation] = e2Row;
        state.e3[handle.generation] = e3Row;
      }

      const result: RebasedGenerationHandle = {
        outcome: 'rebased',
        view: row.view,
        generation: nextId,
        base: Object.freeze({ ...nextBase }),
        state: 'staging',
        retirement: null,
        rebasedFrom: handle.generation,
        advancedSteps: hops,
        droppedRecords: Object.freeze([...droppedRecords]),
        droppedMemberships: Object.freeze([...droppedMemberships]),
        droppedProjections: Object.freeze([...droppedProjections]),
      };
      return Object.freeze(result);
    });
  }

  readGenerationState(ctx: QualifiedAuthorityReadContext, view: string, generation: string): Promise<GenerationState | null> {
    const validView = checkName(view, 'view');
    const validGen = checkName(generation, 'generation');
    return this.#read(ctx, [validView], (state) => {
      const row = own(state.generations, validGen);
      return row?.view === validView ? row.state : null;
    });
  }

  readViewPointer(
    ctx: QualifiedAuthorityReadContext,
    view: string,
  ): Promise<{ readonly generation: string | null; readonly version: number; readonly metadata: string | null }> {
    const validView = checkName(view, 'view');
    return this.#read(ctx, [validView], (state) => {
      const v = own(state.views, validView);
      return { generation: v?.generation ?? null, version: v?.version ?? 0, metadata: v?.metadata ?? null };
    });
  }

  readCurrentRecord(ctx: QualifiedAuthorityReadContext, view: string, key: string): Promise<string | null> {
    const validView = checkName(view, 'view');
    return this.#read(ctx, [validView], (state) => {
      const v = own(state.views, validView);
      if (!v || v.generation === null) return null;
      const content = own(state.generations, v.generation)?.content;
      return (content && own(content, key)) ?? null;
    });
  }

  readCurrentProjection(ctx: QualifiedAuthorityReadContext, view: string, key: string): Promise<string | null> {
    const validView = checkName(view, 'view');
    return this.#read(ctx, [validView], (state) => {
      const v = own(state.views, validView);
      if (!v || v.generation === null) return null;
      const content = own(state.generations, v.generation)?.contentProjections;
      return (content && own(content, key)) ?? null;
    });
  }

  readGenerationReceipt(ctx: QualifiedAuthorityReadContext, view: string, generation: string): Promise<GenerationReceipt | null> {
    const validView = checkName(view, 'view');
    const validGen = checkName(generation, 'generation');
    return this.#read(ctx, [validView], (state) => {
      const v = own(state.views, validView);
      const r = v ? own(v.receipts, validGen) : undefined;
      return r ? Object.freeze({ ...r }) : null;
    });
  }

  readGenerationJournal(
    ctx: QualifiedAuthorityReadContext,
    view: string,
  ): Promise<readonly { readonly generation: string; readonly pointerVersion: number; readonly receipt: string }[]> {
    const validView = checkName(view, 'view');
    return this.#read(ctx, [validView], (state) => {
      const v = own(state.views, validView);
      return Object.freeze((v?.journal ?? []).map((entry) => Object.freeze({ ...entry })));
    });
  }

  #livePinnedGenerations(state: ScopeStoreState, ctx: { readonly kernelClock: () => string }): Set<string | null> {
    const kernelNow = this.#kernelNowMs(ctx);
    const backendNow = this.#backendNowMs(ctx);
    const retained = new Set<string | null>();
    for (const pin of Object.values(state.pins)) {
      const profile = pin.profile ?? 'leased-snapshots-v1';
      const vals = Object.values(pin.generationsByRef ?? pin.generations ?? {});
      if (profile === 'leased-snapshots-v1') {
        if (!pin.released && kernelNow < Date.parse(pin.expiresAt)) {
          for (const g of vals) retained.add(g);
        }
      } else {
        const expMs = pin.expiresAtMs ?? Date.parse(pin.expiresAt);
        if ((pin.releasedAt === null || pin.releasedAt === undefined) && backendNow < expMs) {
          for (const g of vals) retained.add(g);
        }
      }
    }
    return retained;
  }

  reclaimGenerations(ctx: QualifiedAuthorityCommitContext, view: string): Promise<readonly string[]> {
    const validView = checkName(view, 'view');
    return this.#commit(ctx, [validView], (state) => {
      const retained = this.#livePinnedGenerations(state, ctx);
      const disposed = Object.entries(state.generations)
        .filter(([id, row]) => row.view === validView && (row.state === 'superseded' || row.state === 'aborted') && !retained.has(id))
        .map(([id]) => id)
        .sort();
      for (const id of disposed) {
        delete state.generations[id];
        const e1 = own(state.e1, id);
        if (e1) (e1 as { retention: GenerationRetention }).retention = 'reclaimed';
      }
      this.#dropPrivateDisposed(state, validView, disposed);
      return Object.freeze(disposed);
    });
  }

  disposeGenerationsMandatory(ctx: QualifiedAuthorityCommitContext, view: string): Promise<readonly string[]> {
    const validView = checkName(view, 'view');
    return this.#commit(ctx, [validView], (state) => {
      const disposed = Object.entries(state.generations)
        .filter(([, row]) => row.view === validView && (row.state === 'superseded' || row.state === 'aborted'))
        .map(([id]) => id)
        .sort();
      for (const id of disposed) {
        delete state.generations[id];
        const e1 = own(state.e1, id);
        if (e1) (e1 as { retention: GenerationRetention }).retention = 'disposed';
      }
      this.#dropPrivateDisposed(state, validView, disposed);
      return Object.freeze(disposed);
    });
  }

  purgeViewGenerations(ctx: QualifiedAuthorityCommitContext, view: string, privacy: 'committed' | 'private'): Promise<readonly string[]> {
    const validView = checkName(view, 'view');
    return this.#commit(ctx, [validView], (state) => {
      const reg = this.#registryOf(state, validView);
      const viewRef = reg?.viewRef;
      const purgedIds: string[] = [];

      for (const [id, row] of Object.entries(state.generations)) {
        if (row.view !== validView) continue;
        purgedIds.push(id);
        const e1 = own(state.e1, id);
        if (e1) {
          if (row.state === 'staging' || row.state === 'sealing' || row.state === 'sealed') {
            (e1 as { state: GenerationState }).state = 'aborted';
            (e1 as { retirement: GenerationRetirement }).retirement = { kind: 'purged' };
          }
          (e1 as { retention: GenerationRetention }).retention = 'disposed';
        }
        delete state.generations[id];
      }
      // Also mark any already-reclaimed E1 rows of this viewRef as disposed
      if (viewRef) {
        for (const e1 of Object.values(state.e1)) {
          if (e1.viewRef === viewRef) {
            (e1 as { retention: GenerationRetention }).retention = 'disposed';
          }
        }
        for (const e1l of Object.values(state.e1l)) {
          if (e1l.viewRef !== viewRef) continue;
          (e1l as { purged: null | 'committed' | 'private' }).purged = privacy;
          if (e1l.binding === 'active') {
            (e1l as { binding: 'unbound' | 'active' | 'consumed' | 'released' }).binding = 'released';
          } else if (privacy === 'private' && e1l.binding === 'consumed') {
            (e1l as { binding: 'unbound' | 'active' | 'consumed' | 'released' }).binding = 'released';
          }
          if (privacy === 'private') {
            const privProd = own(state.privateProducerByLineage, e1l.lineage);
            if (privProd !== undefined) {
              delete state.privateProducerByLineage[e1l.lineage];
              delete state.privateLineageByProducer[privProd];
            }
            const pubProd = own(state.producerByLineage, e1l.lineage);
            if (pubProd !== undefined) {
              delete state.producerByLineage[e1l.lineage];
              delete state.lineageByProducer[pubProd];
            }
          }
        }
      }

      if (privacy === 'private') {
        delete state.privateViewRegistry[validView];
        delete state.viewRegistry[validView];
        if (viewRef) {
          delete state.privateCanonicalRecords[viewRef];
          for (const [tok, rec] of Object.entries(state.tokens)) {
            if (rec.viewRefs.includes(viewRef)) {
              delete state.tokens[tok];
            }
          }
        }
        for (const [genId, e1] of Object.entries(state.e1)) {
          if (viewRef && e1.viewRef === viewRef) {
            delete state.privateE2[genId];
            delete state.privateE3[genId];
            delete state.e2[genId];
            delete state.e3[genId];
          }
        }
        delete state.views[validView];
      } else {
        delete state.viewRegistry[validView];
        const v = own(state.views, validView);
        if (v) {
          v.generation = null;
          v.metadata = null;
        }
      }

      purgedIds.sort();
      return Object.freeze(purgedIds);
    });
  }

  lifecycleEvidence(
    ctx: QualifiedAuthorityCommitContext,
    generation: string,
  ): Promise<{ readonly e1: GenerationLifecycleEvidence; readonly lineage: GenerationLineageEvidence } | null> {
    const validGen = checkName(generation, 'generation');
    return this.#commit(ctx, [], (state) => {
      const e1 = own(state.e1, validGen);
      if (!e1) return null;
      const lineage = own(state.e1l, e1.lineage);
      if (!lineage) return null;
      return Object.freeze({ e1: Object.freeze({ ...e1 }), lineage: Object.freeze({ ...lineage }) });
    });
  }

  // ---- LeasedSnapshotBackendPort (v1 & v2) ----

  #acquirePinV1(ctx: QualifiedAuthorityReadContext, views: readonly string[], ttlMs: number): Promise<GenerationPin> {
    const scopeKey = this.#scopeKey(ctx.moduleId, ctx.storeIncarnation, ctx.scope);
    const incKey = this.#incarnationKey(ctx.moduleId, ctx.storeIncarnation);
    return this.#serializeScope(scopeKey, async () => {
      const validViews = views.map((v) => checkName(v, 'view'));
      await ctx.assertReadAuthority(validViews);
      if (this.readAuthorityHook) this.readAuthorityHook(validViews);
      this.#checkBarriers(validViews);
      const descriptor = this.#resolveDescriptor(incKey, ctx.descriptor);
      const working = structuredClone(this.scopes.get(scopeKey) ?? emptyScopeState());
      const generations: Record<string, string | null> = {};
      const generationsByRef: Record<string, string | null> = {};
      for (const valid of validViews) {
        const reg = this.#ensureViewRegistry(working, valid, descriptor);
        const gen = this.#viewOf(working, valid).generation;
        generations[valid] = gen;
        generationsByRef[reg.viewRef] = gen;
      }
      const id = issue('pin');
      const expiresAt = new Date(this.#kernelNowMs(ctx) + ttlMs).toISOString();
      working.pins[id] = {
        pin: id,
        profile: 'leased-snapshots-v1',
        moduleId: ctx.moduleId,
        scope: { ...ctx.scope },
        storeIncarnation: ctx.storeIncarnation,
        generationsByRef,
        issuedAt: ctx.kernelClock(),
        expiresAt,
        released: false,
      };
      this.scopes.set(scopeKey, working);
      return Object.freeze({ pin: id, generations: Object.freeze({ ...generations }), expiresAt });
    });
  }

  #readPinnedV1(ctx: QualifiedAuthorityReadContext, pin: GenerationPin, view: string, key: string): Promise<string | null> {
    const scopeKey = this.#scopeKey(ctx.moduleId, ctx.storeIncarnation, ctx.scope);
    return this.#serializeScope(scopeKey, async () => {
      await ctx.assertReadAuthority([view]);
      if (this.readAuthorityHook) this.readAuthorityHook([view]);
      this.#checkBarriers([view]);
      const state = this.scopes.get(scopeKey) ?? emptyScopeState();
      const pinId = checkName(pin?.pin, 'pin');
      const row = own(state.pins, pinId);
      // v1 resolves only v1 rows (including legacy rows without `profile`, R6-N06)
      if (!row || (row.profile !== undefined && row.profile !== 'leased-snapshots-v1')) {
        throw new StorageNotFoundError('unknown pin');
      }
      const released = row.released === true;
      const expired = this.#kernelNowMs(ctx) >= Date.parse(row.expiresAt);
      if (released || expired) {
        throw new StorageDeniedError(released ? 'pin released' : 'pin expired', released ? 'released' : 'expired');
      }
      const genId = this.#resolvePinnedGeneration(state, row, pin, view);
      if (genId === null) return null;
      const content = own(state.generations, genId)?.content;
      if (!content) throw new StorageDeniedError('pinned generation is not retained', 'not-retained');
      return own(content, key) ?? null;
    });
  }

  #releasePinV1(ctx: QualifiedAuthorityReadContext, pin: GenerationPin): Promise<void> {
    const scopeKey = this.#scopeKey(ctx.moduleId, ctx.storeIncarnation, ctx.scope);
    return this.#serializeScope(scopeKey, async () => {
      await ctx.assertReadAuthority([]);
      if (this.readAuthorityHook) this.readAuthorityHook([]);
      const working = structuredClone(this.scopes.get(scopeKey) ?? emptyScopeState());
      const pinId = checkName(pin?.pin, 'pin');
      const row = own(working.pins, pinId);
      if (!row || (row.profile !== undefined && row.profile !== 'leased-snapshots-v1')) {
        throw new StorageNotFoundError('unknown pin');
      }
      row.released = true;
      this.scopes.set(scopeKey, working);
    });
  }

  #acquirePinV2(
    ctx: QualifiedAuthorityReadContext,
    views: readonly string[],
    ttlMs: number,
    options: PinAcquisitionOptionsV2,
  ): Promise<GenerationPinV2> {
    const normalizedViews = [...new Set(views.map((v) => checkName(v, 'view')))].sort(cmp);
    const scopeKey = this.#scopeKey(ctx.moduleId, ctx.storeIncarnation, ctx.scope);
    const incKey = this.#incarnationKey(ctx.moduleId, ctx.storeIncarnation);
    return this.#serializeScope(scopeKey, async () => {
      await ctx.assertReadAuthority(normalizedViews);
      if (this.readAuthorityHook) this.readAuthorityHook(normalizedViews);
      this.#checkBarriers(normalizedViews);

      const policy = this.leasePolicyV2!;
      const descriptor = this.#resolveDescriptor(incKey, ctx.descriptor);
      const nowMs = this.#backendNowMs(ctx);
      const nowIso = new Date(nowMs).toISOString();
      const working = structuredClone(this.scopes.get(scopeKey) ?? emptyScopeState());

      let generations: Record<string, string | null>;
      let generationsByRef: Record<string, string | null>;
      let nullAtZero: Record<string, boolean>;
      let nullAtZeroByRef: Record<string, boolean>;
      let viewRefs: string[];
      let authorityBinding: unknown = undefined;

      if (options.reopenBoundary !== undefined) {
        const tokStr = options.reopenBoundary?.token;
        if (typeof tokStr !== 'string' || tokStr.length === 0) throw new StorageDeniedError('Denied');
        const rec = own(working.tokens, tokStr);
        if (!rec) throw new StorageDeniedError('Denied');
        if (
          rec.moduleId !== ctx.moduleId ||
          rec.storeIncarnation !== ctx.storeIncarnation ||
          rec.scope.tenantId !== ctx.scope.tenantId ||
          rec.scope.workspaceId !== ctx.scope.workspaceId
        ) {
          throw new StorageDeniedError('Denied');
        }
        if (nowMs >= rec.horizonMs) throw new StorageDeniedError('Denied');
        if (rec.viewRefs.length !== normalizedViews.length) {
          throw new StorageDeniedError('Denied');
        }

        const reconstructedGenerations: Record<string, string | null> = {};
        const reconstructedNullAtZero: Record<string, boolean> = {};
        for (let i = 0; i < normalizedViews.length; i++) {
          const v = normalizedViews[i]!;
          const vRef = rec.viewRefs[i]!;
          const reg = this.#registryOf(working, v);
          if (reg && reg.viewRef !== vRef) throw new StorageDeniedError('Denied');
          reconstructedGenerations[v] = rec.generationsByRef[vRef] ?? null;
          reconstructedNullAtZero[v] = rec.nullAtZeroByRef[vRef] === true;
        }

        // Verify HMAC integrity (binds unique tokenId, lifetime, authorityBinding, and exact normalized view set)
        const expectedSig = this.#signToken(
          canonicalJcs({
            authorityBinding: rec.authorityBinding,
            expiresAtMs: rec.expiresAtMs,
            generations: reconstructedGenerations,
            horizonMs: rec.horizonMs,
            issuedAt: rec.issuedAt,
            moduleId: rec.moduleId,
            nullAtZero: reconstructedNullAtZero,
            scope: rec.scope,
            storeIncarnation: rec.storeIncarnation,
            tokenId: rec.tokenId,
            views: normalizedViews,
          }),
        );
        if (expectedSig !== rec.token) throw new StorageDeniedError('Denied');
        await ctx.assertReadAuthority(normalizedViews, rec.authorityBinding);
        if (this.readAuthorityHook) this.readAuthorityHook(normalizedViews, rec.authorityBinding);
        this.#checkBarriers(normalizedViews);

        // Verify every vector entry was originally published in that view (or authenticated historical null at pointerVersion === 0)
        for (let i = 0; i < normalizedViews.length; i++) {
          const v = normalizedViews[i]!;
          const vRef = rec.viewRefs[i]!;
          const genId = reconstructedGenerations[v];
          if (genId === null) {
            if (!reconstructedNullAtZero[v]) throw new StorageDeniedError('Denied');
          } else if (typeof genId === 'string') {
            const e1 = own(working.e1, genId);
            if (!e1 || (e1.state !== 'published' && e1.state !== 'superseded') || e1.viewRef !== vRef) {
              throw new StorageDeniedError('Denied');
            }
          } else {
            throw new StorageDeniedError('Denied');
          }
        }

        // Now check retention atomically (after all authorization & authenticity checks!)
        for (const v of normalizedViews) {
          const genId = reconstructedGenerations[v];
          if (genId === null || genId === undefined) continue;
          const e1 = own(working.e1, genId);
          if (e1?.retention === 'reclaimed' || e1?.retention === 'disposed') {
            throw new StorageDeniedError('pinned generation is not retained', 'not-retained');
          }
          const payload = own(working.generations, genId);
          if (!payload || payload.corrupted || !payload.content) {
            throw new Error(`storage integrity error: retained generation ${genId} payload missing`);
          }
        }

        generations = reconstructedGenerations;
        generationsByRef = { ...rec.generationsByRef };
        nullAtZero = reconstructedNullAtZero;
        nullAtZeroByRef = { ...rec.nullAtZeroByRef };
        viewRefs = [...rec.viewRefs];
        authorityBinding = rec.authorityBinding !== undefined ? structuredClone(rec.authorityBinding) : undefined;
      } else {
        generations = {};
        generationsByRef = {};
        nullAtZero = {};
        nullAtZeroByRef = {};
        viewRefs = [];
        authorityBinding = ctx.authorityBinding !== undefined ? structuredClone(ctx.authorityBinding) : undefined;
        for (const v of normalizedViews) {
          const viewRow = this.#viewOf(working, v);
          const reg = this.#ensureViewRegistry(working, v, descriptor);
          viewRefs.push(reg.viewRef);
          generations[v] = viewRow.generation;
          generationsByRef[reg.viewRef] = viewRow.generation;
          if (viewRow.generation === null) {
            const atZero = viewRow.version === 0;
            nullAtZero[v] = atZero;
            nullAtZeroByRef[reg.viewRef] = atZero;
          } else {
            nullAtZero[v] = false;
            nullAtZeroByRef[reg.viewRef] = false;
            const e1 = own(working.e1, viewRow.generation);
            if (e1?.retention === 'reclaimed' || e1?.retention === 'disposed') {
              throw new StorageDeniedError('pinned generation is not retained', 'not-retained');
            }
            const payload = own(working.generations, viewRow.generation);
            if (!payload || payload.corrupted || !payload.content) {
              throw new Error(`storage integrity error: retained generation ${viewRow.generation} payload missing`);
            }
          }
        }
      }

      const expiresAtMs = nowMs + ttlMs;
      const expiresAt = new Date(expiresAtMs).toISOString();
      const horizonMs = expiresAtMs + policy.pinMetadataRetentionMs;
      const tokenId = issue('tok');
      const tokenValue = this.#signToken(
        canonicalJcs({
          authorityBinding,
          expiresAtMs,
          generations,
          horizonMs,
          issuedAt: nowIso,
          moduleId: ctx.moduleId,
          nullAtZero,
          scope: ctx.scope,
          storeIncarnation: ctx.storeIncarnation,
          tokenId,
          views: normalizedViews,
        }),
      );
      const pinId = issue('pin');

      working.tokens[tokenValue] = {
        token: tokenValue,
        tokenId,
        moduleId: ctx.moduleId,
        scope: { ...ctx.scope },
        storeIncarnation: ctx.storeIncarnation,
        viewRefs,
        authorityBinding,
        generationsByRef,
        nullAtZeroByRef,
        issuedAt: nowIso,
        expiresAtMs,
        horizonMs,
      };
      working.pins[pinId] = {
        pin: pinId,
        profile: 'leased-snapshots-v2',
        moduleId: ctx.moduleId,
        scope: { ...ctx.scope },
        storeIncarnation: ctx.storeIncarnation,
        authorityBinding,
        generationsByRef: { ...generationsByRef },
        token: tokenValue,
        issuedAt: nowIso,
        expiresAt,
        expiresAtMs,
        releasedAt: null,
      };
      this.scopes.set(scopeKey, working);

      return Object.freeze({
        profile: 'leased-snapshots-v2' as const,
        pin: pinId,
        storeIncarnation: ctx.storeIncarnation,
        generations: Object.freeze({ ...generations }),
        expiresAt,
        boundaryToken: Object.freeze({ token: tokenValue }),
      });
    });
  }

  #authenticV2Pin(state: ScopeStoreState, ctx: QualifiedAuthorityReadContext, pin: GenerationPinV2): StoredPinRow | null {
    if (!pin || typeof pin !== 'object' || pin.profile !== 'leased-snapshots-v2') return null;
    if (typeof pin.pin !== 'string' || pin.pin.length === 0 || pin.pin === '__proto__') return null;
    if (pin.storeIncarnation !== ctx.storeIncarnation) return null;
    const row = own(state.pins, pin.pin);
    if (!row || row.profile !== 'leased-snapshots-v2') return null;
    if (
      row.moduleId !== ctx.moduleId ||
      row.storeIncarnation !== ctx.storeIncarnation ||
      row.scope?.tenantId !== ctx.scope.tenantId ||
      row.scope?.workspaceId !== ctx.scope.workspaceId
    ) {
      return null;
    }
    const policy = this.leasePolicyV2;
    if (!policy || row.expiresAtMs === undefined) return null;
    const nowMs = this.#backendNowMs(ctx);
    if (nowMs >= row.expiresAtMs + policy.pinMetadataRetentionMs) return null;
    return row;
  }

  #readPinnedV2(ctx: QualifiedAuthorityReadContext, pin: GenerationPinV2, view: string, key: string): Promise<string | null> {
    const scopeKey = this.#scopeKey(ctx.moduleId, ctx.storeIncarnation, ctx.scope);
    return this.#serializeScope(scopeKey, async () => {
      // §8.3 (d)-(e) & Table 15-B exact order:
      await ctx.assertReadAuthority([view]);
      if (this.readAuthorityHook) this.readAuthorityHook([view]);
      this.#checkBarriers([view]);

      const state = this.scopes.get(scopeKey) ?? emptyScopeState();
      const row = this.#authenticV2Pin(state, ctx, pin);
      if (!row) throw new StorageDeniedError('Denied');

      const pinnedViews = [...new Set([...this.#pinnedViewsForRow(state, row), view])];
      await ctx.assertReadAuthority(pinnedViews, row.authorityBinding);
      if (this.readAuthorityHook) this.readAuthorityHook(pinnedViews, row.authorityBinding);
      this.#checkBarriers(pinnedViews);

      if (row.releasedAt !== null && row.releasedAt !== undefined) {
        throw new StorageDeniedError('pin released', 'released');
      }
      const nowMs = this.#backendNowMs(ctx);
      if (nowMs >= row.expiresAtMs!) {
        throw new StorageDeniedError('pin expired', 'expired');
      }
      const genId = this.#resolvePinnedGeneration(state, row, pin, view);
      if (genId === null) return null;
      const evidence = own(state.e1, genId);
      if (evidence?.retention === 'reclaimed' || evidence?.retention === 'disposed') {
        throw new StorageDeniedError('pinned generation is not retained', 'not-retained');
      }
      const payload = own(state.generations, genId);
      if (!payload || payload.corrupted || !payload.content) {
        throw new Error(`storage integrity error: retained generation ${genId} payload missing`);
      }
      return own(payload.content, key) ?? null;
    });
  }

  #releasePinV2(ctx: QualifiedAuthorityReadContext, pin: GenerationPinV2): Promise<void> {
    const scopeKey = this.#scopeKey(ctx.moduleId, ctx.storeIncarnation, ctx.scope);
    return this.#serializeScope(scopeKey, async () => {
      await ctx.assertReadAuthority([]);
      if (this.readAuthorityHook) this.readAuthorityHook([]);
      const working = structuredClone(this.scopes.get(scopeKey) ?? emptyScopeState());
      const row = this.#authenticV2Pin(working, ctx, pin);
      if (!row) throw new StorageDeniedError('Denied');
      const pinnedViews = this.#pinnedViewsForRow(working, row);
      await ctx.assertReadAuthority(pinnedViews, row.authorityBinding);
      if (this.readAuthorityHook) this.readAuthorityHook(pinnedViews, row.authorityBinding);
      this.#checkBarriers(pinnedViews);
      if (row.releasedAt === null || row.releasedAt === undefined) {
        row.releasedAt = new Date(this.#backendNowMs(ctx)).toISOString();
      }
      this.scopes.set(scopeKey, working);
    });
  }
}
