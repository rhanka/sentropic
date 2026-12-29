/**
 * Internal barrel for the remote-control agent (LH-00..LH-07).
 *
 * INTERNAL ONLY: this barrel is never re-exported from the package root
 * (src/index.ts). The trunk/catalogue/terminal types are provisional fixtures
 * (DB-01 replaces them with the published contract), so they stay on this
 * internal path. The fakes live under test/helpers/ and are not shipped.
 */
export {
  REMOTE_CONTROL_ENV,
  REMOTE_CONTROL_OFF_ENV,
  REMOTE_CONTROL_DISABLED_REASON,
  REMOTE_CONTROL_DISABLED_MESSAGE,
  isRemoteControlEnabled,
  isRemoteControlKilledByEnv,
  assertRemoteControlEnabled
} from "./flag.js";
export * from "./link-port.js";
export * from "./pilot-https.js";
export {
  TRUNK_PROTOCOL_VERSION,
  TRUNK_RECORD_MAX_BYTES,
  TRUNK_TERMINAL_TEXT_MAX_BYTES,
  CATALOGUE_MAX_ROWS,
  CATALOGUE_ROW_MAX_BYTES,
  CATALOGUE_SNAPSHOT_MAX_BYTES,
  CATALOGUE_LABEL_MAX_BYTES,
  CATALOGUE_LABEL_PREFIX_MAX_BYTES,
  CATALOGUE_ID_MAX_BYTES,
  CATALOGUE_PART_MAX_ROWS,
  CATALOGUE_SNAPSHOT_MAX_PARTS,
  CATALOGUE_DELTA_MAX_ENTRIES,
  CATALOGUE_RECORD_MAX_BYTES,
  TERMINAL_INPUT_MAX_BYTES,
  TERMINAL_OUTPUT_COALESCE_BYTES,
  canonicalTrunkJson,
  signTrunkBytes,
  verifyTrunkBytes,
  signTrunkAuthPayload,
  verifyTrunkAuthPayload,
  isTrunkRecord,
  type TrunkEnvelope,
  type TrunkChallenge,
  type TrunkAuthPayload,
  type TrunkHelloRecord,
  type TrunkAuthRecord,
  type TrunkReadyRecord,
  type AuthorityRenewRecord,
  type StateBeginRecord,
  type StatePartRecord,
  type StateEndRecord,
  type StateAppliedRecord,
  type StateActiveRecord,
  type PropGrantRecord,
  type TrunkStateRecord,
  type InstanceBindRecord,
  type InstanceBoundRecord,
  type InstanceRevokedRecord,
  type TrunkInstanceRecord,
  type TrunkLinkRecord,
  type InventoryHostKind,
  type CatalogueInstanceStatus,
  type CatalogueOperabilityReason,
  type CatalogueSessionRow,
  type CatalogueWireRow,
  type CatalogueSnapshotPart,
  type CatalogueSnapshotEnd,
  type CatalogueDelta,
  type TrunkCatalogueRecord,
  type TrunkTerminalRecord,
  type TrunkExtensionRecord,
  type TrunkRecord
} from "./types.js";
export {
  projectCatalogueRow,
  projectJoinedCatalogueRow,
  projectBoundedCatalogue,
  stripCatalogueLabel,
  jcsEscapedLength,
  boundCatalogueLabel,
  sanitizeDisplayScalar,
  containsForbiddenLocalField,
  isInternalCompanionNativeId,
  isCanonicalCatalogueSid,
  nativeCatalogueSid,
  presenceCatalogueSid,
  type ProjectJoinedRowInput
} from "./catalogue.js";
export { rowAbilities, type RowAbilities, type RowFacts } from "./row-abilities.js";
export {
  catalogueRowsEqual,
  planCatalogueUpdate,
  type CatalogueProjection,
  type CataloguePlan
} from "./catalogue-plan.js";
export {
  resolveExclusionsDir,
  resolveExclusionsFilePath,
  resolveCatalogueIdsFilePath,
  readExclusions,
  isSidExcluded,
  validateSessionTarget,
  setSessionExcluded,
  clearSessionExcluded,
  linkExclusionAlias,
  writeCatalogueIdsIndex,
  withExclusionShareAllowed,
  type StoredExclusionEntry,
  type StoredExclusionsFile,
  type ExclusionsLocationOptions,
  type ExclusionMutationOptions,
  type ExclusionReadResult,
  type ExclusionMutationResult,
  type ShareAllowedResult
} from "./exclusions.js";
export {
  CATALOGUE_DEFAULT_POLL_INTERVAL_MS,
  CATALOGUE_DEFAULT_COALESCE_WINDOW_MS,
  CATALOGUE_DEFAULT_PRESENCE_FRESHNESS_MS,
  defaultListNativeInventoryForRemote,
  createCatalogueProjector,
  type RemoteNativeSessionSnapshot,
  type RemoteNativeInventory,
  type RemoteNativeInventoryReader,
  type CatalogueTimerHandle,
  type CatalogueClock,
  type CatalogueAuditEvent,
  type CatalogueUnavailableReason,
  type CatalogueUnavailableEvent,
  type CatalogueEmitMessage,
  type ResolvedOpenTarget,
  type RefusedOpenTarget,
  type ResolveOpenResult,
  type CatalogueProjectorOptions,
  type CatalogueProjector
} from "./catalogue-watch.js";
export {
  NODE_KEY_FILE,
  NODE_KEY_DIR,
  resolveNodeKeyDir,
  nodeKeyFingerprint,
  loadNodeKey,
  readNodeKeyStatus,
  generateNodeKey,
  deleteNodeKey,
  type NodeKeyLoadResult,
  type NodeKeyStatus,
  type NodeKeyOptions
} from "./node-key.js";
export {
  KEYRING_DIR,
  KEYRING_NODE_FILE,
  KEYRING_WRITE_LOCK_FILE,
  isKeyId,
  loadKeyring,
  loadKey,
  listKeyIds,
  generateDefaultKey,
  rotateKey,
  readPublicNodeIdentity,
  type KeyPairPem,
  type KeyringOptions,
  type KeyringKey,
  type KeyringLoadResult,
  type KeyLoadResult,
  type KeyCreateRefusal,
  type KeyCreateResult,
  type NodePublicIdentityResult
} from "./keyring.js";
export {
  REMOTE_CONTROL_VERBS,
  REMOTE_CONTROL_GATED_VERBS,
  REMOTE_CONTROL_GROUP,
  isRemoteControlVerb,
  defaultIsInteractive,
  remoteControlUnknownMessage,
  remoteControlKillFlagFile,
  setRemoteControlKillFlag,
  readRemoteControlKillFlag,
  clearRemoteControlKillFlag,
  remoteControlDurableKill,
  RemoteControlKillNotDurable,
  runRemoteControlVerb,
  runRemoteControlVerbAsync,
  resolveNativeShareIdentity,
  type RemoteControlVerb,
  type RemoteControlResult,
  type RemoteControlRunOptions,
  type RemoteShareEnforcement,
  type RemoteControlDurableKillResult,
  type RemoteControlKillBye
} from "./service.js";
export {
  resolveFleetValve,
  classifyLaunchHost,
  buildFleetInventory,
  buildFleetInventoryFromRoot,
  type FleetValve,
  type InventoryRow,
  type FleetInventory
} from "./fleet-inventory.js";
export {
  MAX_CREDIT_WINDOW_RECORDS,
  MAX_CREDIT_WINDOW_BYTES,
  TrunkCreditManager,
  type CreditAvailability,
  type CreditLimits,
  type CreditUpdateResult
} from "./trunk-credit.js";
export {
  normalizeCatalogueSid,
  wireInstanceId,
  isWireInstanceId,
  wireNodeId,
  isWireNodeId
} from "./wire-ids.js";
export {
  extractRawEd25519PublicKeyBase64,
  formatWET2Fingerprint,
  loadLocalInstancePossession,
  readRevokedInstancesRegistry,
  persistRevokedInstancesRegistry,
  TrunkInstanceManager,
  type LocalInstancePossession,
  type InstanceActResult,
  type RevokedInstancesScopeEntry,
  type RevokedInstancesRegistryRead
} from "./trunk-instance.js";
export {
  TrunkClient,
  readLinkStatusFile,
  writeLinkStatusFile,
  type TrunkEnrolment,
  type TrunkClock,
  type TrunkConnectionHandlers,
  type TrunkConnection,
  type TrunkConnector,
  type CatalogueEmitEvent,
  type TrunkCatalogueSource,
  type TrunkChannelContext,
  type TrunkLinkTerminationCause,
  type TrunkTerminalConsumer,
  type TrunkInstanceBindPayload,
  type PreparedCatalogueRecord,
  type TrunkContractProvider,
  type TrunkAuditEvent,
  type TrunkLinkStatus,
  type TrunkClientOptions
} from "./trunk-client.js";
export {
  AUTHORITY_SYNC_DEADLINE_MS,
  AUTHORITY_MAX_REVOCATIONS,
  AUTHORITY_MAX_GRANTS,
  AUTHORITY_MAX_PARTS,
  AUTHORITY_PART_MAX_ENTRIES,
  AUTHORITY_ENTRY_MAX_BYTES,
  AUTHORITY_PART_MAX_BYTES,
  AUTHORITY_RECORD_MAX_BYTES,
  AUTHORITY_ID_MAX_BYTES,
  AUTHORITY_MESH_TENANT_MAX_BYTES,
  AUTHORITY_GRANT_MAX_KINDS,
  AUTHORITY_KIND_MAX_BYTES,
  AUTHORITY_REVOKED_ACTORS,
  isUnescapedAsciiToken,
  isIsoUtc24Timestamp,
  AuthoritySyncStager,
  type AuthorityRevokedActor,
  type AuthorityRevocationEntry,
  type AuthorityGrantEntry,
  type TrunkAuthorityState,
  type AuthoritySyncStagerOptions,
  type AuthorityStagerStepResult,
  type AuthorityStagerEndResult
} from "./trunk-authority.js";
export {
  TERMINAL_OUTPUT_COALESCE_MS,
  TERMINAL_OUTPUT_POLL_INTERVAL_MS,
  TERMINAL_OUTPUT_MAX_RANGES,
  CoalescedRangeIndex,
  segmentSingleChunk,
  TerminalOutputAssembler,
  type NativeOutputChunk,
  type NativeReplayGap,
  type CoalescedRange,
  type TermOutProposal,
  type TerminalOutputAssemblerOptions
} from "./terminal-output.js";
export {
  TERMINAL_BRIDGE_DEFAULT_READ_TIMEOUT_MS,
  defaultConnectNativeObserverClient,
  createTerminalBridge,
  type NativeObserverSessionState,
  type NativeObserverAttachment,
  type NativeObserverReplay,
  type NativeTerminalObserverClient,
  type TerminalBridgeClock,
  type TerminalBridgeAuditEvent,
  type TerminalBridgeOptions,
  type TerminalBridge
} from "./terminal-bridge.js";
export {
  openTerminalInputLog,
  purgeStaleIncarnationLogs,
  type InputLogEntryResult,
  type InputLogEntry,
  type EpochEndReason,
  type EpochStatus,
  type ClassifyInSeqResult,
  type ReplayAfterResult,
  type TerminalInputLog
} from "./terminal-input-log.js";
export {
  isAllowlistedTerminalReply,
  createTerminalReplyFilter,
  type TerminalReplyClock,
  type TerminalReplyCheckResult,
  type TerminalReplyFilter
} from "../../../../terminal/index.js";
export {
  REMOTE_CONTROL_ACTIVITY_WINDOW_MS,
  REMOTE_CONTROL_IDLE_TIMEOUT_MS,
  REMOTE_CONTROL_GRACE_TIMEOUT_MS,
  REMOTE_CONTROL_WATCH_INTERVAL_MS,
  TERMINAL_CONTROL_PORT_TIMEOUT_MS,
  defaultConnectNativeControlPort,
  createTerminalInput,
  type TerminalChannelCloseReason,
  type TerminalControlLease,
  type TerminalControlAcquireResult,
  type TerminalControlPort,
  type TerminalControlPortFactory,
  type TerminalInputClock,
  type TerminalInputAuditEvent,
  type TerminalInputOptions,
  type TerminalInputChannelAttachment,
  type TerminalInputModule
} from "./terminal-input.js";
export {
  SHARE_MODE_OPT_IN,
  SHARE_ALLOWLIST_FILENAME,
  resolveShareMode,
  resolveShareAllowlistFilePath,
  readShareAllowlist,
  readShareOptIn,
  readShareOptInTuple,
  withShareGateDecision,
  mintShareRevision,
  isShareOptedIn,
  isShareEntryOptedIn,
  validateAgainstAllowlist,
  setShareOptIn,
  clearShareOptIn,
  revokeAllShareOptIns,
  type StoredShareOptInEntry,
  type StoredShareAllowlistFile,
  type ShareTriple,
  type ShareAllowlistOptions,
  type ShareAllowlistReadResult,
  type ShareOptInResult,
  type ShareOptOutResult,
  type ShareRevokeAllResult,
  type ShareGateResult,
  type ShareGateDecision,
  type ShareGateFailureReason
} from "./share-allowlist.js";
export {
  denyAllRunnerAuthority,
  askRunnerAuthority,
  type RunnerAuthorityCheck,
  type RunnerAuthorityDecision,
  type RunnerAuthorityRefusal,
  type RunnerAuthorityRequest
} from "./runner-authority.js";
export {
  SERVING_STATE_FILENAME,
  resolveShareServingStatePath,
  readRemoteControlServingState,
  disableRemoteControlServing,
  enableRemoteControlServing,
  type ServingDisabledReason,
  type ServingStateRead,
  type StoredServingState
} from "./serving-state.js";
export {
  SHARE_REVOCATION_ACK_TIMEOUT_MS,
  SHARE_REVOCATION_POLL_INTERVAL_MS,
  SHARE_REVOCATION_WATCH_INTERVAL_MS,
  resolveShareRevocationSignalPath,
  resolveShareRevocationAckPath,
  typeShareRevocationSignal,
  createShareRevocationController,
  revokeSessionShare,
  type ShareRevocationSignal,
  type ShareRevocationAck,
  type ShareRevocationResult,
  type ShareRevocationController,
  type ShareRevocationControllerOptions,
  type RevokeSessionShareOptions
} from "./share-revocation.js";
export {
  REMOTE_UP_ENROLMENT_ENV,
  resolveRemoteUpPaths,
  validateRemoteUpEndpoints,
  productionEnvironmentVariableNames,
  OWNER_ACCESS_WARNING,
  ownerAccessWarningLines,
  createEmptyCatalogueSource,
  createRemoteUpRunner,
  REMOTE_DRAIN_MAX_MS,
  type RemoteDrainReport,
  type RemoteUpEnrolment,
  type RemoteUpEndpointCheck,
  type RemoteUpEndpointRefusal,
  type RemoteUpPathsResult,
  type RemoteUpPathsOptions,
  type RemoteUpRunnerOptions,
  type RemoteUpRunnerStatus,
  type RemoteUpRunner
} from "./up-runner.js";
export {
  createRemoteUpNativeEffects,
  type RemoteUpCatalogue,
  type RemoteUpNativeEffects,
  type RemoteUpNativeEffectsOptions
} from "./up-native-effects.js";
export {
  createWebSocketTrunkConnector,
  type WebSocketLike,
  type WebSocketFactory,
  type WebSocketTrunkConnectorOptions
} from "./trunk-websocket.js";
export {
  STATIC_CONTRACT_CATALOGUE_RECORD_MAX_BYTES,
  STATIC_CONTRACT_SIGNALLING_RECORD_MAX_BYTES,
  createStaticTrunkContractProvider,
  type StaticTrunkContractProviderOptions
} from "./trunk-contract.js";
export {
  CLOCK_CONTINUITY_TICK_MS,
  readProcUptime,
  defaultMonoNow,
  defaultBootNow,
  createLeaseDeadlineClock,
  type ClockSource,
  type LeaseDeadlineClockOptions,
  type LeaseDeadlineClock,
  type ClockContinuityResult,
  type AuthorityRenewalRefusal,
  type AuthorityRenewalResult
} from "./lease-deadline.js";
export {
  REMOTE_QUALIFIED_CLOCK_FILENAME,
  QUALIFIED_CLOCK_ANCHOR_VERSION,
  resolveQualifiedClockPath,
  publishQualifiedClockAnchor,
  readPublishedQualifiedClock,
  clearQualifiedClockAnchor,
  type QualifiedClockAnchorOptions,
  type PublishQualifiedClockAnchorOptions,
  type PublishQualifiedClockAnchorResult,
  type PublishedQualifiedClockRead
} from "./qualified-clock-anchor.js";
export {
  REMOTE_TRUNK_PONG_ANCHOR_FILENAME,
  resolveTrunkPongAnchorPath,
  readTrunkPongAnchorBootMs,
  publishTrunkPongAnchorBootMs,
  clearTrunkPongAnchor
} from "./trunk-pong-anchor.js";
export {
  CHRONY_TRACKING_COMMAND,
  CHRONY_TRACKING_MAX_REF_AGE_MS,
  CHRONY_TRACKING_TIMEOUT_MS,
  CLOCK_SAMPLE_MAX_CACHE_MS,
  createChronyClockSampler,
  readChronyUtcErrorBoundMs,
  qualifiedNativeClockSources,
  readQualifiedNativeClock,
  type ChronyBoundRead,
  type ChronyClockSamplerOptions,
  type QualifiedClockSampler,
  type QualifiedNativeClockOptions
} from "./qualified-native-clock.js";
export {
  MAX_UTC_ERROR_MS,
  CLOCK_RATE_GUARD,
  CLOCK_READ_GUARD_MS,
  readQualifiedClockSample,
  localBootDeadline,
  checkQualifiedClock,
  type QualifiedClockSample,
  type QualifiedClockRefusal,
  type QualifiedClockSampleResult,
  type QualifiedClockSources,
  type QualifiedClockCheck
} from "./qualified-clock.js";
export {
  AUTHORITY_IDS_VERSION,
  isCanonicalDecimalString,
  isShareRevision,
  isAbsoluteDeadlineMs,
  serializeAuthorityIds,
  parseAuthorityIds,
  type RemoteAuthorityIds,
  type RemoteRunnerAuthorityIds,
  type AuthorityIdsParseResult,
  type TrunkReadyAuthority,
  type AuthorityDeadlines
} from "./authority-ids.js";
export {
  parseTrunkReadyAuthority,
  readTrunkReadyAuthority,
  serializeTrunkReadyAuthority,
  type TrunkReadyAuthorityParseResult,
  type TrunkReadyRecordResult
} from "./ready-authority.js";
export {
  RUNNER_LOCK_FILENAME,
  RUNNER_LOCK_WAIT_MS,
  RUNNER_LOCK_POLL_MS,
  resolveRunnerLockPath,
  readRunnerLockOwner,
  acquireRunnerLock,
  type RunnerLockOwner,
  type RunnerLockHandle,
  type RunnerLockResult,
  type AcquireRunnerLockOptions
} from "./runner-lock.js";
export {
  REMOTE_RUNNER_RECORD_FILENAME,
  REMOTE_RUNNER_SOCKET_DIRNAME,
  REMOTE_RUNNER_SOCKET_FILENAME,
  REMOTE_RUNNER_SOCKET_MAX_PATH_BYTES,
  REMOTE_RUNNER_SOCKET_UNAVAILABLE,
  REMOTE_RUNNER_STARTUP_TIMEOUT_MS,
  remoteRunnerSocketPath,
  remoteRunnerRecordPath,
  readRemoteRunnerRecord,
  writeRemoteRunnerRecord,
  clearRemoteRunnerRecord,
  prepareRemoteRunnerSocketDir,
  sendRemoteRunnerControl,
  spawnRemoteRunnerWorker,
  reportRemoteRunnerStartup,
  describeLastWorkerVerdict,
  remoteRunnerHost,
  type RemoteRunnerControlRequest,
  type RemoteRunnerControlResponse,
  type RemoteRunnerRecord,
  type RemoteRunnerWorkerSpawnOptions,
  type RemoteRunnerWorkerStartup
} from "./runner-control.js";
export {
  runRemoteRunnerWorkerCli,
  startRemoteRunnerWorker,
  type RemoteRunnerWorkerOptions,
  type RemoteRunnerWorkerResult
} from "./runner-worker.js";
export {
  RUNNER_AUTHORITY_FILENAME,
  resolveRunnerAuthorityPath,
  publishRunnerAuthority,
  readRunnerAuthority,
  isRunnerAuthorityCurrent,
  invalidateRunnerAuthority,
  runnerAuthorityHost,
  type RunnerAuthorityRecord,
  type RunnerAuthorityState,
  type RunnerAuthorityQuery,
  type RunnerAuthorityStoreOptions
} from "./runner-authority-store.js";
export {
  createNativeEffectGate,
  createRunnerEffectGate,
  type NativeEffectGateOptions,
  type NativeEffectGateRefusal
} from "./native-effect-gate.js";
export {
  parseReadyGenerationAuthority,
  createDeadlineFloor,
  checkAuthorityRenewal,
  buildAuthorityRenewRecord,
  type GenerationAuthority,
  type HardDeadline,
  type GenerationAuthorityRefusal,
  type GenerationAuthorityParse,
  type DeadlineFloor,
  type RenewalCheck
} from "./generation-authority.js";
export {
  readRemoteControlStatus,
  remoteControlStatusLine,
  type RemoteControlStatus,
  type RemoteControlStatusOptions,
  type RemoteStatusRunner,
  type RemoteStatusShare
} from "./status.js";
