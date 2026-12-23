// K3 neutral kernel public surface (L3a v4.1 frozen §17.1 K3).
// Entry point for the engram adapter: factory, scope runtime, tokens,
// backend state and ordinary record machinery. Neutral: no pg, no
// drizzle, no engram imports.

export { createKernel, createStaticAuthorityPort, type KernelHandle, type KernelOptions, type KernelRoot, type ScopeAuthorityPort } from './kernel.js';
// The adapter surface exposes binding results by type only (R-MAJ-5): the
// ScopedRuntime constructor and ScopedRuntimeDeps stay internal to the
// package, so adapter code cannot mint handles or reach issuance state.
export { ORDINARY_PROFILES, type ChainReadRequest, type KernelTransaction, type RecordPage, type RecordRead, type ScopedRuntime } from './scope-runtime.js';
export { HmacExactHeadBoundaryProvider, createOpaqueIssuer, isUnknownCursorBoundary, type ChainBoundaryProvider, type ChainBoundaryRecord, type ChainCursor, type CursorVerification, type UnknownCursorBoundary } from './tokens.js';
// K5 generation protocol: the runtime is reached through ScopedRuntime.generations() only;
// a backend supplies a GenerationStore and advertises only the profiles it qualified.
export type { GenerationAccess, GenerationBase, GenerationHandle, GenerationInput, GenerationPin, GenerationProfile, GenerationReceipt, GenerationRuntime, GenerationState, GenerationStore } from './generations.js';
// K5b-1 generation-family catalogue, contracts, descriptor config and indexed backend SPI.
export { DEFAULT_REBASE_BACKEND_MAXIMA, MAX_REBASE_LINEAGE_STEPS, validateStorageScope, type StorageScope } from './contracts.js';
export type {
  AuthenticatedBoundaryToken,
  GenerationBeginOptions,
  GenerationCompositionOptions,
  GenerationDependencyTarget,
  GenerationLineageTip,
  GenerationMaintenanceAuthority,
  GenerationObservationFrontier,
  GenerationPinV2,
  GenerationRebaseExecution,
  GenerationRebaseOptions,
  GenerationRebaseResult,
  GenerationRetention,
  GenerationRetirement,
  GenerationsPort,
  GenerationStageInput,
  GenerationValues,
  GenerationWriteCredentials,
  LeasedSnapshotsV1Port,
  LeasedSnapshotsV2Port,
  LeasedSnapshotsV2Profile,
  PinAcquisitionOptionsV2,
  QualifiedAuthorityCommitContext,
  QualifiedAuthorityReadContext,
  RebaseBackendMaxima,
  RebasedGenerationHandle,
  RebaseWorkBudget,
  RetiredGenerationRebaseResult,
  RetiredRebaseReason,
} from './contracts.js';
export { generationDescriptorDigest, validateGenerationDescriptorConfig } from './descriptor.js';
export type {
  GenerationDescriptorConfig,
  GenerationKeySpaceRule,
  GenerationMembershipRule,
  GenerationProjectionRule,
  GenerationRecordMutability,
  GenerationRelationshipRule,
} from './descriptor.js';
export { CONSUMER_CLAIM_REQUIREMENTS, GENERATION_FAMILY_CATALOGUE, matchesGenerationClaim, satisfiesClaimRequirements } from './profiles.js';
export type { GenerationFamilyClaim, GenerationFamilyProfile } from './profiles.js';
export { STORAGE_DENIED_REASONS, isStorageDeniedReason, type StorageDeniedReason } from './errors.js';
export { MemoryBackend, backendScopeKey, createBackendScopeState, incrementBackendAllocation } from './backend.js';
export type { BackendAggregate, BackendAtomicRecord, BackendChainRecord, BackendChainState, BackendGenesisState, BackendIdempotencyEntry, BackendIndexEntry, BackendScopeState, GenerationBackendPort, GenerationLifecycleEvidence, GenerationLineageEvidence, LeasedSnapshotBackendPort, LeasedSnapshotsV2Policy } from './backend.js';
export { appendChainToScope, commitAtomicToScope, commitUnitsToScope, disposeChainInScope, genesisToScope, mergeAtomicUnits, readPageFromScope } from './record-runtime.js';
export type { ChainRecordInput, CommitContext, PredicateContext, PredicateEvaluator, PredicateView, ReadPageResult } from './record-runtime.js';
export { createRootStagedKernel as createStagedKernel, type StagedKernelHandle, type StagedKernelOptions, type StagedKernelRoot } from './staged-factory.js';
export type { RootScopedRuntime as StagedScopedRuntime } from './root-facade.js';
export { STAGED_PROFILES } from './root-profiles.js';
export type { RootProfilePorts, RootCapability } from './root-profiles.js';
export type { AuthenticatedStagedHandle, AuthenticatedStagedSeal } from './staged-state.js';
export type { RootSealStepInput, RootSealOutcome } from './staged-seal.js';
export type { JournalFence } from './staged-core.js';
export type { RootQueryView, RootQueryContext, RootQueryPage, RootQueryRequest, RegisteredRootQuery } from './root-query.js';
export type { ArtifactBlobPlacement, ArtifactBlobPort, BlobKey, BoundedBlobKeys, MaintainGrant, ObjectBindingRef } from './artifact-blob.js';
