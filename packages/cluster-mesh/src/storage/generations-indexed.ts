// K5b-2 indexed generation runtime & leased-snapshots v1/v2 ports
// (SPEC_L3A v4.2 §§8.3, 12.2 Rules 1-9, §15). Wraps GenerationBackendPort
// and LeasedSnapshotBackendPort behind qualified authority, fencing,
// composition-registered descriptor validation and exact-claim negotiation.
// Legacy GenerationRuntime in src/storage/generations.ts stays untouched.

import { validateLiveIdentityTriangle, type ScopeGrant } from './authority.js';
import type { GenerationBackendPort, LeasedSnapshotsV2Policy } from './backend.js';
import {
  MAX_REBASE_LINEAGE_STEPS,
  validateWriterFence,
  type GenerationBeginOptions,
  type GenerationDependencyTarget,
  type GenerationMaintenanceAuthority,
  type GenerationPinV2,
  type GenerationRebaseExecution,
  type GenerationRebaseOptions,
  type GenerationRebaseResult,
  type GenerationsPort,
  type GenerationStageInput,
  type GenerationWriteCredentials,
  type LeasedSnapshotsV1Port,
  type LeasedSnapshotsV2Port,
  type PinAcquisitionOptionsV2,
  type QualifiedAuthorityCommitContext,
  type QualifiedAuthorityReadContext,
  type RebaseBackendMaxima,
  type StorageScope,
  type WriterFence,
} from './contracts.js';
import type { GenerationDescriptorConfig } from './descriptor.js';
import {
  StorageCapacityExceededError,
  StorageDeniedError,
  StorageInvalidCommandError,
} from './errors.js';
import type { GenerationHandle, GenerationPin, GenerationReceipt, GenerationState } from './generations.js';
import {
  GENERATION_FAMILY_CATALOGUE,
  matchesGenerationClaim,
  type GenerationFamilyClaim,
  type ProfileClaim,
} from './profiles.js';

const MAX_V2_PIN_TTL_MS = 604_800_000; // 7 days
const MAX_V2_METADATA_RETENTION_MS = 2_592_000_000; // 30 days
const FRONTIER_COUNTER_RE = /^(0|[1-9][0-9]*)$/;

const REBASE_MAXIMA_KEYS: readonly (keyof RebaseBackendMaxima)[] = Object.freeze([
  'maxInputBytes',
  'maxKeyBytes',
  'maxDependencyEdges',
  'maxExaminedRows',
  'maxExaminedBytes',
  'maxComparisonBytes',
  'maxOutputBytes',
  'maxTransactionDurationMs',
]);

export const isValidLeasePolicyV2 = (policy: unknown): policy is LeasedSnapshotsV2Policy => {
  if (typeof policy !== 'object' || policy === null) return false;
  const p = policy as Record<string, unknown>;
  const ttl = p['maxPinTtlMs'];
  const ret = p['pinMetadataRetentionMs'];
  return (
    typeof ttl === 'number' &&
    Number.isSafeInteger(ttl) &&
    ttl > 0 &&
    ttl <= MAX_V2_PIN_TTL_MS &&
    typeof ret === 'number' &&
    Number.isSafeInteger(ret) &&
    ret >= ttl &&
    ret <= MAX_V2_METADATA_RETENTION_MS
  );
};

/** Claims advertised over an indexed GenerationBackendPort: only backend-declared
 * claims that match GENERATION_FAMILY_CATALOGUE exactly (Rule 7.2 & 9.2). */
export const indexedGenerationClaims = (backend: GenerationBackendPort | undefined): readonly ProfileClaim[] => {
  if (!backend) return Object.freeze([]);
  const claims: ProfileClaim[] = [];
  for (const declared of backend.claims) {
    const match = GENERATION_FAMILY_CATALOGUE.find((cat) => matchesGenerationClaim(declared, cat));
    if (!match) continue;
    if (match.profile === 'leased-snapshots-v1' && !backend.leases) continue;
    if (match.profile === 'leased-snapshots-v2' && (!backend.leases || !isValidLeasePolicyV2(backend.leasePolicyV2))) continue;
    if (claims.some((c) => c.profile === match.profile)) continue;
    claims.push(Object.freeze({ profile: match.profile, version: match.version, digest: match.digest }));
  }
  return Object.freeze(claims);
};

export interface IndexedGenerationAccess {
  readonly moduleId: string;
  readonly scope: StorageScope;
  readonly storeIncarnation: string;
  readonly grant: ScopeGrant<unknown>;
  readonly clock: () => string;
  readonly descriptor: GenerationDescriptorConfig | null;
  readonly descriptorDigest: string | null;
  readonly fencing: 'required' | 'none';
  readonly maintenance?: GenerationMaintenanceAuthority;
  require(operation: 'read' | 'write' | 'publish' | 'maintain'): void;
  readonly isViewAccessible?: (view: string) => boolean;
  readonly assertFence?: (fence: WriterFence) => void;
}

const cmpCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const canonicalJcs = (value: unknown): string => {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJcs(v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort(cmpCodeUnit);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJcs(obj[k])}`).join(',')}}`;
};

const deepFreeze = (value: unknown, seen: WeakSet<object> = new WeakSet()): void => {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
  if (seen.has(value)) return;
  seen.add(value);
  for (const entry of Object.values(value)) deepFreeze(entry, seen);
  Object.freeze(value);
};

/**
 * A binding nobody can re-encode faithfully cannot prove drift: Date, Map and
 * class instances all canonicalise to '{}', so two different values compare
 * equal. Reject them where the snapshot is taken (§8.3 (d)/(f)) instead.
 */
const assertBindableAuthority = (value: unknown, path: string, ancestors: Set<object>): void => {
  if (value === undefined || value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new StorageDeniedError(`module authority ${path} is not JSON-serializable`);
    return;
  }
  if (typeof value !== 'object') throw new StorageDeniedError(`module authority ${path} is not JSON-serializable`);
  if (ancestors.has(value)) throw new StorageDeniedError(`module authority ${path} is cyclic`);
  const isArray = Array.isArray(value);
  const proto = Object.getPrototypeOf(value);
  if (!isArray && proto !== Object.prototype && proto !== null) {
    throw new StorageDeniedError(`module authority ${path} is not JSON-serializable`);
  }
  ancestors.add(value);
  if (isArray) {
    (value as readonly unknown[]).forEach((entry, index) => assertBindableAuthority(entry, `${path}[${index}]`, ancestors));
  } else {
    for (const [key, entry] of Object.entries(value)) assertBindableAuthority(entry, `${path}.${key}`, ancestors);
  }
  ancestors.delete(value);
};

const extractAuthorityBinding = (grant: ScopeGrant<unknown>): Readonly<Record<string, unknown>> => {
  assertBindableAuthority(grant.moduleAuthority, 'moduleAuthority', new Set());
  const binding = {
    issuer: grant.issuer,
    authorityRevision: grant.authorityRevision,
    policyRevision: grant.policyRevision,
    moduleAuthority: grant.moduleAuthority === undefined ? null : structuredClone(grant.moduleAuthority),
  };
  deepFreeze(binding);
  return binding;
};

const authorityBindings = new WeakMap<IndexedGenerationAccess, Readonly<Record<string, unknown>>>();

/** One snapshot per access: the binding is immutable for the life of a bound port,
 * so rebuilding it on every read only re-paid the clone and re-ran the freeze. */
const authorityBindingFor = (access: IndexedGenerationAccess): Readonly<Record<string, unknown>> => {
  const cached = authorityBindings.get(access);
  if (cached !== undefined) return cached;
  const snapshot = extractAuthorityBinding(access.grant);
  authorityBindings.set(access, snapshot);
  return snapshot;
};

const assertModuleAuthorityForViews = (grant: ScopeGrant<unknown>, views: readonly string[]): void => {
  const ma = grant.moduleAuthority;
  if (typeof ma !== 'object' || ma === null) return;
  const rec = ma as Record<string, unknown>;
  if ('declarationId' in rec || 'cloneId' in rec || 'worktreeId' in rec) {
    const valid = validateLiveIdentityTriangle(rec);
    if (!valid.ok) throw new StorageDeniedError(valid.errors.join('; '));
  }
  const allowed = Array.isArray(rec['allowedViews'])
    ? (rec['allowedViews'] as readonly unknown[])
    : Array.isArray(rec['views'])
      ? (rec['views'] as readonly unknown[])
      : null;
  if (allowed !== null) {
    for (const view of views) {
      if (!allowed.includes(view)) {
        throw new StorageDeniedError('view not authorized by grant');
      }
    }
  }
};

const snapshotHasBarrier = (snapshot: unknown, view: string | undefined): boolean => {
  if (snapshot === undefined || snapshot === null) return false;
  if (typeof snapshot === 'boolean') return snapshot;
  if (snapshot instanceof Set) return view !== undefined && snapshot.has(view);
  if (snapshot instanceof Map) return view !== undefined && snapshot.has(view);
  if (Array.isArray(snapshot)) return view !== undefined && snapshot.includes(view);
  if (typeof snapshot === 'function') return view !== undefined && Boolean((snapshot as (v: string) => unknown)(view));
  if (typeof snapshot === 'object') {
    const rec = snapshot as Record<string, unknown>;
    if (typeof rec['hasBarrier'] === 'function' && view !== undefined) {
      return Boolean((rec['hasBarrier'] as (v: string) => unknown)(view));
    }
    if (typeof rec['isBlocked'] === 'function' && view !== undefined) {
      return Boolean((rec['isBlocked'] as (v: string) => unknown)(view));
    }
    if ('barriers' in rec && snapshotHasBarrier(rec['barriers'], view)) return true;
    if ('activeBarriers' in rec && snapshotHasBarrier(rec['activeBarriers'], view)) return true;
    if ('views' in rec && snapshotHasBarrier(rec['views'], view)) return true;
    if (view !== undefined && Object.hasOwn(rec, view) && Boolean(rec[view])) return true;
  }
  return false;
};

const assertViewsAccessible = (
  access: IndexedGenerationAccess,
  views: readonly string[],
  txBarrierSnapshot?: unknown,
): void => {
  assertModuleAuthorityForViews(access.grant, views);
  for (const view of views) {
    if (access.isViewAccessible && !access.isViewAccessible(view)) {
      throw new StorageDeniedError('visibility barrier active');
    }
    if (txBarrierSnapshot !== undefined && snapshotHasBarrier(txBarrierSnapshot, view)) {
      throw new StorageDeniedError('visibility barrier active');
    }
  }
  if (views.length === 0 && txBarrierSnapshot === true) {
    throw new StorageDeniedError('visibility barrier active');
  }
};

// A fence authority answers "is this fence still current?" by throwing. A bare
// denial is a staleness claim and is reported with this module's own wording; a
// denial carrying a reason, and any non-denial fault, are the authority's own
// verdict and must surface unchanged rather than be masked as staleness.
const assertCallerFence = (assertFence: (fence: WriterFence) => void, fence: WriterFence): void => {
  try {
    assertFence(fence);
  } catch (error) {
    if (error instanceof StorageDeniedError) {
      if (error.reason !== undefined) throw error;
      throw new StorageDeniedError('stale writer fence');
    }
    throw error;
  }
};

const assertFenceAtGate = async (
  access: IndexedGenerationAccess,
  fence: WriterFence | null,
  requiredOperation: 'write' | 'publish' | 'maintain',
  verifyMaintenanceFreshness: boolean,
): Promise<void> => {
  if (access.fencing !== 'required') return;
  if (fence === null) {
    throw new StorageDeniedError(requiredOperation === 'maintain' ? 'maintenance fence unavailable' : 'writer fence required');
  }
  if (!validateWriterFence(fence).ok) {
    throw new StorageDeniedError(requiredOperation === 'maintain' ? 'invalid maintenance fence' : 'invalid writer fence');
  }
  if (requiredOperation === 'maintain') {
    if (verifyMaintenanceFreshness) {
      if (!access.maintenance) throw new StorageDeniedError('maintenance fence unavailable');
      const current = await access.maintenance.maintenanceFence(access.scope);
      if (current === null || current === undefined) throw new StorageDeniedError('maintenance fence unavailable');
      if (!validateWriterFence(current).ok) throw new StorageDeniedError('invalid maintenance fence');
      if (current.fenceId !== fence.fenceId || current.epoch !== fence.epoch) {
        throw new StorageDeniedError('stale maintenance fence');
      }
    }
    return;
  }
  if (!access.assertFence) throw new StorageDeniedError('writer fence unavailable');
  assertCallerFence(access.assertFence, fence);
};

const checkName = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || value.length === 0 || value === '__proto__') {
    throw new StorageInvalidCommandError(`invalid ${what}`);
  }
  return value;
};

const validateStageInput = (descriptor: GenerationDescriptorConfig | null, input: GenerationStageInput): void => {
  if (typeof input !== 'object' || input === null) {
    throw new StorageInvalidCommandError('stage input must be an object');
  }
  if (!descriptor) {
    if (input.memberships !== undefined || input.relationships !== undefined || input.observationFrontier !== undefined) {
      throw new StorageInvalidCommandError('generation descriptor required');
    }
    for (const [k, v] of Object.entries(input.records ?? {})) {
      checkName(k, 'generation key');
      if (typeof v !== 'string') throw new StorageInvalidCommandError('generation values must be strings');
    }
    for (const [k, v] of Object.entries(input.projections ?? {})) {
      checkName(k, 'generation key');
      if (typeof v !== 'string') throw new StorageInvalidCommandError('generation values must be strings');
    }
    return;
  }

  // Validate observationFrontier (Rule 3.3)
  if (input.observationFrontier !== undefined) {
    if (typeof input.observationFrontier !== 'object' || input.observationFrontier === null || typeof input.observationFrontier.domains !== 'object' || input.observationFrontier.domains === null) {
      throw new StorageInvalidCommandError('invalid observationFrontier');
    }
    const allowedDomains = new Set(descriptor.observationDomains);
    for (const [domain, stamp] of Object.entries(input.observationFrontier.domains)) {
      if (!allowedDomains.has(domain)) {
        throw new StorageInvalidCommandError(`undeclared observation domain: ${domain}`);
      }
      if (typeof stamp !== 'string' || !FRONTIER_COUNTER_RE.test(stamp)) {
        throw new StorageInvalidCommandError(`invalid observation frontier stamp for ${domain}`);
      }
    }
  }

  // Records (Rules 3.3 & 6.1)
  for (const [k, v] of Object.entries(input.records ?? {})) {
    checkName(k, 'generation key');
    const rule = descriptor.recordRules.find((r) => k.startsWith(r.prefix));
    if (!rule) throw new StorageInvalidCommandError(`unclassified generation record key: ${k}`);
    if (v === null) {
      if (rule.mutability !== 'mutable-visibility') {
        throw new StorageInvalidCommandError(`tombstone not authorized for record key: ${k}`);
      }
    } else if (typeof v !== 'string') {
      throw new StorageInvalidCommandError('generation values must be strings or authorized tombstones');
    }
  }

  // Memberships (Rule 3.3)
  for (const [k, v] of Object.entries(input.memberships ?? {})) {
    checkName(k, 'membership key');
    if (typeof v !== 'boolean') throw new StorageInvalidCommandError('membership values must be booleans');
    const mRule = descriptor.membershipRules?.find((r) => k.startsWith(r.prefix));
    const rRule = descriptor.recordRules.find((r) => k.startsWith(r.prefix));
    if (descriptor.membershipRules !== undefined) {
      if (!mRule) throw new StorageInvalidCommandError(`unclassified generation membership key: ${k}`);
      if (v === false && !mRule.allowRemoval) {
        throw new StorageInvalidCommandError(`membership removal not authorized: ${k}`);
      }
    } else {
      if (!rRule) throw new StorageInvalidCommandError(`unclassified generation membership key: ${k}`);
      if (v === false && rRule.mutability !== 'mutable-visibility') {
        throw new StorageInvalidCommandError(`membership removal not authorized: ${k}`);
      }
    }
  }

  // Projections (Rules 3.3 & 6.1)
  for (const [k, v] of Object.entries(input.projections ?? {})) {
    checkName(k, 'projection key');
    const pRule = descriptor.projectionRules?.find((r) => k.startsWith(r.prefix));
    if (!pRule) throw new StorageInvalidCommandError(`unclassified generation projection key: ${k}`);
    if (v === null) {
      if (!descriptor.allowMutableProjectionTombstones || !pRule.allowTombstone) {
        throw new StorageInvalidCommandError(`tombstone not authorized for projection key: ${k}`);
      }
    } else if (typeof v !== 'string') {
      throw new StorageInvalidCommandError('generation projection values must be strings or authorized tombstones');
    }
  }

  // Relationships (Rule 3.3)
  if (input.relationships !== undefined) {
    if (!Array.isArray(input.relationships)) throw new StorageInvalidCommandError('relationships must be an array');
    for (const rel of input.relationships) {
      if (typeof rel !== 'object' || rel === null || (rel.kind !== 'add' && rel.kind !== 'remove')) {
        throw new StorageInvalidCommandError('invalid relationship change');
      }
      checkName(rel.relation, 'relationship relation');
      checkName(rel.from, 'relationship from');
      checkName(rel.to, 'relationship to');
      const relRule = descriptor.relationshipRules?.find((r) => r.relationshipType === rel.relation);
      if (!relRule) throw new StorageInvalidCommandError(`unregistered relationship type: ${rel.relation}`);
      if (rel.kind === 'remove' && relRule.mutability === 'immutable-canonical') {
        throw new StorageInvalidCommandError(`cannot remove immutable relationship: ${rel.relation}`);
      }
    }
  }
};

const resolveRebaseLimits = (
  maxima: Readonly<RebaseBackendMaxima>,
  workBudget: GenerationRebaseExecution['workBudget'],
): Readonly<RebaseBackendMaxima> => {
  const effective: Record<keyof RebaseBackendMaxima, number> = { ...maxima };
  if (workBudget !== undefined) {
    if (typeof workBudget !== 'object' || workBudget === null) {
      throw new StorageInvalidCommandError('invalid rebase workBudget');
    }
    for (const key of Object.keys(workBudget) as (keyof RebaseBackendMaxima)[]) {
      if (!REBASE_MAXIMA_KEYS.includes(key)) {
        throw new StorageInvalidCommandError(`unknown workBudget field: ${String(key)}`);
      }
      const val = workBudget[key];
      if (val === undefined) continue;
      if (typeof val !== 'number' || !Number.isSafeInteger(val) || val <= 0 || val > maxima[key]) {
        throw new StorageInvalidCommandError(`invalid rebase workBudget.${key}`);
      }
      effective[key] = val;
    }
  }
  return Object.freeze(effective);
};

const validateRebaseOptions = (
  options: GenerationRebaseOptions,
  effectiveLimits: Readonly<RebaseBackendMaxima>,
): GenerationRebaseOptions => {
  if (typeof options !== 'object' || options === null) {
    throw new StorageInvalidCommandError('invalid rebase options');
  }
  if (options.maxLineageSteps !== undefined) {
    if (
      typeof options.maxLineageSteps !== 'number' ||
      !Number.isSafeInteger(options.maxLineageSteps) ||
      options.maxLineageSteps < 1 ||
      options.maxLineageSteps > MAX_REBASE_LINEAGE_STEPS
    ) {
      throw new StorageInvalidCommandError('invalid maxLineageSteps');
    }
  }
  if (options.producerGenerationId !== undefined) {
    checkName(options.producerGenerationId, 'producerGenerationId');
  }
  if (options.guardedRecords !== undefined) {
    if (!Array.isArray(options.guardedRecords)) throw new StorageInvalidCommandError('guardedRecords must be an array');
    for (const key of options.guardedRecords) {
      checkName(key, 'guarded record');
      if (Buffer.byteLength(key, 'utf8') > effectiveLimits.maxKeyBytes) {
        throw new StorageCapacityExceededError('guarded record key exceeds maxKeyBytes');
      }
    }
  }
  if (options.coupledGroups !== undefined) {
    if (!Array.isArray(options.coupledGroups)) throw new StorageInvalidCommandError('coupledGroups must be an array');
    for (const group of options.coupledGroups) {
      if (!Array.isArray(group)) throw new StorageInvalidCommandError('coupledGroup must be an array');
      for (const target of group as readonly GenerationDependencyTarget[]) {
        if (
          typeof target !== 'object' ||
          target === null ||
          (target.kind !== 'record' && target.kind !== 'membership' && target.kind !== 'projection')
        ) {
          throw new StorageInvalidCommandError('invalid coupledGroup target');
        }
        checkName(target.key, 'coupledGroup target key');
        if (Buffer.byteLength(target.key, 'utf8') > effectiveLimits.maxKeyBytes) {
          throw new StorageCapacityExceededError('coupledGroup key exceeds maxKeyBytes');
        }
      }
    }
  }
  const inputBytes = Buffer.byteLength(JSON.stringify(options), 'utf8');
  if (inputBytes > effectiveLimits.maxInputBytes) {
    throw new StorageCapacityExceededError('rebase options exceed maxInputBytes');
  }
  return options;
};

const makeReadContext = (access: IndexedGenerationAccess): QualifiedAuthorityReadContext => {
  const bindingSnapshot = authorityBindingFor(access);
  return {
    moduleId: access.moduleId,
    scope: access.scope,
    storeIncarnation: access.storeIncarnation,
    kernelClock: access.clock,
    descriptor: access.descriptor,
    authorityBinding: bindingSnapshot,
    assertReadAuthority: async (requiredViews: readonly string[], authorityBinding?: unknown) => {
      access.require('read');
      assertViewsAccessible(access, requiredViews);
      if (authorityBinding !== undefined) {
        const expected = canonicalJcs(authorityBinding);
        const current = canonicalJcs(bindingSnapshot);
        const currentModuleAuth =
          access.grant.moduleAuthority !== null && access.grant.moduleAuthority !== undefined
            ? canonicalJcs(access.grant.moduleAuthority)
            : null;
        if (current !== expected && (currentModuleAuth === null || currentModuleAuth !== expected)) {
          throw new StorageDeniedError('authority binding mismatch');
        }
      }
    },
  };
};

const makeCommitContext = (
  access: IndexedGenerationAccess,
  requiredOperation: 'write' | 'publish' | 'maintain',
  fence: WriterFence | null,
  targetView?: string,
): QualifiedAuthorityCommitContext => ({
  moduleId: access.moduleId,
  scope: access.scope,
  storeIncarnation: access.storeIncarnation,
  requiredOperation,
  fence,
  descriptorDigest: access.descriptorDigest,
  descriptor: access.descriptor,
  kernelClock: access.clock,
  assertCommitAuthority: async (txBarrierSnapshot?: unknown) => {
    access.require(requiredOperation);
    await assertFenceAtGate(access, fence, requiredOperation, true);
    const views = typeof targetView === 'string' && targetView.length > 0 ? [targetView] : [];
    assertViewsAccessible(access, views, txBarrierSnapshot);
  },
});

export class IndexedGenerationRuntime implements GenerationsPort {
  readonly #backend: GenerationBackendPort;
  readonly #access: IndexedGenerationAccess;

  constructor(backend: GenerationBackendPort, access: IndexedGenerationAccess) {
    this.#backend = backend;
    this.#access = access;
    Object.freeze(this);
  }

  #resolveCallerFence(credentials: GenerationWriteCredentials | undefined): WriterFence | null {
    const fence = credentials?.fence ?? null;
    if (this.#access.fencing === 'required') {
      if (fence === null) throw new StorageDeniedError('writer fence required');
      if (!validateWriterFence(fence).ok) throw new StorageDeniedError('invalid writer fence');
      if (!this.#access.assertFence) throw new StorageDeniedError('writer fence unavailable');
      assertCallerFence(this.#access.assertFence, fence);
    } else if (fence !== null && !validateWriterFence(fence).ok) {
      throw new StorageInvalidCommandError('invalid writer fence');
    }
    return fence;
  }

  #checkEntryView(view: unknown): string | undefined {
    if (typeof view === 'string' && view.length > 0) {
      assertViewsAccessible(this.#access, [view]);
      return view;
    }
    assertViewsAccessible(this.#access, []);
    return undefined;
  }

  async #resolveMaintenanceFence(): Promise<WriterFence | null> {
    if (this.#access.fencing !== 'required') return null;
    if (!this.#access.maintenance) throw new StorageDeniedError('maintenance fence unavailable');
    const fence = await this.#access.maintenance.maintenanceFence(this.#access.scope);
    if (fence === null || fence === undefined) throw new StorageDeniedError('maintenance fence unavailable');
    if (!validateWriterFence(fence).ok) throw new StorageDeniedError('invalid maintenance fence');
    return fence;
  }

  begin(view: string, options?: GenerationBeginOptions, credentials?: GenerationWriteCredentials): Promise<GenerationHandle> {
    try {
      this.#access.require('write');
      const targetView = this.#checkEntryView(view);
      const fence = this.#resolveCallerFence(credentials);
      const ctx = makeCommitContext(this.#access, 'write', fence, targetView);
      return this.#backend.beginGeneration(ctx, view, options ?? {});
    } catch (error) {
      return Promise.reject(error);
    }
  }

  stage(handle: GenerationHandle, input: GenerationStageInput, credentials?: GenerationWriteCredentials): Promise<void> {
    try {
      this.#access.require('write');
      const targetView = this.#checkEntryView(handle?.view);
      const fence = this.#resolveCallerFence(credentials);
      validateStageInput(this.#access.descriptor, input);
      const ctx = makeCommitContext(this.#access, 'write', fence, targetView);
      return this.#backend.stageGeneration(ctx, handle, input);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  sealStep(
    handle: GenerationHandle,
    budget: number,
    credentials?: GenerationWriteCredentials,
  ): Promise<{ readonly state: GenerationState; readonly remaining: number }> {
    // Table A & Rule 1.2: budget rejected BEFORE authority (matches generations.ts:129)
    if (!Number.isSafeInteger(budget) || budget <= 0) {
      return Promise.reject(new StorageInvalidCommandError('invalid seal budget'));
    }
    try {
      this.#access.require('write');
      const targetView = this.#checkEntryView(handle?.view);
      const fence = this.#resolveCallerFence(credentials);
      const ctx = makeCommitContext(this.#access, 'write', fence, targetView);
      return this.#backend.sealGenerationStep(ctx, handle, budget);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  publish(handle: GenerationHandle, input: { readonly metadata: string }, credentials?: GenerationWriteCredentials): Promise<GenerationReceipt> {
    try {
      this.#access.require('publish');
      const targetView = this.#checkEntryView(handle?.view);
      const fence = this.#resolveCallerFence(credentials);
      const ctx = makeCommitContext(this.#access, 'publish', fence, targetView);
      return this.#backend.publishGeneration(ctx, handle, input);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  rebase(
    handle: GenerationHandle,
    options?: GenerationRebaseOptions,
    execution?: GenerationRebaseExecution,
  ): Promise<GenerationRebaseResult> {
    try {
      this.#access.require('write');
      const targetView = this.#checkEntryView(handle?.view);
      const fence = this.#resolveCallerFence(execution);
      const effectiveLimits = resolveRebaseLimits(this.#backend.rebaseMaxima, execution?.workBudget);
      const validOptions = validateRebaseOptions(options ?? {}, effectiveLimits);
      const ctx = makeCommitContext(this.#access, 'write', fence, targetView);
      return this.#backend.rebaseGeneration(ctx, handle, validOptions, effectiveLimits);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  abort(handle: GenerationHandle, credentials?: GenerationWriteCredentials): Promise<void> {
    try {
      this.#access.require('write');
      const targetView = this.#checkEntryView(handle?.view);
      const fence = this.#resolveCallerFence(credentials);
      const ctx = makeCommitContext(this.#access, 'write', fence, targetView);
      return this.#backend.abortGeneration(ctx, handle);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  state(view: string, generation: string): Promise<GenerationState | null> {
    try {
      this.#access.require('read');
      return this.#backend.readGenerationState(makeReadContext(this.#access), view, generation);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  pointer(view: string): Promise<{ readonly generation: string | null; readonly version: number; readonly metadata: string | null }> {
    try {
      this.#access.require('read');
      return this.#backend.readViewPointer(makeReadContext(this.#access), view);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  readRecord(view: string, key: string): Promise<string | null> {
    try {
      this.#access.require('read');
      return this.#backend.readCurrentRecord(makeReadContext(this.#access), view, key);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  readProjection(view: string, key: string): Promise<string | null> {
    try {
      this.#access.require('read');
      return this.#backend.readCurrentProjection(makeReadContext(this.#access), view, key);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  receipt(view: string, generation: string): Promise<GenerationReceipt | null> {
    try {
      this.#access.require('read');
      return this.#backend.readGenerationReceipt(makeReadContext(this.#access), view, generation);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  journal(view: string): Promise<readonly { readonly generation: string; readonly pointerVersion: number; readonly receipt: string }[]> {
    try {
      this.#access.require('read');
      return this.#backend.readGenerationJournal(makeReadContext(this.#access), view);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  async dispose(view: string): Promise<readonly string[]> {
    this.#access.require('maintain');
    const targetView = this.#checkEntryView(view);
    const fence = await this.#resolveMaintenanceFence();
    const ctx = makeCommitContext(this.#access, 'maintain', fence, targetView);
    return this.#backend.reclaimGenerations(ctx, view);
  }
}

export class IndexedLeasedSnapshotsV1Runtime implements LeasedSnapshotsV1Port {
  readonly #backend: GenerationBackendPort;
  readonly #access: IndexedGenerationAccess;

  constructor(backend: GenerationBackendPort, access: IndexedGenerationAccess) {
    this.#backend = backend;
    this.#access = access;
    Object.freeze(this);
  }

  pin(views: readonly string[], ttlMs: number): Promise<GenerationPin> {
    if (!Array.isArray(views) || views.length === 0 || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
      return Promise.reject(new StorageInvalidCommandError('a pin requires views and a positive lifetime'));
    }
    try {
      this.#access.require('read');
      return this.#backend.leases!.acquirePinV1(makeReadContext(this.#access), views, ttlMs);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  readPinned(pin: GenerationPin, view: string, key: string): Promise<string | null> {
    try {
      this.#access.require('read');
      return this.#backend.leases!.readPinnedV1(makeReadContext(this.#access), pin, view, key);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  release(pin: GenerationPin): Promise<void> {
    try {
      this.#access.require('read');
      return this.#backend.leases!.releasePinV1(makeReadContext(this.#access), pin);
    } catch (error) {
      return Promise.reject(error);
    }
  }
}

export class IndexedLeasedSnapshotsV2Runtime implements LeasedSnapshotsV2Port {
  readonly #backend: GenerationBackendPort;
  readonly #access: IndexedGenerationAccess;
  readonly #policy: Readonly<LeasedSnapshotsV2Policy>;

  constructor(backend: GenerationBackendPort, access: IndexedGenerationAccess, policy: Readonly<LeasedSnapshotsV2Policy>) {
    this.#backend = backend;
    this.#access = access;
    this.#policy = policy;
    Object.freeze(this);
  }

  pin(views: readonly string[], ttlMs: number, options?: PinAcquisitionOptionsV2): Promise<GenerationPinV2> {
    if (!Array.isArray(views) || views.length === 0 || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
      return Promise.reject(new StorageInvalidCommandError('a pin requires views and a positive lifetime'));
    }
    if (ttlMs > this.#policy.maxPinTtlMs) {
      return Promise.reject(new StorageInvalidCommandError('pin lifetime exceeds the profile ceiling'));
    }
    try {
      this.#access.require('read');
      return this.#backend.leases!.acquirePinV2(makeReadContext(this.#access), views, ttlMs, options ?? {});
    } catch (error) {
      return Promise.reject(error);
    }
  }

  readPinned(pin: GenerationPinV2, view: string, key: string): Promise<string | null> {
    try {
      this.#access.require('read');
      return this.#backend.leases!.readPinnedV2(makeReadContext(this.#access), pin, view, key);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  release(pin: GenerationPinV2): Promise<void> {
    try {
      this.#access.require('read');
      return this.#backend.leases!.releasePinV2(makeReadContext(this.#access), pin);
    } catch (error) {
      return Promise.reject(error);
    }
  }
}

Object.freeze(IndexedGenerationRuntime.prototype);
Object.freeze(IndexedLeasedSnapshotsV1Runtime.prototype);
Object.freeze(IndexedLeasedSnapshotsV2Runtime.prototype);
