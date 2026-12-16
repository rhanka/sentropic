// Row 18 (L3a-L1) — Canonical live batch codecs, typed neutral fact DTOs,
// generation correlation/completion control messages, and fencing validation
// aligned with @sentropic/engram-live (L3a-E1 / L3a-E2; SPEC_L3A §§5.1, 12.1–12.3).

import { createHash } from 'node:crypto';
import {
  StorageCapacityExceededError,
  StorageInvalidCommandError,
} from '../storage/errors.js';
import {
  ID_PREFIXES,
  POLICY_VERSION,
  type OidAlgorithm,
  type ValidationResult,
} from '../live-storage/registration.js';

export const LIVE_PRODUCER_NAME = '@sentropic/engram-live' as const;
export const LIVE_CONTRACT_VERSION = 1 as const;
export const LIVE_FACT_SCHEMA_VERSION = 1 as const;
export const LIVE_BATCH_CODEC_VERSION = 1 as const;
export const LIVE_GENERATION_CONTROL_VERSION = 1 as const;
export const LIVE_POLICY_VERSION = POLICY_VERSION;
export const LIVE_CONTENT_POLICY_VERSION = 'live-content-policy/1' as const;
export const MAX_LIVE_FACT_BATCH_BYTES = 4 * 1024 * 1024;
export const MAX_CANONICAL_DEPTH = 32;

export const REQUIRED_STORAGE_FENCING_WRITE_CLASSES = Object.freeze([
  'fact',
  'cursor',
  'progress',
  'park',
  'relation-repair',
  'marker-delete',
  'generation-publish',
] as const);
export type LiveFencingWriteClass = (typeof REQUIRED_STORAGE_FENCING_WRITE_CLASSES)[number];

export const LIVE_TAGGED_FACT_KINDS = Object.freeze([
  'ref-observation',
  'ref-state',
  'commit',
  'changed-file',
  'pr-observation',
  'pr-attribution',
  'retention-receipt',
  'branch-comparison',
  'code-analysis',
  'code-relation',
  'code-file-deletion',
  'line-attribution',
  'symbol-correspondence',
  'reason-anchor',
  'coverage',
  'progress',
] as const);
export type LiveTaggedFactKind = (typeof LIVE_TAGGED_FACT_KINDS)[number];

export const LIVE_STRUCTURAL_FACT_KINDS = Object.freeze([
  'local-diff',
  'local-snapshot',
  'local-coverage',
] as const);
export type LiveStructuralFactKind = (typeof LIVE_STRUCTURAL_FACT_KINDS)[number];

export const LIVE_FACT_KINDS = Object.freeze([
  ...LIVE_TAGGED_FACT_KINDS,
  ...LIVE_STRUCTURAL_FACT_KINDS,
] as const);
export type LiveFactKind = (typeof LIVE_FACT_KINDS)[number];

export type LiveViewKind = 'committed' | 'private';

export interface LiveQualifiedOid {
  readonly algorithm: OidAlgorithm;
  readonly value: string;
}

export interface LiveScopeDto {
  readonly tenant: string;
  readonly clone: string;
  readonly worktree?: string;
}

export interface ScopeFencingTokenDto {
  readonly tokenId: string;
  readonly scope: LiveScopeDto;
  readonly epoch: number;
  readonly epochId: string;
  readonly declarationRevision: number;
  readonly projectionIncarnation: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface LiveCommitFactDto {
  readonly kind: 'commit';
  readonly schemaVersion: typeof LIVE_FACT_SCHEMA_VERSION;
  readonly cloneId: string;
  readonly oid: LiveQualifiedOid;
  readonly treeOid: LiveQualifiedOid;
  readonly parents: readonly LiveQualifiedOid[];
  readonly authorName: string;
  readonly authorEmail?: string;
  readonly authorTimestamp: number;
  readonly committerName: string;
  readonly committerEmail?: string;
  readonly committerTimestamp: number;
  readonly message: string;
}

export interface LiveChangedFileFactDto {
  readonly kind: 'changed-file';
  readonly schemaVersion: typeof LIVE_FACT_SCHEMA_VERSION;
  readonly cloneId: string;
  readonly commitOid: LiveQualifiedOid;
  readonly parentIndex: number;
  readonly path: string;
  readonly previousPath?: string;
  readonly status: string;
  readonly added?: number | null;
  readonly deleted?: number | null;
  readonly binary?: boolean;
}

export interface LiveRefStateFactDto {
  readonly kind: 'ref-state';
  readonly schemaVersion: typeof LIVE_FACT_SCHEMA_VERSION;
  readonly cloneId: string;
  readonly name: string;
  readonly refKind: 'local-branch' | 'remote-branch' | 'pr-head' | 'tag' | 'other';
  readonly targetOid: LiveQualifiedOid | null;
  readonly active: boolean;
}

export interface LiveRefObservationFactDto {
  readonly kind: 'ref-observation';
  readonly schemaVersion: typeof LIVE_FACT_SCHEMA_VERSION;
  readonly cloneId: string;
  readonly observationId: string;
  readonly name: string;
  readonly targetOid: LiveQualifiedOid | null;
  readonly observedAt: number;
}

export interface LivePullRequestObservationFactDto {
  readonly kind: 'pr-observation';
  readonly schemaVersion: typeof LIVE_FACT_SCHEMA_VERSION;
  readonly observationId: string;
  readonly cloneId: string;
  readonly repositoryOwner: string;
  readonly repositoryRepo: string;
  readonly number: number;
  readonly state: 'open' | 'closed' | 'merged';
  readonly isDraft: boolean;
  readonly updatedAt: number;
  readonly headOid: LiveQualifiedOid;
  readonly headRef: string;
  readonly baseOid: LiveQualifiedOid;
  readonly baseRef: string;
  readonly mergeOid?: LiveQualifiedOid | null;
  readonly mergeStrategy?: 'merge' | 'squash' | 'rebase' | 'unknown';
}

export interface LivePrAttributionFactDto {
  readonly kind: 'pr-attribution';
  readonly schemaVersion: typeof LIVE_FACT_SCHEMA_VERSION;
  readonly cloneId: string;
  readonly repositoryOwner: string;
  readonly repositoryRepo: string;
  readonly prNumber: number;
  readonly baseOid: LiveQualifiedOid | null;
  readonly headOid: LiveQualifiedOid;
  readonly mergeBaseOids: readonly LiveQualifiedOid[];
  readonly mergeOid?: LiveQualifiedOid | null;
  readonly mergeStrategy: 'merge' | 'squash' | 'rebase' | 'unknown';
  readonly status: 'complete' | 'partial';
  readonly reason: string;
}

export interface LivePrSyncCursorDto {
  readonly repositoryOwner: string;
  readonly repositoryRepo: string;
  readonly updatedAtCursor: number | null;
  readonly lastSuccessAt: number | null;
  readonly lastEtag: string | null;
  readonly sweepKind: 'incremental' | 'full';
}

export interface LivePrObjectJobDto {
  readonly repositoryOwner: string;
  readonly repositoryRepo: string;
  readonly prNumber: number;
  readonly headOid: LiveQualifiedOid;
  readonly state: 'pending' | 'acquired' | 'failed' | 'unavailable';
  readonly attempts: number;
  readonly lastError?: string | null;
  readonly acquiredOid?: LiveQualifiedOid | null;
  readonly totalCommits?: number | null;
  readonly acquiredCommits?: number | null;
}

export interface LiveProgressFactDto {
  readonly kind: 'progress';
  readonly schemaVersion: typeof LIVE_FACT_SCHEMA_VERSION;
  readonly progressKind: 'history-checkpoint' | 'retained-root' | 'pr-cursor' | 'pr-object-job' | 'reconcile-checkpoint';
  readonly cloneId: string;
  readonly worktreeId?: string | null;
  readonly checkpointId?: string;
  readonly cursor?: LivePrSyncCursorDto;
  readonly job?: LivePrObjectJobDto;
  readonly pendingCount?: number;
  readonly complete?: boolean;
  readonly recordedAt?: number;
}

export interface LiveRetentionReceiptFactDto {
  readonly kind: 'retention-receipt';
  readonly schemaVersion: typeof LIVE_FACT_SCHEMA_VERSION;
  readonly cloneId: string;
  readonly receiptId: string;
  readonly rootOid: LiveQualifiedOid;
  readonly retainedAt: number;
}

export interface LiveCoverageFactDto {
  readonly kind: 'coverage';
  readonly schemaVersion: typeof LIVE_FACT_SCHEMA_VERSION;
  readonly cloneId: string;
  readonly worktreeId?: string;
  readonly axis: string;
  readonly state: string;
  readonly reason: string;
}

export interface LiveCodeAnalysisFactDto {
  readonly kind: 'code-analysis';
  readonly schemaVersion: typeof LIVE_FACT_SCHEMA_VERSION;
  readonly cloneId: string;
  readonly analysisId: string;
  readonly path: string;
  readonly treeOid?: LiveQualifiedOid | null;
  readonly worktreeId?: string;
  readonly snapshotId?: string;
  readonly policyVersion?: string;
  readonly symbols?: readonly Record<string, unknown>[];
}

export interface LiveCodeRelationFactDto {
  readonly kind: 'code-relation';
  readonly schemaVersion: typeof LIVE_FACT_SCHEMA_VERSION;
  readonly cloneId: string;
  readonly relationId: string;
  readonly relation: string;
  readonly from: string;
  readonly to: string;
  readonly worktreeId?: string;
  readonly snapshotId?: string;
  readonly policyVersion?: string;
}

export interface LiveGenericTaggedFactDto {
  readonly kind:
    | 'branch-comparison'
    | 'code-file-deletion'
    | 'line-attribution'
    | 'symbol-correspondence'
    | 'reason-anchor';
  readonly schemaVersion: typeof LIVE_FACT_SCHEMA_VERSION;
  readonly cloneId: string;
  readonly id: string;
  readonly [key: string]: unknown;
}

export type LiveSealedSnapshotPayloadDto =
  | { readonly state: 'sealed'; readonly algorithm: string; readonly keyRef: string; readonly ciphertext: Uint8Array }
  | { readonly state: 'metadata-only'; readonly reason: string };

export type LiveLocalDiffKind = 'staged' | 'unstaged' | 'conflict';

export interface LiveLocalSnapshotFactDto {
  readonly scope: LiveScopeDto;
  readonly worktreeId: string;
  readonly snapshotId: string;
  readonly kind: 'index' | 'working-tree';
  readonly diffKind: LiveLocalDiffKind;
  readonly capturedAt: number;
  readonly diffDigest: string;
  readonly sealed: LiveSealedSnapshotPayloadDto;
  readonly policyVersion: string;
}

export interface LiveLocalDiffFactDto {
  readonly scope: LiveScopeDto;
  readonly worktreeId: string;
  readonly diffKind: LiveLocalDiffKind;
  readonly diffId: string;
  readonly capturedAt: number;
  readonly files: readonly Record<string, unknown>[];
  readonly policyVersion: string;
}

export interface LiveLocalCoverageFactDto {
  readonly scope: LiveScopeDto;
  readonly worktreeId: string;
  readonly coverageId: string;
  readonly state: string;
  readonly reason: string;
  readonly policyVersion: string;
}

export type LiveFactDto =
  | LiveCommitFactDto
  | LiveChangedFileFactDto
  | LiveRefStateFactDto
  | LiveRefObservationFactDto
  | LivePullRequestObservationFactDto
  | LivePrAttributionFactDto
  | LiveProgressFactDto
  | LiveRetentionReceiptFactDto
  | LiveCoverageFactDto
  | LiveCodeAnalysisFactDto
  | LiveCodeRelationFactDto
  | LiveGenericTaggedFactDto
  | LiveLocalSnapshotFactDto
  | LiveLocalDiffFactDto
  | LiveLocalCoverageFactDto;

export interface LiveFactBatchPayloadInput {
  readonly scope: LiveScopeDto;
  readonly producerName: string;
  readonly contractVersion: number;
  readonly policyVersion: string;
  readonly generationId: string;
  readonly batchId: string;
  readonly facts: readonly LiveFactDto[];
}

export interface LiveFactBatchDto extends LiveFactBatchPayloadInput {
  readonly batchDigest: string;
}

export interface LiveEncodedFactBatch {
  readonly codecVersion: typeof LIVE_BATCH_CODEC_VERSION;
  readonly batchId: string;
  readonly batchDigest: string;
  readonly byteLength: number;
  readonly bytes: Uint8Array;
}

export interface LiveBatchDeliveryReceipt {
  readonly controlVersion: typeof LIVE_GENERATION_CONTROL_VERSION;
  readonly kind: 'batch-receipt';
  readonly received: true;
  readonly published: false;
  readonly completeBatch: true;
  readonly producerGenerationId: string;
  readonly batchId: string;
  readonly batchDigest: string;
  readonly receiptId: string;
  readonly byteLength: number;
  readonly finalBatch?: boolean;
  readonly receivedAt: number;
}

export interface LiveBatchManifestEntry {
  readonly batchId: string;
  readonly batchDigest: string;
  readonly receiptId: string;
  readonly byteLength: number;
}

export interface LiveAuthorizingDeclarationRef {
  readonly declarationId: string;
  readonly cloneId: string;
  readonly worktreeId: string;
  readonly declarationRevision: number;
}

export interface LiveGenerationCompletionMessage {
  readonly controlVersion: typeof LIVE_GENERATION_CONTROL_VERSION;
  readonly kind: 'generation-completion';
  readonly producerGenerationId: string;
  readonly policyVersion: string;
  readonly view: LiveViewKind;
  readonly scope: LiveScopeDto;
  readonly authorizingDeclaration: LiveAuthorizingDeclarationRef;
  readonly completionState: 'complete' | 'partial' | 'aborted';
  readonly expectedBatchCount: number;
  readonly batches: readonly LiveBatchManifestEntry[];
  readonly logicalBatchSetRoot: string;
  readonly completedAt: number;
  readonly messageDigest: string;
}

export interface LiveGenerationCompletionOutcome {
  readonly controlVersion: typeof LIVE_GENERATION_CONTROL_VERSION;
  readonly kind: 'generation-completion-outcome';
  readonly status: 'published' | 'aborted' | 'rejected';
  readonly published: boolean;
  readonly producerGenerationId: string;
  readonly completionMessageDigest: string;
  readonly view: LiveViewKind;
  readonly scope: LiveScopeDto;
  readonly storageGenerationId: string;
  readonly storeIncarnation: string;
  readonly pointerVersion: number;
  readonly publicationReceiptId: string;
  readonly publishedAt: number;
}

// ---- Canonical JSON / binary-safe encoding (matches engram-live/batch-codec.ts) ----

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || value instanceof Uint8Array) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const sortKeys = (keys: string[]): string[] =>
  keys.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));

const serializeCanonicalJson = (value: unknown, depth = 0): string => {
  if (depth > MAX_CANONICAL_DEPTH) {
    throw new StorageInvalidCommandError(`canonical encoding exceeds maximum nesting depth of ${MAX_CANONICAL_DEPTH}`);
  }
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new StorageInvalidCommandError('canonical encoding refuses non-finite numbers');
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (value instanceof Uint8Array) {
    const base64 = Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64');
    return `{"$t":"bytes","v":${JSON.stringify(base64)}}`;
  }
  if (Array.isArray(value)) {
    const nextDepth = depth + 1;
    if (nextDepth > MAX_CANONICAL_DEPTH) {
      throw new StorageInvalidCommandError(`canonical encoding exceeds maximum nesting depth of ${MAX_CANONICAL_DEPTH}`);
    }
    const items: string[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const element = value[i];
      if (element === undefined) {
        throw new StorageInvalidCommandError('canonical encoding refuses undefined array elements');
      }
      items.push(serializeCanonicalJson(element, nextDepth));
    }
    return `[${items.join(',')}]`;
  }
  if (isPlainRecord(value)) {
    const nextDepth = depth + 1;
    if (nextDepth > MAX_CANONICAL_DEPTH) {
      throw new StorageInvalidCommandError(`canonical encoding exceeds maximum nesting depth of ${MAX_CANONICAL_DEPTH}`);
    }
    const definedKeys = sortKeys(Object.keys(value).filter((k) => value[k] !== undefined));
    const entries = definedKeys.map((key) => `${JSON.stringify(key)}:${serializeCanonicalJson(value[key], nextDepth)}`);
    return `{${entries.join(',')}}`;
  }
  throw new StorageInvalidCommandError('canonical encoding accepts only plain JSON values and Uint8Array');
};

const reviveCanonicalValue = (value: unknown, depth = 0): unknown => {
  if (depth > MAX_CANONICAL_DEPTH) {
    throw new StorageInvalidCommandError(`canonical decoding exceeds maximum nesting depth of ${MAX_CANONICAL_DEPTH}`);
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => reviveCanonicalValue(item, depth + 1));
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 2 && obj['$t'] === 'bytes' && typeof obj['v'] === 'string') {
    return new Uint8Array(Buffer.from(obj['v'], 'base64'));
  }
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const revived = reviveCanonicalValue(obj[key], depth + 1);
    if (key === '__proto__') {
      Object.defineProperty(out, key, { value: revived, enumerable: true, writable: true, configurable: true });
    } else {
      out[key] = revived;
    }
  }
  return out;
};

export const canonicalEncodeLiveValue = (value: unknown): string => serializeCanonicalJson(value, 0);

export const canonicalDecodeLiveValue = <T = unknown>(encoded: string): T => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(encoded);
  } catch {
    throw new StorageInvalidCommandError('invalid canonical JSON payload');
  }
  return reviveCanonicalValue(parsed, 0) as T;
};

const sha256Domain = (domain: string, canonical: string): string =>
  createHash('sha256').update(domain, 'utf8').update('\0', 'utf8').update(canonical, 'utf8').digest('hex');

export const computeLiveBatchDigest = (payload: LiveFactBatchPayloadInput): string => {
  const canonical = canonicalEncodeLiveValue({
    scope: payload.scope,
    producerName: payload.producerName,
    contractVersion: payload.contractVersion,
    policyVersion: payload.policyVersion,
    generationId: payload.generationId,
    batchId: payload.batchId,
    facts: payload.facts,
  });
  return sha256Domain('engram-live/batch/v1', canonical);
};

export const buildLiveFactBatch = (payload: LiveFactBatchPayloadInput): LiveFactBatchDto => {
  const batchDigest = computeLiveBatchDigest(payload);
  return Object.freeze({
    ...payload,
    batchDigest,
  });
};

export const encodeLiveFactBatch = (
  batch: LiveFactBatchDto,
  maxBytes: number = MAX_LIVE_FACT_BATCH_BYTES,
): LiveEncodedFactBatch => {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_LIVE_FACT_BATCH_BYTES) {
    throw new StorageInvalidCommandError(`batch maxBytes must be a positive safe integer <= ${MAX_LIVE_FACT_BATCH_BYTES}`);
  }
  const canonical = canonicalEncodeLiveValue(batch);
  const bytes = new Uint8Array(Buffer.from(canonical, 'utf8'));
  if (bytes.byteLength > maxBytes) {
    throw new StorageCapacityExceededError(
      `fact batch ${batch.batchId} exceeds ${maxBytes} byte limit (${bytes.byteLength} bytes)`,
    );
  }
  const expectedDigest = computeLiveBatchDigest(batch);
  if (batch.batchDigest !== expectedDigest) {
    throw new StorageInvalidCommandError(`fact batch ${batch.batchId} digest mismatch`);
  }
  return Object.freeze({
    codecVersion: LIVE_BATCH_CODEC_VERSION,
    batchId: batch.batchId,
    batchDigest: batch.batchDigest,
    byteLength: bytes.byteLength,
    bytes,
  });
};

export const computeLogicalBatchSetRoot = (entries: readonly LiveBatchManifestEntry[]): string => {
  const sorted = [...entries].sort((a, b) => (a.batchId < b.batchId ? -1 : a.batchId > b.batchId ? 1 : 0));
  const canonical = canonicalEncodeLiveValue(
    sorted.map((entry) => ({
      batchId: entry.batchId,
      batchDigest: entry.batchDigest,
      byteLength: entry.byteLength,
    })),
  );
  return sha256Domain('engram-live/batch-set-root/v1', canonical);
};

export const buildLiveGenerationCompletionMessage = (input: {
  readonly producerGenerationId: string;
  readonly policyVersion: string;
  readonly view: LiveViewKind;
  readonly scope: LiveScopeDto;
  readonly authorizingDeclaration: LiveAuthorizingDeclarationRef;
  readonly receipts: readonly LiveBatchDeliveryReceipt[];
  readonly completionState: 'complete' | 'partial' | 'aborted';
  readonly completedAt: number;
}): LiveGenerationCompletionMessage => {
  const batches: LiveBatchManifestEntry[] = [...input.receipts]
    .sort((a, b) => (a.batchId < b.batchId ? -1 : a.batchId > b.batchId ? 1 : 0))
    .map((r) =>
      Object.freeze({
        batchId: r.batchId,
        batchDigest: r.batchDigest,
        receiptId: r.receiptId,
        byteLength: r.byteLength,
      }),
    );
  const logicalBatchSetRoot = computeLogicalBatchSetRoot(batches);
  const body = {
    controlVersion: LIVE_GENERATION_CONTROL_VERSION,
    kind: 'generation-completion' as const,
    producerGenerationId: input.producerGenerationId,
    policyVersion: input.policyVersion,
    view: input.view,
    scope: input.scope,
    authorizingDeclaration: input.authorizingDeclaration,
    completionState: input.completionState,
    expectedBatchCount: batches.length,
    batches,
    logicalBatchSetRoot,
    completedAt: input.completedAt,
  };
  const messageDigest = sha256Domain('engram-live/generation-completion/v1', canonicalEncodeLiveValue(body));
  return Object.freeze({ ...body, messageDigest });
};

// ---- Fact classification, privacy, validation & deterministic storage keys ----

export const classifyLiveFactKind = (fact: unknown): LiveFactKind | null => {
  if (!isPlainRecord(fact)) return null;
  if (typeof fact['kind'] === 'string') {
    if ((LIVE_TAGGED_FACT_KINDS as readonly string[]).includes(fact['kind'])) {
      return fact['kind'] as LiveTaggedFactKind;
    }
    if ((fact['kind'] === 'index' || fact['kind'] === 'working-tree') && typeof fact['snapshotId'] === 'string') {
      return 'local-snapshot';
    }
    return null;
  }
  if (typeof fact['diffId'] === 'string' && typeof fact['worktreeId'] === 'string') return 'local-diff';
  if (typeof fact['coverageId'] === 'string' && typeof fact['worktreeId'] === 'string') return 'local-coverage';
  return null;
};

export const classifyLiveFactPrivacy = (fact: LiveFactDto): LiveViewKind => {
  const kind = classifyLiveFactKind(fact);
  if (kind === 'local-snapshot' || kind === 'local-diff' || kind === 'local-coverage') {
    return 'private';
  }
  if (kind === 'code-analysis' || kind === 'code-relation') {
    const candidate = fact as LiveCodeAnalysisFactDto | LiveCodeRelationFactDto;
    if (
      candidate.worktreeId !== undefined ||
      candidate.snapshotId !== undefined ||
      candidate.policyVersion === LIVE_CONTENT_POLICY_VERSION ||
      ('treeOid' in candidate && candidate.treeOid === null)
    ) {
      return 'private';
    }
  }
  return 'committed';
};

export const isLiveFactTombstone = (fact: LiveFactDto): boolean => {
  if (classifyLiveFactKind(fact) === 'ref-state') {
    const refFact = fact as LiveRefStateFactDto;
    return refFact.targetOid === null && refFact.active === false;
  }
  return false;
};

const shortHash = (input: string): string =>
  createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 32);

export const storageKeyForLiveFact = (fact: LiveFactDto): string => {
  const kind = classifyLiveFactKind(fact);
  if (!kind) throw new StorageInvalidCommandError('unrecognized live fact kind');
  switch (kind) {
    case 'commit': {
      const f = fact as LiveCommitFactDto;
      return `commit:${f.oid.algorithm}:${f.oid.value}`;
    }
    case 'changed-file': {
      const f = fact as LiveChangedFileFactDto;
      return `file:${f.commitOid.algorithm}:${f.commitOid.value}:${f.parentIndex}:${shortHash(f.path)}`;
    }
    case 'ref-state': {
      const f = fact as LiveRefStateFactDto;
      return `ref:${f.name}`;
    }
    case 'ref-observation': {
      const f = fact as LiveRefObservationFactDto;
      return `ref-obs:${f.observationId}`;
    }
    case 'pr-observation': {
      const f = fact as LivePullRequestObservationFactDto;
      return `pr-obs:${f.repositoryOwner}/${f.repositoryRepo}#${f.number}@${f.observationId}`;
    }
    case 'pr-attribution': {
      const f = fact as LivePrAttributionFactDto;
      return `pr-attr:${f.repositoryOwner}/${f.repositoryRepo}#${f.numberForKey ?? f.prNumber}@${f.headOid.algorithm}:${f.headOid.value}`;
    }
    case 'retention-receipt': {
      const f = fact as LiveRetentionReceiptFactDto;
      return `ret:${f.receiptId}`;
    }
    case 'branch-comparison': {
      const f = fact as LiveGenericTaggedFactDto;
      return `cmp:${f.id}`;
    }
    case 'code-analysis': {
      const f = fact as LiveCodeAnalysisFactDto;
      const prefix = classifyLiveFactPrivacy(f) === 'private' ? 'priv-code:' : 'code:';
      return `${prefix}${f.analysisId}`;
    }
    case 'code-relation': {
      const f = fact as LiveCodeRelationFactDto;
      const prefix = classifyLiveFactPrivacy(f) === 'private' ? 'priv-code:' : 'code:';
      return `${prefix}rel:${f.relationId}`;
    }
    case 'code-file-deletion': {
      const f = fact as LiveGenericTaggedFactDto;
      return `code:del:${f.id}`;
    }
    case 'line-attribution': {
      const f = fact as LiveGenericTaggedFactDto;
      return `attr:${f.id}`;
    }
    case 'symbol-correspondence': {
      const f = fact as LiveGenericTaggedFactDto;
      return `sym:${f.id}`;
    }
    case 'reason-anchor': {
      const f = fact as LiveGenericTaggedFactDto;
      return `reason:${f.id}`;
    }
    case 'coverage': {
      const f = fact as LiveCoverageFactDto;
      return `cov:${f.axis}:${f.worktreeId ?? 'clone'}`;
    }
    case 'progress': {
      const f = fact as LiveProgressFactDto;
      if (f.progressKind === 'pr-cursor' && f.cursor) {
        return `pr-cur:${f.cursor.repositoryOwner}/${f.cursor.repositoryRepo}`;
      }
      if (f.progressKind === 'pr-object-job' && f.job) {
        return `pr-job:${f.job.repositoryOwner}/${f.job.repositoryRepo}#${f.job.prNumber}@${f.job.headOid.algorithm}:${f.job.headOid.value}`;
      }
      return `prog:${f.progressKind}:${f.checkpointId ?? f.worktreeId ?? 'default'}`;
    }
    case 'local-snapshot': {
      const f = fact as LiveLocalSnapshotFactDto;
      // Q2 B latest-only: keyed by (worktreeId, kind, diffKind), NOT snapshotId,
      // so a newer snapshot atomically replaces the prior state for that target!
      return `priv-snap:${f.worktreeId}:${f.kind}:${f.diffKind}`;
    }
    case 'local-diff': {
      const f = fact as LiveLocalDiffFactDto;
      return `priv-diff:${f.worktreeId}:${f.diffKind}`;
    }
    case 'local-coverage': {
      const f = fact as LiveLocalCoverageFactDto;
      return `priv-cov:${f.worktreeId}:${f.coverageId}`;
    }
  }
};

// Keep strict typing clean without extra properties on LivePrAttributionFactDto
declare module './codecs.js' {
  interface LivePrAttributionFactDto {
    readonly numberForKey?: never;
  }
}

export const validateLiveFactBatch = (batch: unknown): ValidationResult => {
  const errors: string[] = [];
  if (!isPlainRecord(batch)) return { ok: false, errors: ['batch must be a plain object'] };
  const scope = batch['scope'];
  if (!isPlainRecord(scope)) {
    errors.push('batch.scope must be an object');
  } else {
    if (typeof scope['tenant'] !== 'string' || scope['tenant'].trim().length === 0) errors.push('batch.scope.tenant required');
    if (typeof scope['clone'] !== 'string' || !scope['clone'].startsWith(ID_PREFIXES.clone)) errors.push('batch.scope.clone required');
    if (scope['worktree'] !== undefined && (typeof scope['worktree'] !== 'string' || !scope['worktree'].startsWith(ID_PREFIXES.worktree))) {
      errors.push('batch.scope.worktree must be a valid worktree id when present');
    }
  }
  if (typeof batch['batchId'] !== 'string' || batch['batchId'].trim().length === 0) errors.push('batch.batchId required');
  if (typeof batch['generationId'] !== 'string' || !/^gen:[0-9]{10}$/.test(batch['generationId'])) {
    errors.push('batch.generationId must be a producer correlation id (gen:<10 digits>)');
  }
  if (typeof batch['batchDigest'] !== 'string' || !/^[0-9a-f]{64}$/.test(batch['batchDigest'])) {
    errors.push('batch.batchDigest must be a 64-hex SHA-256 digest');
  }
  if (!Array.isArray(batch['facts'])) {
    errors.push('batch.facts must be an array');
  } else {
    for (let i = 0; i < batch['facts'].length; i += 1) {
      const fact = batch['facts'][i];
      const kind = classifyLiveFactKind(fact);
      if (!kind) errors.push(`batch.facts[${i}] has unknown or invalid fact kind`);
    }
  }
  return { ok: errors.length === 0, errors };
};

export const validateLiveFencingToken = (
  token: unknown,
  expected: {
    readonly tenant: string;
    readonly clone: string;
    readonly worktree?: string;
    readonly view: LiveViewKind;
    readonly incarnation: string;
    readonly declarationRevision: number;
    readonly nowMs: number;
  },
): ValidationResult => {
  const errors: string[] = [];
  if (!isPlainRecord(token)) return { ok: false, errors: ['fencing token must be a plain object'] };
  if (typeof token['tokenId'] !== 'string' || token['tokenId'].length === 0) errors.push('tokenId required');
  if (typeof token['epochId'] !== 'string' || token['epochId'].length === 0) errors.push('epochId required');
  if (typeof token['epoch'] !== 'number' || !Number.isSafeInteger(token['epoch']) || token['epoch'] < 1) {
    errors.push('epoch must be a positive integer');
  }
  const scope = token['scope'];
  if (!isPlainRecord(scope)) {
    errors.push('token.scope required');
  } else {
    if (scope['tenant'] !== expected.tenant) errors.push('token tenant mismatch');
    if (scope['clone'] !== expected.clone) errors.push('token clone mismatch');
    if (expected.view === 'private') {
      if (typeof scope['worktree'] !== 'string' || !scope['worktree'].startsWith(ID_PREFIXES.worktree)) {
        errors.push('private view requires a worktree-scoped fencing token');
      } else if (expected.worktree !== undefined && scope['worktree'] !== expected.worktree) {
        errors.push('token worktree mismatch');
      }
    } else if (scope['worktree'] !== undefined) {
      if (typeof scope['worktree'] !== 'string' || !scope['worktree'].startsWith(ID_PREFIXES.worktree)) {
        errors.push('invalid token worktree');
      } else if (expected.worktree !== undefined && scope['worktree'] !== expected.worktree) {
        errors.push('token worktree mismatch');
      }
    }
  }
  if (token['projectionIncarnation'] !== expected.incarnation) {
    errors.push('token projectionIncarnation mismatch');
  }
  if (token['declarationRevision'] !== expected.declarationRevision) {
    errors.push('token declarationRevision mismatch');
  }
  if (typeof token['expiresAt'] !== 'number' || !Number.isFinite(token['expiresAt']) || expected.nowMs >= token['expiresAt']) {
    errors.push('fencing token expired');
  }
  return { ok: errors.length === 0, errors };
};
