// @sentropic/cluster-mesh node-enrolment entry point (RM-E, WET-2.2).

export {
  DEFAULT_ENROLMENT_SECURITY_CONFIG,
  EnrolmentConfigError,
  type EnrolmentEdgeClientIpMode,
  type EnrolmentSecurityConfig,
  parseEnrolmentSecurityConfig,
} from './config.js';
export {
  createPostgresEnrolmentAdapter,
  type PgEnrolmentClient,
  type PgEnrolmentPool,
  type PgEnrolmentQueryResult,
  type PostgresEnrolmentAdapterOptions,
} from './adapter-postgres.js';
export {
  createSqliteEnrolmentAdapter,
  type SqliteEnrolmentDb,
} from './adapter-sqlite.js';
export {
  ENROLMENT_MIGRATIONS,
  ENROLMENT_SCHEMA_VERSION,
  ENROLMENT_TABLE_PREFIX,
  type EnrolmentMigration,
} from './store-schema.js';
export {
  EnrolmentSchemaError,
  type AllowRuleInput,
  type BlacklistInput,
  type EnrolmentSqlAdapter,
  type EnrolmentSqlSession,
  type EnrolmentStore,
  type EnrolmentStoreOptions,
  type EnrolmentTuple,
  type EnrolmentUpsertResult,
  type FirstEnrolmentClock,
  type HabitCapacityResult,
  type HabitScope,
  type InstanceBindResult,
  type InstanceRevokeResult,
  type RefreshNonceInput,
  type RefreshNonceResult,
  type StepUpJtiInput,
  type StepUpJtiResult,
  type UserGrantInput,
} from './store-contract.js';
export { createEnrolmentStore } from './store.js';
export {
  ENROLMENT_MAX_INSTANCES_PER_RECORD,
  ENROLMENT_USAGES,
  PROPAGATION_MAX_GRANT_TUPLES,
  clientFamilyOf,
  enrolmentFingerprint,
  type ApprovalRecord,
  type ClientMetaTuple,
  type EnrolmentActor,
  type EnrolmentRecord,
  type EnrolmentSignalSource,
  type EnrolmentStatus,
  type EnrolmentUsage,
  type HabitProfile,
  type InstanceIdentity,
  type KnownFingerprintEntry,
  type KnownNetworkEntry,
  type LastObserved,
  type NewEnrolmentRecord,
  type NewInstanceIdentity,
  type PropagationAllowRule,
  type PropagationUserGrant,
  type ReviewClock,
  type StepUpSnapshot,
} from './types.js';
