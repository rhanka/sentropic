// @sentropic/cluster-mesh replay-guard entry point (R24, RG1-RG4).

export {
  DEFAULT_PURGE_BATCH_SIZE,
  DEFAULT_REPLAY_MAX_IDENTIFIER_LENGTH,
  DEFAULT_REPLAY_SAFETY_MARGIN_SEC,
  DEFAULT_REPLAY_WINDOW_SEC,
  ReplayGuardConfigError,
  ReplayGuardUnavailableError,
  assertReplayGuardConfigured,
  resolveReplayPolicy,
  type ReplayDecision,
  type ReplayGuard,
  type ReplayMetricsSnapshot,
  type ReplayOutcome,
  type PeriodicPurgeHandle,
  type ReplayPolicy,
  type ReplaySqlSession,
  type ResolvedReplayPolicy,
  type VerifiedReplayProof,
} from './contract.js';
export {
  digestReplayIdentifier,
  evaluateReplayFreshness,
  isValidVerifiedReplayProof,
  parseCanonicalReplayTimestampMs,
  replayExpiresAtMs,
  type ReplayFreshness,
} from './freshness.js';
export {
  REPLAY_CLOCK_TABLE,
  REPLAY_LEDGER_DDL,
  REPLAY_LEDGER_TABLE,
  REPLAY_META_TABLE,
  REPLAY_POLICY_TABLE,
  REPLAY_SCHEMA_VERSION,
} from './schema.js';
export {
  createPostgresReplayGuard,
  type PgReplayClient,
  type PgReplayPool,
  type PgReplayQueryResult,
  type PostgresReplayGuardOptions,
} from './postgres.js';
export {
  runReplayGuardConformance,
  type ReplayGuardConformanceTarget,
} from './conformance.js';
