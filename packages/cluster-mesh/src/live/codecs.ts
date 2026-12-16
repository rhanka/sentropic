// Row 18 (L3a-L1) — Engram live neutral contract binding over the exact
// integrity-pinned `@sentropic/engram-live@0.2.0-pre.1` package (R-E-pre).
//
// Zero local DTO definitions or wire codecs: all fact DTOs, constants,
// validators, binary-safe canonical batch codecs, privacy classification,
// logical batch-set root, completion control verification and fencing token
// validation come directly from `@sentropic/engram-live`.

import { createHash } from 'node:crypto';
import {
  BATCH_CODEC_VERSION,
  BATCH_POLICY_VERSIONS,
  BatchCodecError,
  buildFactBatch,
  buildGenerationCompletionMessage,
  canonicalEncodeValue,
  classifyBatchReceipt,
  classifyFactPrivacy,
  classifyLiveFactKind,
  computeFactBatchDigest,
  computeGenerationCompletionDigest,
  computeLogicalBatchSetRoot,
  CONTENT_POLICY_VERSION,
  CONTRACT_VERSION,
  createGenerationCorrelation,
  decodeFactBatch,
  encodeFactBatch,
  FACT_SCHEMA_VERSION,
  formatProducerGenerationId,
  GENERATION_COMPLETION_OUTCOME_STATUSES,
  GENERATION_COMPLETION_STATES,
  GENERATION_CONTROL_VERSION,
  GENERATION_CORRELATION_ROLE,
  GENERATION_REJECTION_CODES,
  GenerationControlError,
  isBatchDeliveryReceiptDto,
  isBatchPolicyVersion,
  isFactBatchDto,
  isGenerationCompletionMessageDto,
  isGenerationCompletionOutcomeDto,
  isLiveFactDto,
  isLocalSealAlgorithm,
  isLocalSnapshotMetadataReason,
  isPublishedGenerationOutcome,
  isStorageIssuedGenerationId,
  isStrictBatchId,
  isStrictGenerationId,
  isStrictKeyRef,
  isStrictSnapshotId,
  LIVE_FACT_KINDS,
  LIVE_FACT_REGISTRY,
  LOCAL_SEAL_ALGORITHMS,
  LOCAL_SNAPSHOT_METADATA_REASONS,
  MAX_CANONICAL_DEPTH,
  MAX_FACT_BATCH_BYTES,
  POLICY_VERSION,
  PRODUCER_NAME,
  REQUIRED_STORAGE_FENCING_CONTRACT,
  STORAGE_KERNEL_AUTHORITY,
  STRUCTURAL_L4B_FACT_KINDS,
  TAGGED_FACT_KINDS,
  validateBatchDeliveryReceipt,
  validateFactBatch,
  validateFactWithRegistry,
  validateGenerationCompletionMessage,
  validateGenerationCompletionOutcome,
  validateGenerationSourceBoundary,
  validateLiveFact,
  validateProducerGenerationCorrelation,
  validateScopeFencingToken,
  validateStorageGenerationCorrelationRecord,
  verifyGenerationCompletionMessage,
  verifyStorageCorrelationRecord,
  assertCorrelationMatchesBatch,
  assertValidViewFencingToken,
  type AbortedGenerationOutcomeDto,
  type AuthorizingDeclarationRefDto,
  type BatchDeliveryReceiptDto,
  type BatchManifestEntryDto,
  type BatchPolicyVersion,
  type BranchComparisonFactDto,
  type BuildGenerationCompletionInput,
  type BuiltFactBatch,
  type ChangedFileFactDto,
  type CodeAnalysisFactDto,
  type CodeFileDeletionFactDto,
  type CodeRelationFactDto,
  type CommitFactDto,
  type CommittedSourceBoundaryDto,
  type CoverageFactDto,
  type CreateGenerationCorrelationInput,
  type EncodedFactBatch,
  type FactBatchDto,
  type FactBatchPayloadInput,
  type FactPrivacyClass,
  type GenerationCompletionMessageDto,
  type GenerationCompletionOutcomeDto,
  type GenerationCoverageSummaryDto,
  type GenerationSourceBoundaryDto,
  type HistoryIdentityDto,
  type LineAttributionFactDto,
  type LiveFactDto,
  type LiveFactKind,
  type LiveScope,
  type LiveViewKind,
  type LocalCoverageReportDto,
  type LocalDiffDto,
  type LocalDiffKind,
  type LocalSealAlgorithm,
  type LocalSnapshotDto,
  type LocalSnapshotMetadataReason,
  type PrAttributionFactDto,
  type PrivateSourceBoundaryDto,
  type ProducerGenerationCorrelationDto,
  type ProgressFactDto,
  type PrObjectJobDto,
  type PrSyncCursorDto,
  type PublishedGenerationOutcomeDto,
  type PullRequestObservationFactDto,
  type QualifiedOid,
  type ReasonAnchorFactDto,
  type RefObservationFactDto,
  type RejectedGenerationOutcomeDto,
  type RetentionReceiptFactDto,
  type ScopeFencingTokenDto,
  type SealedSnapshotPayloadDto,
  type StagedGenerationOutcomeDto,
  type StorageGenerationCorrelationRecordDto,
  type StructuralL4bFactKind,
  type SymbolCorrespondenceFactDto,
  type TaggedFactKind,
  type TrackedRefFactDto,
  type ValidationResult,
} from '@sentropic/engram-live';
import {
  StorageCapacityExceededError,
  StorageInvalidCommandError,
} from '../storage/errors.js';

// Re-export real `@sentropic/engram-live` constants, validators, codecs and types
export {
  assertCorrelationMatchesBatch,
  assertValidViewFencingToken,
  BATCH_CODEC_VERSION,
  BATCH_POLICY_VERSIONS,
  BatchCodecError,
  buildFactBatch,
  buildGenerationCompletionMessage,
  canonicalEncodeValue,
  classifyBatchReceipt,
  classifyFactPrivacy,
  classifyLiveFactKind,
  computeFactBatchDigest,
  computeGenerationCompletionDigest,
  computeLogicalBatchSetRoot,
  CONTENT_POLICY_VERSION,
  CONTRACT_VERSION,
  createGenerationCorrelation,
  decodeFactBatch,
  encodeFactBatch,
  FACT_SCHEMA_VERSION,
  formatProducerGenerationId,
  GENERATION_COMPLETION_OUTCOME_STATUSES,
  GENERATION_COMPLETION_STATES,
  GENERATION_CONTROL_VERSION,
  GENERATION_CORRELATION_ROLE,
  GENERATION_REJECTION_CODES,
  GenerationControlError,
  isBatchDeliveryReceiptDto,
  isBatchPolicyVersion,
  isFactBatchDto,
  isGenerationCompletionMessageDto,
  isGenerationCompletionOutcomeDto,
  isLiveFactDto,
  isLocalSealAlgorithm,
  isLocalSnapshotMetadataReason,
  isPublishedGenerationOutcome,
  isStorageIssuedGenerationId,
  isStrictBatchId,
  isStrictGenerationId,
  isStrictKeyRef,
  isStrictSnapshotId,
  LIVE_FACT_KINDS,
  LIVE_FACT_REGISTRY,
  LOCAL_SEAL_ALGORITHMS,
  LOCAL_SNAPSHOT_METADATA_REASONS,
  MAX_CANONICAL_DEPTH,
  MAX_FACT_BATCH_BYTES,
  POLICY_VERSION,
  PRODUCER_NAME,
  REQUIRED_STORAGE_FENCING_CONTRACT,
  STORAGE_KERNEL_AUTHORITY,
  STRUCTURAL_L4B_FACT_KINDS,
  TAGGED_FACT_KINDS,
  validateBatchDeliveryReceipt,
  validateFactBatch,
  validateFactWithRegistry,
  validateGenerationCompletionMessage,
  validateGenerationCompletionOutcome,
  validateGenerationSourceBoundary,
  validateLiveFact,
  validateProducerGenerationCorrelation,
  validateScopeFencingToken,
  validateStorageGenerationCorrelationRecord,
  verifyGenerationCompletionMessage,
  verifyStorageCorrelationRecord,
  type AbortedGenerationOutcomeDto,
  type AuthorizingDeclarationRefDto,
  type BatchDeliveryReceiptDto,
  type BatchManifestEntryDto,
  type BatchPolicyVersion,
  type BranchComparisonFactDto,
  type BuildGenerationCompletionInput,
  type BuiltFactBatch,
  type ChangedFileFactDto,
  type CodeAnalysisFactDto,
  type CodeFileDeletionFactDto,
  type CodeRelationFactDto,
  type CommitFactDto,
  type CommittedSourceBoundaryDto,
  type CoverageFactDto,
  type CreateGenerationCorrelationInput,
  type EncodedFactBatch,
  type FactBatchDto,
  type FactBatchPayloadInput,
  type FactPrivacyClass,
  type GenerationCompletionMessageDto,
  type GenerationCompletionOutcomeDto,
  type GenerationCoverageSummaryDto,
  type GenerationSourceBoundaryDto,
  type HistoryIdentityDto,
  type LineAttributionFactDto,
  type LiveFactDto,
  type LiveFactKind,
  type LiveScope,
  type LiveViewKind,
  type LocalCoverageReportDto,
  type LocalDiffDto,
  type LocalDiffKind,
  type LocalSealAlgorithm,
  type LocalSnapshotDto,
  type LocalSnapshotMetadataReason,
  type PrAttributionFactDto,
  type PrivateSourceBoundaryDto,
  type ProducerGenerationCorrelationDto,
  type ProgressFactDto,
  type PrObjectJobDto,
  type PrSyncCursorDto,
  type PublishedGenerationOutcomeDto,
  type PullRequestObservationFactDto,
  type QualifiedOid,
  type ReasonAnchorFactDto,
  type RefObservationFactDto,
  type RejectedGenerationOutcomeDto,
  type RetentionReceiptFactDto,
  type ScopeFencingTokenDto,
  type SealedSnapshotPayloadDto,
  type StagedGenerationOutcomeDto,
  type StorageGenerationCorrelationRecordDto,
  type StructuralL4bFactKind,
  type SymbolCorrespondenceFactDto,
  type TaggedFactKind,
  type TrackedRefFactDto,
  type ValidationResult,
};

// Convenience aliases pointing strictly to the real `@sentropic/engram-live` constants & types
export const LIVE_PRODUCER_NAME = PRODUCER_NAME;
export const LIVE_CONTRACT_VERSION = CONTRACT_VERSION;
export const LIVE_FACT_SCHEMA_VERSION = FACT_SCHEMA_VERSION;
export const LIVE_BATCH_CODEC_VERSION = BATCH_CODEC_VERSION;
export const LIVE_GENERATION_CONTROL_VERSION = GENERATION_CONTROL_VERSION;
export const LIVE_POLICY_VERSION = POLICY_VERSION;
export const LIVE_CONTENT_POLICY_VERSION = CONTENT_POLICY_VERSION;
export const MAX_LIVE_FACT_BATCH_BYTES = MAX_FACT_BATCH_BYTES;
export const LIVE_TAGGED_FACT_KINDS = TAGGED_FACT_KINDS;
export const LIVE_STRUCTURAL_FACT_KINDS = STRUCTURAL_L4B_FACT_KINDS;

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

export type LiveQualifiedOid = QualifiedOid;
export type LiveScopeDto = LiveScope;
export type LiveFactBatchDto = FactBatchDto;
export type LiveFactBatchPayloadInput = FactBatchPayloadInput;
export type LiveEncodedFactBatch = EncodedFactBatch;
export type LiveBatchDeliveryReceipt = BatchDeliveryReceiptDto;
export type LiveBatchManifestEntry = BatchManifestEntryDto;
export type LiveAuthorizingDeclarationRef = AuthorizingDeclarationRefDto;
export type LiveGenerationCompletionMessage = GenerationCompletionMessageDto;
export type LiveGenerationCompletionOutcome = GenerationCompletionOutcomeDto;
export type LiveCommitFactDto = CommitFactDto;
export type LiveChangedFileFactDto = ChangedFileFactDto;
export type LiveRefObservationFactDto = RefObservationFactDto;
export type LiveRefStateFactDto = TrackedRefFactDto;
export type LivePullRequestObservationFactDto = PullRequestObservationFactDto;
export type LivePrAttributionFactDto = PrAttributionFactDto;
export type LiveRetentionReceiptFactDto = RetentionReceiptFactDto;
export type LiveCodeAnalysisFactDto = CodeAnalysisFactDto;
export type LiveCodeRelationFactDto = CodeRelationFactDto;
export type LiveCodeFileDeletionFactDto = CodeFileDeletionFactDto;
export type LiveCoverageFactDto = CoverageFactDto;
export type LiveProgressFactDto = ProgressFactDto;
export type LivePrSyncCursorDto = PrSyncCursorDto;
export type LivePrObjectJobDto = PrObjectJobDto;
export type LiveLocalDiffFactDto = LocalDiffDto;
export type LiveLocalSnapshotFactDto = LocalSnapshotDto;
export type LiveLocalCoverageFactDto = LocalCoverageReportDto;
export type LiveLocalDiffKind = LocalDiffKind;
export type LiveSealedSnapshotPayloadDto = SealedSnapshotPayloadDto;

export const validateLiveFactBatch = validateFactBatch;
export const classifyLiveFactPrivacy = classifyFactPrivacy;

const mapCodecError = (error: unknown): never => {
  if (error instanceof BatchCodecError) {
    if (error.code === 'batch-too-large') {
      throw new StorageCapacityExceededError(error.message);
    }
    throw new StorageInvalidCommandError(error.message);
  }
  if (error instanceof GenerationControlError) {
    throw new StorageInvalidCommandError(error.message);
  }
  throw error;
};

export const computeLiveBatchDigest = (input: FactBatchPayloadInput): string => {
  try {
    return computeFactBatchDigest(input);
  } catch (error) {
    return mapCodecError(error);
  }
};

export const buildLiveFactBatch = (
  input: FactBatchPayloadInput,
  options?: { readonly maxBytes?: number },
): FactBatchDto => {
  try {
    return buildFactBatch(input, options).batch;
  } catch (error) {
    return mapCodecError(error);
  }
};

export const encodeLiveFactBatch = (
  batch: FactBatchDto,
  options?: { readonly maxBytes?: number; readonly verifyDigest?: boolean },
): EncodedFactBatch => {
  try {
    return encodeFactBatch(batch, options);
  } catch (error) {
    return mapCodecError(error);
  }
};

export const decodeLiveFactBatch = (
  bytes: Uint8Array,
  options?: { readonly maxBytes?: number },
): FactBatchDto => {
  try {
    return decodeFactBatch(bytes, options);
  } catch (error) {
    return mapCodecError(error);
  }
};

export const canonicalEncodeLiveValue = (value: unknown): string =>
  Buffer.from(canonicalEncodeValue(value)).toString('utf8');

const CANONICAL_RECORD_GEN_ID = 'gen:0000000001' as const;
const CANONICAL_RECORD_BATCH_ID = 'batch:canonical-record' as const;

/**
 * Losslessly encodes a single validated LiveFactDto for durable storage using
 * `@sentropic/engram-live`'s own canonical batch codec so decoding reconstructs
 * every Uint8Array field without a local codec, and identical facts produce
 * identical canonical bytes across generations (Rule 3.7 deduplication).
 */
export const encodeStoredLiveFact = (scope: LiveScope, fact: LiveFactDto): string => {
  const kind = classifyLiveFactKind(fact);
  if (kind === null) {
    throw new StorageInvalidCommandError('cannot encode unrecognized live fact');
  }
  const privacy = classifyFactPrivacy(fact);
  const policyVersion: BatchPolicyVersion =
    privacy === 'private' || kind === 'local-diff' || kind === 'local-snapshot' || kind === 'local-coverage'
      ? CONTENT_POLICY_VERSION
      : POLICY_VERSION;
  try {
    const built = buildFactBatch({
      scope,
      producerName: PRODUCER_NAME,
      contractVersion: CONTRACT_VERSION,
      policyVersion,
      generationId: CANONICAL_RECORD_GEN_ID,
      batchId: CANONICAL_RECORD_BATCH_ID,
      facts: [fact],
    });
    return Buffer.from(built.encoded.bytes).toString('utf8');
  } catch (error) {
    return mapCodecError(error);
  }
};

/**
 * Losslessly decodes a stored LiveFactDto via `@sentropic/engram-live`'s real
 * `decodeFactBatch`, reconstructing all Uint8Array fields and verifying the
 * canonical batch digest and DTO schema.
 */
export const decodeStoredLiveFact = <T extends LiveFactDto = LiveFactDto>(raw: string): T => {
  try {
    const batch = decodeFactBatch(new Uint8Array(Buffer.from(raw, 'utf8')));
    if (batch.facts.length !== 1) {
      throw new StorageInvalidCommandError('stored live fact envelope must contain exactly one fact');
    }
    return batch.facts[0] as T;
  } catch (error) {
    return mapCodecError(error);
  }
};

/** Mutable visibility tombstone check (Q1 A: deleted TrackedRefFactDto). */
export const isLiveFactTombstone = (fact: LiveFactDto): boolean => {
  const kind = classifyLiveFactKind(fact);
  if (kind !== 'ref-state') return false;
  const ref = fact as TrackedRefFactDto;
  return ref.target === null && ref.deletedAt !== null;
};

const sha256Hex = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');

const oidKey = (oid: QualifiedOid): string => `${oid.algorithm}:${oid.oid}`;

/**
 * Exhaustive, collision-free canonical storage key derivation for every
 * `LiveFactKind` using ONLY real fields of `@sentropic/engram-live` DTOs.
 */
export const storageKeyForLiveFact = (
  fact: LiveFactDto,
  scopeContext?: { readonly worktreeId?: string },
): string => {
  const kind = classifyLiveFactKind(fact);
  if (kind === null) {
    throw new StorageInvalidCommandError('cannot derive storage key for unrecognized live fact');
  }
  switch (kind) {
    case 'commit': {
      const c = fact as CommitFactDto;
      return `commit:${oidKey(c.commit)}`;
    }
    case 'changed-file': {
      const f = fact as ChangedFileFactDto;
      return `file:${oidKey(f.commit)}:${f.parentIndex}:${sha256Hex(f.path)}`;
    }
    case 'ref-observation': {
      const r = fact as RefObservationFactDto;
      return `ref-obs:${r.observationId}`;
    }
    case 'ref-state': {
      const r = fact as TrackedRefFactDto;
      return `ref:${encodeURIComponent(r.refName)}`;
    }
    case 'pr-observation': {
      const p = fact as PullRequestObservationFactDto;
      return `pr-obs:${p.observationId}`;
    }
    case 'pr-attribution': {
      const a = fact as PrAttributionFactDto;
      const basePart = a.baseOid ? oidKey(a.baseOid) : 'none';
      return `pr-attr:${a.repositoryOwner}/${a.repositoryRepo}#${a.prNumber}:${oidKey(a.headOid)}:${basePart}`;
    }
    case 'retention-receipt': {
      const r = fact as RetentionReceiptFactDto;
      return `ret:${oidKey(r.target)}:${sha256Hex(r.backupRef)}`;
    }
    case 'branch-comparison': {
      const b = fact as BranchComparisonFactDto;
      return `cmp:${b.comparisonKind}:${oidKey(b.baseTip)}:${oidKey(b.branchTip)}:${sha256Hex(
        canonicalEncodeValue({
          comparatorVersion: b.comparatorVersion,
          baseSource: b.baseSource,
          mergeBases: b.mergeBases,
        }),
      )}`;
    }
    case 'code-analysis': {
      const ca = fact as CodeAnalysisFactDto;
      if (classifyFactPrivacy(ca) === 'private') {
        const wt = ca.worktreeId ?? scopeContext?.worktreeId ?? 'wt';
        const snap = ca.snapshotId ?? 'nosnap';
        return `priv-code:analysis:${wt}:${snap}:${sha256Hex(ca.path)}:${ca.language}`;
      }
      const blobPart = ca.blob ? oidKey(ca.blob) : 'noblob';
      return `code:analysis:${oidKey(ca.tree!)}:${blobPart}:${sha256Hex(ca.path)}:${ca.language}:${ca.extractorVersion}`;
    }
    case 'code-relation': {
      const cr = fact as CodeRelationFactDto;
      return classifyFactPrivacy(cr) === 'private'
        ? `priv-code:rel:${cr.relationId}`
        : `code:rel:${cr.relationId}`;
    }
    case 'code-file-deletion': {
      const del = fact as CodeFileDeletionFactDto;
      if (classifyFactPrivacy(del) === 'private') {
        const wt = del.worktreeId ?? scopeContext?.worktreeId ?? 'wt';
        const snap = del.snapshotId ?? 'nosnap';
        return `priv-code:del:${wt}:${snap}:${sha256Hex(del.path)}:${del.language}`;
      }
      return `code:del:${oidKey(del.beforeTree!)}:${oidKey(del.afterTree!)}:${sha256Hex(del.path)}:${del.language}`;
    }
    case 'line-attribution': {
      const la = fact as LineAttributionFactDto;
      return `attr:${oidKey(la.target)}:${sha256Hex(la.path)}:${sha256Hex(
        canonicalEncodeValue({
          ranges: la.ranges,
          options: la.options,
          calculationVersion: la.calculationVersion,
        }),
      )}`;
    }
    case 'symbol-correspondence': {
      const sc = fact as SymbolCorrespondenceFactDto;
      return `sym:${oidKey(sc.before)}:${oidKey(sc.after)}:${sha256Hex(
        canonicalEncodeValue({
          options: sc.options,
          calculationVersion: sc.calculationVersion,
          extractorVersion: sc.extractorVersion,
        }),
      )}`;
    }
    case 'reason-anchor': {
      const ra = fact as ReasonAnchorFactDto;
      if (ra.anchorKind === 'commit') {
        return `reason:commit:${oidKey(ra.commit)}`;
      }
      if (ra.anchorKind === 'pr') {
        return `reason:pr:${ra.repository.owner}/${ra.repository.repo}#${ra.prNumber}:${ra.headObservationId}:${ra.baseObservationId}`;
      }
      return `reason:code:${oidKey(ra.commit)}:${oidKey(ra.blob)}:${sha256Hex(ra.path)}:${ra.range.start}-${ra.range.end}`;
    }
    case 'coverage': {
      const cov = fact as CoverageFactDto;
      return `cov:${cov.axis}:${cov.language ?? 'all'}`;
    }
    case 'progress': {
      const p = fact as ProgressFactDto;
      switch (p.progressKind) {
        case 'history-checkpoint':
          return `prog:history:${oidKey(p.commit)}`;
        case 'retained-root':
          return `prog:retained:${oidKey(p.root)}`;
        case 'pr-cursor':
          return `pr-cur:${p.cursor.repositoryOwner}/${p.cursor.repositoryRepo}`;
        case 'pr-object-job':
          return `pr-job:${p.job.repositoryOwner}/${p.job.repositoryRepo}#${p.job.prNumber}:${oidKey(p.job.headOid)}`;
        case 'reconcile-checkpoint':
          return `prog:reconcile:${p.worktreeId ?? 'clone'}:${p.checkpointId}`;
      }
      break;
    }
    case 'local-diff': {
      const d = fact as LocalDiffDto;
      return `priv-diff:${d.worktreeId}:${d.kind}:${sha256Hex(
        canonicalEncodeValue({
          base: d.base,
          tip: d.tip,
          comparedParent: d.comparedParent ?? null,
        }),
      )}`;
    }
    case 'local-snapshot': {
      const s = fact as LocalSnapshotDto;
      return `priv-snap:${s.worktreeId}:${s.kind}:${s.diffKind}`;
    }
    case 'local-coverage': {
      const c = fact as LocalCoverageReportDto;
      const wt = scopeContext?.worktreeId ?? 'wt';
      return `priv-cov:${wt}:${c.axis}`;
    }
  }
  const _exhaustive: never = kind;
  throw new StorageInvalidCommandError(`unhandled live fact kind: ${String(_exhaustive)}`);
};

export interface ValidateLiveFencingTokenExpected {
  readonly tenant: string;
  readonly clone: string;
  readonly worktree?: string;
  readonly view: LiveViewKind;
  readonly incarnation: string;
  readonly declarationRevision?: number;
  readonly nowMs?: number;
}

/**
 * Validates a `ScopeFencingTokenDto` via `@sentropic/engram-live`'s real
 * `validateScopeFencingToken`, enforcing clone-scoped tokens for committed views
 * and exact worktree-scoped tokens for private views.
 */
export const validateLiveFencingToken = (
  token: unknown,
  expected: ValidateLiveFencingTokenExpected,
): ValidationResult => {
  const expectedScope: LiveScope =
    expected.view === 'private'
      ? { tenant: expected.tenant, clone: expected.clone, worktree: expected.worktree }
      : { tenant: expected.tenant, clone: expected.clone };
  const base = validateScopeFencingToken(token, expectedScope, expected.incarnation, expected.nowMs);
  if (!base.ok) return base;
  const typed = token as ScopeFencingTokenDto;
  const errors: string[] = [];
  if (expected.view === 'committed' && typed.scope.worktree !== undefined) {
    errors.push('committed view requires a clone-scoped fencing token without worktree');
  }
  if (
    expected.view === 'private' &&
    (!expected.worktree || typed.scope.worktree !== expected.worktree)
  ) {
    errors.push('private view requires a worktree-scoped fencing token matching the target worktree');
  }
  if (
    expected.declarationRevision !== undefined &&
    typed.declarationRevision !== expected.declarationRevision
  ) {
    errors.push(
      `fencing token declarationRevision (${typed.declarationRevision}) does not match expected revision (${expected.declarationRevision})`,
    );
  }
  return { ok: errors.length === 0, errors };
};
