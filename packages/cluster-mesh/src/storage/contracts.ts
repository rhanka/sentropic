// K1 shared contract primitives (L3a v4.1 frozen §2.3, §4.1). Data-pure: no I/O,
// no clock, no crypto. All validators are total functions.
// E1 additive: exact-u64 consumed paths are opt-in; legacy decimal
// counters stay safe-integer only and keep their frozen behavior.

import {
  compareU64Counter,
  isPositiveU64Counter,
  isU64Counter,
  maxU64Counter,
  nextU64Counter,
  parsePositiveU64Counter,
  parseU64Counter,
  type U64Counter,
} from './u64.js';
import type { RelationshipChange } from './atomic.js';
import type { GenerationDescriptorConfig } from './descriptor.js';
import type { GenerationBase, GenerationHandle, GenerationPin, GenerationReceipt, GenerationState } from './generations.js';
import type { GenerationFamilyClaim } from './profiles.js';

export interface ValidationResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

export const okResult = (): ValidationResult => ({ ok: true, errors: [] });

export const errResult = (...errors: readonly string[]): ValidationResult => ({
  ok: false,
  errors,
});

export const STORAGE_MODULE_IDS = ['comments', 'engram-live', 'engram-memory', 'session-db'] as const;
export type StorageModuleId = (typeof STORAGE_MODULE_IDS)[number];

export const isStorageModuleId = (value: unknown): value is StorageModuleId =>
  typeof value === 'string' && (STORAGE_MODULE_IDS as readonly string[]).includes(value);

export interface StorageScope {
  readonly tenantId: string;
  readonly workspaceId: string;
}

const MAX_ID_LENGTH = 256;

const isSafeId = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= MAX_ID_LENGTH &&
  !value.includes('\0');

export const validateStorageScope = (scope: unknown): ValidationResult => {
  if (typeof scope !== 'object' || scope === null) return errResult('scope must be an object');
  const candidate = scope as Record<string, unknown>;
  if (!isSafeId(candidate['tenantId'])) return errResult('scope.tenantId must be a non-empty id');
  if (!isSafeId(candidate['workspaceId'])) return errResult('scope.workspaceId must be a non-empty id');
  return okResult();
};

export const encodeCompoundKey = (parts: readonly string[]): string => JSON.stringify(parts);

export const decodeCompoundKey = (key: unknown): readonly string[] | null => {
  if (typeof key !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(key);
    if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string')) return null;
    return parsed as readonly string[];
  } catch {
    return null;
  }
};

export const STORAGE_OPERATIONS = ['read', 'write', 'publish', 'maintain'] as const;
export type StorageOperation = (typeof STORAGE_OPERATIONS)[number];

export const isStorageOperation = (value: unknown): value is StorageOperation =>
  typeof value === 'string' && (STORAGE_OPERATIONS as readonly string[]).includes(value);

export type GrantLifetime =
  | { readonly kind: 'invocation'; readonly invocationId: string }
  | { readonly kind: 'lease'; readonly expiresAt: string };

export const validateGrantLifetime = (lifetime: unknown, nowIso?: string): ValidationResult => {
  if (typeof lifetime !== 'object' || lifetime === null) return errResult('lifetime must be an object');
  const candidate = lifetime as Record<string, unknown>;
  if (candidate['kind'] === 'invocation') {
    if (!isSafeId(candidate['invocationId'])) return errResult('invocation lifetime requires an invocationId');
    return okResult();
  }
  if (candidate['kind'] === 'lease') {
    if (!isIsoDateString(candidate['expiresAt'])) return errResult('lease lifetime requires an ISO expiresAt');
    if (nowIso !== undefined) {
      if (!isIsoDateString(nowIso)) return errResult('now must be an ISO date string');
      if (Date.parse(candidate['expiresAt'] as string) <= Date.parse(nowIso)) return errResult('lease is expired');
    }
    return okResult();
  }
  return errResult('lifetime.kind must be invocation or lease');
};

export interface EncodedValue {
  readonly format: 'utf8' | 'base64';
  readonly data: string;
}

export const validateEncodedValue = (value: unknown): ValidationResult => {
  if (typeof value !== 'object' || value === null) return errResult('encoded value must be an object');
  const candidate = value as Record<string, unknown>;
  if (candidate['format'] !== 'utf8' && candidate['format'] !== 'base64') {
    return errResult('encoded value format must be utf8 or base64');
  }
  if (typeof candidate['data'] !== 'string') return errResult('encoded value data must be a string');
  return okResult();
};

export type DecimalCounter = string;

export const DECIMAL_COUNTER_RE = /^(0|[1-9][0-9]*)$/;
export const ZERO_COUNTER: DecimalCounter = '0';

export const isDecimalCounter = (value: unknown): value is DecimalCounter =>
  typeof value === 'string' && DECIMAL_COUNTER_RE.test(value) && Number.isSafeInteger(Number(value));

export const parseDecimalCounter = (value: unknown): number | null => {
  if (!isDecimalCounter(value)) return null;
  return Number(value);
};

export const incrementDecimalCounter = (value: DecimalCounter): DecimalCounter | null => {
  const parsed = parseDecimalCounter(value);
  if (parsed === null || !Number.isSafeInteger(parsed + 1)) return null;
  return String(parsed + 1);
};

// E1 opt-in consumed counter/version: exact u64 transport for durable
// counters and versions that must cross 2^53/2^63. Legacy DecimalCounter
// behavior above stays frozen and safe-integer only.
export type ConsumedCounter = U64Counter;
export type ConsumedVersion = U64Counter;

export const MAX_CONSUMED_COUNTER: ConsumedCounter = '18446744073709551615';

export const isConsumedCounter = (value: unknown): value is ConsumedCounter => isU64Counter(value);

export const parseConsumedCounter = (value: unknown): bigint | null => parseU64Counter(value);

export const isConsumedVersion = (value: unknown): value is ConsumedVersion => isU64Counter(value);

export const parseConsumedVersion = (value: unknown): bigint | null => parseU64Counter(value);

export const compareConsumedCounter = (left: string, right: string): -1 | 0 | 1 => compareU64Counter(left, right);

export const nextConsumedCounter = (value: string): ConsumedCounter | undefined => nextU64Counter(value);

export const maxConsumedCounter = (): ConsumedCounter => maxU64Counter();

export { compareU64Counter, isPositiveU64Counter, isU64Counter, maxU64Counter, nextU64Counter, parsePositiveU64Counter, parseU64Counter };
export type { U64Counter };

export const isSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value);

export const isPositiveSafeInteger = (value: unknown): value is number =>
  isSafeInteger(value) && value > 0;

export const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;

export const isIsoDateString = (value: unknown): value is string =>
  typeof value === 'string' && ISO_DATE_RE.test(value) && !Number.isNaN(Date.parse(value));

export const isHexDigest = (value: unknown, bytes = 32): value is string =>
  typeof value === 'string' && new RegExp(`^[a-f0-9]{${bytes * 2}}$`).test(value);

export interface WorkLimits {
  readonly maxRecords: number;
  readonly maxAppends: number;
  readonly maxEncodedBytes: number;
}

export const DEFAULT_WORK_LIMITS: WorkLimits = { maxRecords: 128, maxAppends: 128, maxEncodedBytes: 524288 };

export const validateWorkLimits = (limits: unknown): ValidationResult => {
  if (typeof limits !== 'object' || limits === null) return errResult('work limits must be an object');
  const candidate = limits as Record<string, unknown>;
  if (!isPositiveSafeInteger(candidate['maxRecords'])) return errResult('maxRecords must be positive');
  if (!isPositiveSafeInteger(candidate['maxAppends'])) return errResult('maxAppends must be positive');
  if (!isPositiveSafeInteger(candidate['maxEncodedBytes'])) return errResult('maxEncodedBytes must be positive');
  return okResult();
};

export interface PageLimits {
  readonly maxRecords: number;
  readonly maxEncodedBytes: number;
}

export const DEFAULT_PAGE_LIMITS: PageLimits = { maxRecords: 100, maxEncodedBytes: 1048576 };

export const validatePageLimits = (limits: unknown): ValidationResult => {
  if (typeof limits !== 'object' || limits === null) return errResult('page limits must be an object');
  const candidate = limits as Record<string, unknown>;
  if (!isPositiveSafeInteger(candidate['maxRecords'])) return errResult('maxRecords must be positive');
  if (!isPositiveSafeInteger(candidate['maxEncodedBytes'])) return errResult('maxEncodedBytes must be positive');
  return okResult();
};

export type StoreIncarnation = string;

export const validateStoreIncarnation = (value: unknown): ValidationResult =>
  isSafeId(value) ? okResult() : errResult('incarnation must be a non-empty id');

export interface WriterFence {
  readonly fenceId: string;
  readonly epoch: DecimalCounter;
}

export const validateWriterFence = (fence: unknown): ValidationResult => {
  if (typeof fence !== 'object' || fence === null) return errResult('fence must be an object');
  const candidate = fence as Record<string, unknown>;
  if (!isSafeId(candidate['fenceId'])) return errResult('fence requires a fenceId');
  if (!isDecimalCounter(candidate['epoch'])) return errResult('fence requires a decimal epoch');
  return okResult();
};

// K5b-1 (AMEND-L3A-2 §12.2 B, AMEND-L3A-3 §8.3 (b)): generation-family contracts
// under owner-ratified Q1-A (descriptor-authorized mutable visibility tombstones)
// and Q2-A (authenticated boundary reopening under leased-snapshots-v2).
export const MAX_REBASE_LINEAGE_STEPS = 64 as const;

/** Non-overridable backend maxima for one rebase attempt (M8). */
export interface RebaseBackendMaxima {
  readonly maxInputBytes: number;
  readonly maxKeyBytes: number;
  readonly maxDependencyEdges: number;
  readonly maxExaminedRows: number;
  readonly maxExaminedBytes: number;
  readonly maxComparisonBytes: number;
  readonly maxOutputBytes: number;
  readonly maxTransactionDurationMs: number;
}

export const DEFAULT_REBASE_BACKEND_MAXIMA: Readonly<RebaseBackendMaxima> = Object.freeze({
  maxInputBytes: 262_144,
  maxKeyBytes: 4_096,
  maxDependencyEdges: 32_768,
  maxExaminedRows: 65_536,
  maxExaminedBytes: 8_388_608,
  maxComparisonBytes: 16_777_216,
  maxOutputBytes: 1_048_576,
  maxTransactionDurationMs: 1_500,
});

/** Caller per-attempt budget: may only lower bounds; never part of the semantic digest. */
export type RebaseWorkBudget = Readonly<Partial<RebaseBackendMaxima>>;

/** Renewable caller execution authority for begin/stage/sealStep/publish/rebase/abort; never hashed. */
export interface GenerationWriteCredentials { readonly fence?: WriterFence }
export interface GenerationRebaseExecution extends GenerationWriteCredentials { readonly workBudget?: RebaseWorkBudget }

/** Q1-A (ratified): null only on descriptor-authorized keys (Rule 6). */
export type GenerationValues = Readonly<Record<string, string | null>>;

export interface GenerationObservationFrontier {
  /** Canonical unsigned base-10 counter per declared observation domain, compared via BigInt. */
  readonly domains: Readonly<Record<string, DecimalCounter>>;
}

/** Input of the indexed stage(); legacy GenerationInput (generations.ts:27) is unchanged and separate. */
export interface GenerationStageInput {
  readonly records?: GenerationValues;
  readonly projections?: GenerationValues;
  /** View-membership additions (true) or removals (false); removals only where Rule 3.3 allows them. */
  readonly memberships?: Readonly<Record<string, boolean>>;
  /** Registered relationship changes, staged atomically with records and memberships (§6.2). */
  readonly relationships?: readonly RelationshipChange[];
  /** Homogeneous capture frontier of THIS stage() call; bound per entry; never upgrades earlier stamps. */
  readonly observationFrontier?: GenerationObservationFrontier;
}

export interface GenerationBeginOptions {
  /** Durable producer correlation id (SPEC_L3A §12.3), bound once at begin (Rule 2.3). */
  readonly producerGenerationId?: string;
}

export type GenerationDependencyTarget =
  | { readonly kind: 'record'; readonly key: string }
  | { readonly kind: 'membership'; readonly key: string }
  | { readonly kind: 'projection'; readonly key: string };

/** Pure semantic rebase options, hashed into semanticOptionsDigest (no credentials, no budgets). */
export interface GenerationRebaseOptions {
  readonly guardedRecords?: readonly string[];
  readonly coupledGroups?: readonly (readonly GenerationDependencyTarget[])[];
  /** Safe integer 1..MAX_REBASE_LINEAGE_STEPS; default 64. */
  readonly maxLineageSteps?: number;
  /** Optional assertion of the producer bound at begin; never creates a binding. */
  readonly producerGenerationId?: string;
}

export type GenerationRetention = 'retained' | 'reclaimed' | 'disposed';

/** How a generation left the live lineage. 'purged' = removed by view purge or private disposal (Rule 8.4). */
export type GenerationRetirement =
  | null
  | { readonly kind: 'rebased'; readonly successor: string }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'purged' };

/** The unique generation of a lineage that is not retired by 'rebased' (Rule 2.2 E1L). Frozen. */
export interface GenerationLineageTip {
  readonly generation: string;
  readonly state: GenerationState;
  readonly retention: GenerationRetention;
  readonly retirement: null | { readonly kind: 'aborted' } | { readonly kind: 'purged' };
  /** Non-null iff retention === 'retained'; complete and frozen; usable with write authority only. */
  readonly handle: GenerationHandle | null;
  /** Committed rebase steps of the lineage (E1L.steps). */
  readonly steps: number;
  /** Producer binding state of the lineage (Rule 2.3). */
  readonly binding: 'unbound' | 'active' | 'consumed' | 'released';
}

/** First execution, or a matching retry whose successor IS the lineage tip, is retained and still has its report. Frozen. */
export interface RebasedGenerationHandle extends GenerationHandle {
  readonly outcome: 'rebased';
  readonly state: GenerationState;
  readonly retirement: null | { readonly kind: 'aborted' };
  readonly rebasedFrom: string;
  readonly advancedSteps: number;
  readonly droppedRecords: readonly string[];
  readonly droppedMemberships: readonly string[];
  readonly droppedProjections: readonly string[];
}

export type RetiredRebaseReason =
  | 'report-pruned'
  | 'successor-rebased'
  | 'successor-reclaimed'
  | 'successor-disposed'
  | 'private-disposed';

/** Matching retry whose immediate successor is no longer the usable continuation. Frozen. */
export interface RetiredGenerationRebaseResult {
  readonly outcome: 'retired-unavailable';
  readonly rebasedFrom: string;
  /** Echo of handle.view as supplied by the caller; storage discloses no view name (Rule 2.6). */
  readonly view: string;
  readonly successor: string;
  readonly successorState: GenerationState;
  readonly successorRetention: GenerationRetention;
  readonly successorRetirement: GenerationRetirement;
  readonly retiredReason: RetiredRebaseReason;
  /** Where the work of the lineage now stands; the caller procedure (Rule 2.5) keys on it. */
  readonly tip: GenerationLineageTip;
}

export type GenerationRebaseResult = RebasedGenerationHandle | RetiredGenerationRebaseResult;

/** Indexed generations-v1 port: the GenerationRuntime method set of table A minus pin/readPinned/release. */
export interface GenerationsPort {
  begin(view: string, options?: GenerationBeginOptions, credentials?: GenerationWriteCredentials): Promise<GenerationHandle>;
  stage(handle: GenerationHandle, input: GenerationStageInput, credentials?: GenerationWriteCredentials): Promise<void>;
  sealStep(handle: GenerationHandle, budget: number, credentials?: GenerationWriteCredentials): Promise<{ readonly state: GenerationState; readonly remaining: number }>;
  publish(handle: GenerationHandle, input: { readonly metadata: string }, credentials?: GenerationWriteCredentials): Promise<GenerationReceipt>;
  rebase(handle: GenerationHandle, options?: GenerationRebaseOptions, execution?: GenerationRebaseExecution): Promise<GenerationRebaseResult>;
  abort(handle: GenerationHandle, credentials?: GenerationWriteCredentials): Promise<void>;
  state(view: string, generation: string): Promise<GenerationState | null>;
  pointer(view: string): Promise<{ readonly generation: string | null; readonly version: number; readonly metadata: string | null }>;
  readRecord(view: string, key: string): Promise<string | null>;
  readProjection(view: string, key: string): Promise<string | null>;
  receipt(view: string, generation: string): Promise<GenerationReceipt | null>;
  journal(view: string): Promise<readonly { readonly generation: string; readonly pointerVersion: number; readonly receipt: string }[]>;
  dispose(view: string): Promise<readonly string[]>;
}

/** v1 leased snapshots on either runtime kind: exactly the GenerationRuntime signatures (generations.ts:241, :256, :270). */
export interface LeasedSnapshotsV1Port {
  pin(views: readonly string[], ttlMs: number): Promise<GenerationPin>;
  readPinned(pin: GenerationPin, view: string, key: string): Promise<string | null>;
  release(pin: GenerationPin): Promise<void>;
}

/** leased-snapshots-v2 (Q2-A ratified): authenticated boundary reopening capability. */
export type LeasedSnapshotsV2Profile = 'leased-snapshots-v2';

export interface AuthenticatedBoundaryToken {
  readonly token: string;
}

export interface GenerationPinV2 {
  readonly profile: 'leased-snapshots-v2';
  readonly pin: string;
  readonly storeIncarnation: string;
  readonly generations: Readonly<Record<string, string | null>>;
  readonly expiresAt: string;
  readonly boundaryToken: AuthenticatedBoundaryToken;
}

export interface PinAcquisitionOptionsV2 {
  readonly reopenBoundary?: AuthenticatedBoundaryToken;
}

export interface LeasedSnapshotsV2Port {
  pin(views: readonly string[], ttlMs: number, options?: PinAcquisitionOptionsV2): Promise<GenerationPinV2>;
  readPinned(pin: GenerationPinV2, view: string, key: string): Promise<string | null>;
  release(pin: GenerationPinV2): Promise<void>;
}

/** §4.3 commit hook; assertCommitAuthority runs INSIDE the linearizing critical section, before commit. */
export interface QualifiedAuthorityCommitContext {
  readonly moduleId: string;
  readonly scope: StorageScope;
  readonly storeIncarnation: string;
  readonly requiredOperation: 'write' | 'publish' | 'maintain';
  /** Caller fence (write/publish) or composition maintenance fence (maintain, Rule 9.3). */
  readonly fence: WriterFence | null;
  /** Digest of the registered GenerationDescriptorConfig, or null (Rule 9.1). */
  readonly descriptorDigest: string | null;
  /** Composition-registered frozen GenerationDescriptorConfig, or null (Rule 9.1). */
  readonly descriptor?: GenerationDescriptorConfig | null;
  /** Kernel clock (KernelOptions.now); v1 expiry uses it, v2 uses the backend clock. */
  readonly kernelClock: () => string;
  assertCommitAuthority(txBarrierSnapshot?: unknown): Promise<void>;
}

/** Pre-disclosure read gate (reads, inspections, pins). */
export interface QualifiedAuthorityReadContext {
  readonly moduleId: string;
  readonly scope: StorageScope;
  readonly storeIncarnation: string;
  readonly kernelClock: () => string;
  /** Composition-registered frozen GenerationDescriptorConfig, or null (Rule 9.1 / Rule 2.6). */
  readonly descriptor?: GenerationDescriptorConfig | null;
  /** Canonical authority binding snapshot captured at leased-snapshots-v2 acquisition (§8.3 (d)/(f)). */
  readonly authorityBinding?: unknown;
  assertReadAuthority(requiredViews: readonly string[], authorityBinding?: unknown): Promise<void>;
}

/**
 * Composition-root maintenance lane (Rule 9.3). The kernel calls it; callers never supply it.
 *
 * `maintenanceFence` answers for the authority's *current* maintenance fence and is
 * re-read at the linearization point to reject a rotation that happened while the
 * operation was queued. It must therefore be stable: two calls with no rotation in
 * between must return the same `fenceId` and `epoch`. An authority that mints a fresh
 * epoch per acquisition can never authorize a maintenance operation.
 */
export interface GenerationMaintenanceAuthority {
  maintenanceFence(scope: StorageScope): WriterFence | null | Promise<WriterFence | null>;
}

/** Trusted composition-root generation configuration (Rule 9.1). */
export interface GenerationCompositionOptions {
  readonly descriptor?: GenerationDescriptorConfig;
  readonly requiredClaims?: readonly GenerationFamilyClaim[];
  readonly fencing?: 'required' | 'none';
  readonly maintenance?: GenerationMaintenanceAuthority;
}
