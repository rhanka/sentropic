import type { EnrolmentSecurityConfig } from './config.js';
import type {
  EnrolmentRecord,
  HabitProfile,
  NewEnrolmentRecord,
  NewInstanceIdentity,
  PropagationAllowRule,
  PropagationUserGrant,
  ReviewClock,
} from './types.js';

// Dialect-neutral SQL surface shared by the PostgreSQL and SQLite adapters.
// Placeholders are always `?`; the PostgreSQL adapter rewrites them to `$n`.

export interface EnrolmentSqlSession {
  all(
    sql: string,
    params?: readonly unknown[],
  ): Promise<Record<string, unknown>[]>;
  run(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ changes: number }>;
}

export interface EnrolmentSqlAdapter extends EnrolmentSqlSession {
  /**
   * Runs a multi-statement DDL script inside the adapter's own committed
   * scope (PostgreSQL wraps it with BEGIN / SET LOCAL search_path / COMMIT).
   */
  execDDL(sql: string): Promise<void>;
  /** Runs `operation` inside one transaction; nested calls join the outer one. */
  withTransaction<T>(operation: (session: EnrolmentSqlSession) => Promise<T>): Promise<T>;
  /** Qualifies a logical table name for the runtime dialect and schema. */
  qualify(table: string): string;
  /** Reports whether an error is a unique-constraint violation. */
  isUniqueViolation(error: unknown): boolean;
}

export class EnrolmentSchemaError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'EnrolmentSchemaError';
  }
}

export type EnrolmentUpsertResult =
  | { ok: true }
  | { ok: false; code: 'duplicate-tuple' | 'duplicate-ref' | 'instance-quota-exceeded' };

export type InstanceBindResult =
  | { ok: true }
  | {
      ok: false;
      code:
        | 'unknown-enrolment'
        | 'unknown-instance'
        | 'instance-quota-exceeded'
        | 'instance-already-bound'
        | 'instance-revoked'
        | 'enrolment-revoked';
    };

export type InstanceRevokeResult =
  | { ok: true }
  | { ok: false; code: 'unknown-enrolment' | 'unknown-instance' | 'already-revoked' };

export type StepUpJtiResult =
  | { ok: true }
  | { ok: false; code: 'step-up-already-consumed' | 'step-up-target-mismatch' };

export type RefreshNonceResult =
  | { ok: true }
  | { ok: false; code: 'refresh-nonce-replay' };

export type HabitCapacityResult = 'ok' | 'capacity-exceeded' | 'propagation-quota-exceeded';

export interface HabitScope {
  readonly meshId: string;
  readonly tenantId: string;
  readonly enrolmentRef: string;
}

export interface StepUpJtiInput {
  readonly jti: string;
  readonly purpose: string;
  readonly targetId: string;
  readonly siteSessionId: string;
  readonly userId: string;
  readonly consumedAt: string;
  readonly expiresAt: string;
}

/**
 * A clause 12 proof as minted server-side by site-login (RM-L) after verifying
 * the fresh ID token, plus the assurance that verification produced. Carries
 * exactly the canonical wire fields (`client`/`tenantId` bind the RP client and
 * the tenant) and nothing the browser may assert. RM-E accepts a proof only when
 * an identical minted row exists under its `jti`.
 */
export interface MintedStepUpProof {
  readonly jti: string;
  readonly purpose: string;
  readonly targetId: string;
  readonly siteSessionId: string;
  readonly userId: string;
  readonly client: string;
  readonly tenantId: string;
  readonly acr: string;
  readonly amr: readonly string[];
  /** Authentication instant (`authTime` epoch seconds, rendered as ISO). */
  readonly authTime: string;
  /** Instant this authority recorded the mint. */
  readonly stepUpIssuedAt: string;
  /** Proof expiry (`expiresAt` epoch milliseconds, rendered as ISO). */
  readonly expiresAt: string;
}

export type RegisterMintedProofResult =
  | { ok: true }
  | { ok: false; code: 'step-up-proof-duplicate-jti' };

export interface RefreshNonceInput {
  readonly enrolmentRef: string;
  readonly nonceId: string;
  readonly expiresAt: string;
  readonly consumedAt: string;
}

export interface BlacklistInput {
  readonly publicKey: string;
  readonly fingerprint: string;
  readonly revokedAt: string;
  readonly reason: string;
}

export interface EnrolmentTuple {
  readonly meshId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly nodeId: string;
}

export interface AllowRuleInput {
  readonly meshId: string;
  readonly tenantId: string;
  readonly fromMeshId: string;
  readonly fromTenantId: string;
  readonly resourceKinds: readonly string[];
  readonly updatedAt: string;
}

export interface UserGrantInput {
  readonly meshId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly fromMeshId: string;
  readonly fromTenantId: string;
  readonly validated: boolean;
  readonly updatedAt: string;
}

export interface CeremonyInstanceInput {
  readonly instanceId: string;
  readonly instancePublicKey: string;
  readonly instanceFingerprint: string;
}

export interface NewCeremonyRecord {
  readonly ceremonyRef: string;
  readonly meshId: string;
  readonly endpoint: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly nodeId: string;
  readonly publicKey: string;
  readonly fingerprint: string;
  readonly deviceName: string;
  readonly clientMeta: import('./types.js').ClientMetaTuple;
  readonly requestedUsages: readonly string[];
  readonly workspaceScope: string;
  readonly instances: readonly CeremonyInstanceInput[];
  readonly codeHash: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly pollNonce: string;
  readonly asn?: string;
  readonly country?: string;
}

export interface CeremonyRecord extends NewCeremonyRecord {
  readonly wrongAttempts: number;
  readonly status: 'pending' | 'approved' | 'denied';
  readonly approvedEnrolmentRef?: string;
}

export interface EnrolmentFieldPatch {
  readonly status?: import('./types.js').EnrolmentStatus;
  readonly stepUpRequired?: boolean;
  readonly stepUpChallengeId?: string | null;
  readonly stepUpSetAt?: string | null;
  readonly stepUpSnapshot?: import('./types.js').StepUpSnapshot | null;
  readonly anomalyAction?: string | null;
  readonly anomalySignalCodes?: readonly string[] | null;
  readonly anomalyLastEvaluatedAt?: string | null;
  readonly lastRefreshedAt?: string;
  readonly refreshExpiresAt?: string;
  readonly linkAuthExpiresAt?: string;
  readonly hardExpiresAt?: string;
  readonly revokedAt?: string | null;
  readonly revokedBy?: string | null;
}

export type RevokeRecordResult =
  | { ok: true; record: EnrolmentRecord }
  | { ok: false; code: 'unknown-enrolment' | 'already-revoked' };

export interface TenantBootstrapInput {
  readonly meshId: string;
  readonly tenantId: string;
  readonly subjectUserId: string;
  readonly nowIso: string;
  readonly personalWorkspaceId: string;
  readonly maxNodesPerUser?: number;
  readonly usagesEnabled?: readonly string[];
}

export interface TenantBootstrapResult {
  readonly created: boolean;
}

export interface TenantPolicy {
  readonly usagesEnabled: readonly string[];
  readonly maxNodesPerUser: number;
}

export interface FirstEnrolmentClock {
  readonly created: boolean;
  readonly firstEnrolledAt: string;
  readonly writeReviewAt: string;
}

/**
 * WET-2.2 clause 8 persistence port. Timestamps are ISO-8601 UTC strings.
 */
export interface EnrolmentStore {
  applySchema(): Promise<void>;
  transaction<T>(operation: (txStore: EnrolmentStore) => Promise<T>): Promise<T>;

  insertEnrolment(record: NewEnrolmentRecord): Promise<EnrolmentUpsertResult>;
  findEnrolment(enrolmentRef: string): Promise<EnrolmentRecord | null>;
  findEnrolmentByTuple(tuple: EnrolmentTuple): Promise<EnrolmentRecord | null>;
  bindInstance(
    enrolmentRef: string,
    instance: NewInstanceIdentity,
  ): Promise<InstanceBindResult>;
  revokeInstance(
    enrolmentRef: string,
    instanceId: string,
    revokedAt: string,
    revokedBy: string,
  ): Promise<InstanceRevokeResult>;

  consumeStepUpJti(input: StepUpJtiInput): Promise<StepUpJtiResult>;
  registerMintedStepUpProof(proof: MintedStepUpProof): Promise<RegisterMintedProofResult>;
  findMintedStepUpProof(jti: string): Promise<MintedStepUpProof | null>;
  sweepExpiredMintedStepUpProofs(nowIso: string): Promise<number>;
  sweepExpiredStepUpJtis(nowIso: string): Promise<number>;
  insertRefreshNonce(input: RefreshNonceInput): Promise<RefreshNonceResult>;
  countCommittedRefreshes(
    enrolmentRef: string,
    committedSinceIso: string,
  ): Promise<number>;
  sweepExpiredRefreshNonces(nowIso: string): Promise<number>;

  readHabitProfile(scope: HabitScope): Promise<HabitProfile>;
  insertKnownFingerprint(
    scope: HabitScope,
    entry: {
      clientFamily: string;
      platform: string;
      arch: string;
      firstSeenAt: string;
      lastSeenAt: string;
    },
  ): Promise<HabitCapacityResult>;
  touchKnownFingerprint(
    scope: HabitScope,
    key: { clientFamily: string; platform: string; arch: string },
    lastSeenAt: string,
  ): Promise<boolean>;
  insertKnownNetwork(
    scope: HabitScope,
    entry: {
      asn: string;
      country: string;
      firstSeenAt: string;
      lastSeenAt: string;
    },
  ): Promise<HabitCapacityResult>;
  touchKnownNetwork(
    scope: HabitScope,
    key: { asn: string; country: string },
    lastSeenAt: string,
  ): Promise<boolean>;
  recordLastObserved(
    scope: HabitScope,
    lastObserved: {
      observedAt: string;
      asn?: string;
      country?: string;
      clientMeta: {
        clientVersion: string;
        platform: string;
        arch: string;
      };
    },
  ): Promise<void>;
  wipeHabitProfile(scope: HabitScope): Promise<void>;
  sweepHabitRetention(nowIso: string): Promise<number>;

  blacklistPublicKey(input: BlacklistInput): Promise<void>;
  isPublicKeyBlacklisted(publicKey: string): Promise<boolean>;

  upsertPropagationAllowRule(input: AllowRuleInput): Promise<HabitCapacityResult>;
  removePropagationAllowRule(
    meshId: string,
    tenantId: string,
    fromMeshId: string,
    fromTenantId: string,
  ): Promise<boolean>;
  readPropagationRules(
    meshId: string,
    tenantId: string,
  ): Promise<PropagationAllowRule[]>;
  upsertPropagationUserGrant(input: UserGrantInput): Promise<HabitCapacityResult>;
  removePropagationUserGrant(
    meshId: string,
    tenantId: string,
    userId: string,
    fromMeshId: string,
    fromTenantId: string,
  ): Promise<boolean>;
  readPropagationUserGrants(
    meshId: string,
    tenantId: string,
    userId: string,
  ): Promise<PropagationUserGrant[]>;

  readStateRevision(meshId: string, tenantId: string): Promise<number>;
  advanceStateRevision(meshId: string, tenantId: string): Promise<number>;

  recordFirstEnrolment(nowIso: string): Promise<FirstEnrolmentClock>;
  readReviewClock(): Promise<ReviewClock | null>;

  // -- ceremonies (clauses 9-12) ----------------------------------------------
  insertCeremony(record: NewCeremonyRecord): Promise<{ ok: true } | { ok: false; code: 'duplicate-ref' }>;
  findCeremony(ceremonyRef: string): Promise<CeremonyRecord | null>;
  countPendingCeremonies(scope: {
    readonly nowIso: string;
    readonly meshId?: string;
    readonly publicKey?: string;
    readonly userId?: string;
  }): Promise<number>;
  sweepExpiredCeremonies(nowIso: string): Promise<number>;
  recordCeremonyWrongAttempt(ceremonyRef: string): Promise<number>;
  countCeremonyWrongAttempts(userId: string, sinceIso: string): Promise<number>;
  recordCeremonyWrongAttemptForUser(userId: string, ceremonyRef: string, attemptedAt: string): Promise<void>;
  setCeremonyPollNonce(ceremonyRef: string, pollNonce: string): Promise<void>;
  markCeremonyApproved(ceremonyRef: string, enrolmentRef: string): Promise<void>;
  markCeremonyDenied(ceremonyRef: string): Promise<void>;
  deleteCeremony(ceremonyRef: string): Promise<void>;

  // -- record mutation (clauses 17-18, 25-27) ----------------------------------
  updateEnrolmentFields(enrolmentRef: string, patch: EnrolmentFieldPatch): Promise<boolean>;
  /** Row-lock serialization point for concurrent writers; false when unknown. */
  lockEnrolment(enrolmentRef: string): Promise<boolean>;
  revokeEnrolmentRecord(
    enrolmentRef: string,
    input: { readonly revokedAt: string; readonly revokedBy: string; readonly reason: string },
  ): Promise<RevokeRecordResult>;
  supersedeEnrolmentRecord(
    enrolmentRef: string,
    input: { readonly revokedAt: string; readonly revokedBy: string },
  ): Promise<RevokeRecordResult>;
  listEnrolmentsForUser(meshId: string, tenantId: string, userId: string): Promise<EnrolmentRecord[]>;
  listNonRevokedEnrolments(): Promise<EnrolmentRecord[]>;
  markExpiryWarningFired(enrolmentRef: string, thresholdDays: number, firedAt: string): Promise<boolean>;

  // -- tenant bootstrap and policy (clauses 1, 13-16, §5.2) ---------------------
  bootstrapTenant(input: TenantBootstrapInput): Promise<TenantBootstrapResult>;
  hasTenant(meshId: string, tenantId: string): Promise<boolean>;
  findTenantMemberRole(meshId: string, tenantId: string, userId: string): Promise<string | null>;
  findWorkspaceOwner(meshId: string, tenantId: string, workspaceId: string): Promise<string | null>;
  readTenantPolicy(meshId: string, tenantId: string): Promise<TenantPolicy | null>;
  setTenantUsageEnabled(meshId: string, tenantId: string, usage: string, enabled: boolean, nowIso: string): Promise<void>;
}

export interface EnrolmentStoreOptions {
  /** Applies migrations only up to this version (test and migration aid). */
  readonly migrationsThrough?: number;
  /** Overrides the security config used for habit caps and retention. */
  readonly config?: EnrolmentSecurityConfig;
  /** Days between the first approval and the §5.5 write review. */
  readonly writeReviewDays?: number;
}
