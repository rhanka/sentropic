export {
  conductorFor,
  conductorView,
  type ConductorCandidate,
  type ConductorForOptions,
  type ConductorResolution,
  type ConductorView
} from "./conductor.js";

export {
  appendConductorClaim,
  listConductorClaims,
  activeConductorClaims,
  foldActiveClaims,
  reassertHeldConductorClaim,
  CLAIM_CONFLICT_CODE,
  OPERATOR_GRANT_ASSURANCE,
  LEGACY_CLAIM_ASSURANCE,
  LEGACY_CLAIM_CUTOFF_FILE,
  readLegacyClaimCutoff,
  isQualifiedLegacyClaim,
  DEFAULT_GRANT_TTL_MS,
  MAX_GRANT_TTL_MS,
  type ClaimReassertResult,
  type ConductorClaimEvent,
  type ConductorGrantAssurance,
  type ConductorSeatAssurance,
  type LegacyClaimCutoff,
  type ConductorGrantorRef,
  type ConductorGranteeRef
} from "./claims.js";

export {
  grantConductorSeat,
  revokeConductorSeat,
  preflightGrantConductorSeat,
  assertOperatorGrantorAuthority,
  resolveActiveOperatorGrant,
  captureLegacyClaimCutoff,
  type GrantConductorSeatInput,
  type PreflightGrantConductorSeatInput,
  type RevokeConductorSeatInput
} from "./operator-seat-grant.js";

export {
  transferConductorSeat,
  resolveSeatWorkspace,
  resolveConductorGrantor,
  type TransferConductorSeatInput,
  type TransferConductorSeatResult
} from "./seat-conductor.js";

export {
  reassertAttachment,
  liveWorkspaceInstances,
  REASSERT_MAX_ATTEMPTS,
  type ReassertResult,
  type ReassertSession,
  type ReassertPorts
} from "./reassert.js";

export {
  recommendConductorLaunch,
  conductorLaunchCheck,
  type ConductorLaunchRecommendation,
  type ConductorLaunchCheckOpts,
  type ConductorLaunchCheckResult,
  type RecommendConductorLaunchOpts,
  type StalledItem
} from "./launch-check.js";

export {
  recordSpawnRequest,
  lastSpawnRequestAt,
  spawnAllowed,
  type SpawnRequestEvent,
  type SpawnAllowedOpts
} from "./spawns.js";
