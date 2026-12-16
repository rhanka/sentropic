export const remoteMounts = {
  clusterMesh: { path: '/', mounts: { '/apps': '/' } },
  enrolment: '/enrolment/v1',
  siteLogin: { path: '/auth', stepUp: { method: 'POST', path: '/auth/step-up' } },
  trunk: '/trunk/v1',
} as const;

export interface ClusterMeshMountPort<Router> {
  mount(
    root: Router,
    options: typeof remoteMounts.clusterMesh & {
      readonly modules: { readonly '/apps': EnrolmentModulePort<Router> };
    },
  ): void;
}

export interface EnrolmentModulePort<Router> {
  readonly path: typeof remoteMounts.enrolment;
  createRouter(): Router;
}

export interface SiteLoginPort<Router, Session> {
  mount(root: Router, routes: typeof remoteMounts.siteLogin): void;
  authorizeWebSocket(request: Request): Promise<Session | null>;
}

// TODO(pin): this port is implemented by `@sentropic/auth-hono/site-login`
// 0.19.0, which is not published yet. Pin that exact version here, in
// apps/remote/package.json, once it is on the registry: it is the release that
// ships the step-up ceremony and `consumeStepUpProof({ ..., binding })`.
// Monday consumes proofs with `binding = { kind: 'connection', value:
// connectionId }`, so the implementation must keep the grant on the live
// browser connection and never as a session-wide flag.

export interface TrunkUpgradePort<Server> {
  install(server: Server, path: typeof remoteMounts.trunk): void;
}

export interface AuditSinkPort<Receipt> {
  isReady(): boolean | Promise<boolean>;
  append(receipt: Receipt): Promise<void>;
}

/** Frozen `@sentropic/auth-hono/site-login` 0.19.0 step-up contract types (MONDAY.md §2.4). */
export type StepUpPurpose = 'operate-acquire' | 'enrol-approve' | 'anomaly-step-up';

export type StepUpBinding =
  | { readonly kind: 'connection'; readonly value: string }
  | { readonly kind: 'pop-jkt'; readonly value: string };

export interface ConsumedStepUpJtiRecord {
  readonly siteSessionId: string;
  readonly userId: string;
  readonly purpose: StepUpPurpose;
  readonly targetId: string;
  readonly binding: StepUpBinding;
  readonly consumedAtMs: number;
  readonly expiresAtMs: number;
}

export interface StepUpAuthorization {
  readonly jti: string;
  readonly binding: StepUpBinding;
  readonly expiresAt: number;
}

export type StepUpProofErrorCode =
  | 'step-up-required'
  | 'step-up-target-mismatch'
  | 'step-up-already-consumed'
  | 'step-up-expired'
  | 'step-up-store-unavailable';

export type StepUpRefusalReason = StepUpProofErrorCode;

export interface StepUpConsumeRequest {
  readonly siteSessionId: string;
  readonly userId: string;
  readonly purpose: StepUpPurpose;
  readonly targetId: string;
  readonly binding: StepUpBinding;
  readonly meshId?: 'remote-preprod' | 'remote-prod';
  readonly tenantId?: 'sentropic';
  readonly loginJti?: string;
}

export type StepUpConsumeResult =
  | {
      readonly ok: true;
      readonly jti: string;
      readonly binding: StepUpBinding;
      readonly expiresAtMs: number;
      readonly authorization: StepUpAuthorization;
    }
  | { readonly ok: false; readonly reason: StepUpRefusalReason };

export interface StepUpGatePort {
  consumeStepUpProof(request: StepUpConsumeRequest): Promise<StepUpConsumeResult>;
  isAvailable?(): boolean | Promise<boolean>;
}

export interface ConnectionControlGrant {
  readonly jti: string;
  readonly connectionId: string;
  readonly siteSessionId: string;
  readonly userId: string;
  readonly meshId: string;
  readonly tenantId: string;
  readonly grantedAtMs: number;
  readonly expiresAtMs: number;
  /** r4 §2.4: the grant is captured with the broker identity and fence at issuance. */
  readonly brokerGeneration: number;
  readonly bootId: string;
  readonly authorizationFence: number;
}

/** Canonical targetId builder for connection-bound `operate-acquire` step-up. */
export function buildOperateAcquireTargetId(
  meshId: string,
  connectionId: string,
  acquireChallengeId: string,
): string {
  return `${meshId}:${connectionId}:${acquireChallengeId}`;
}

/**
 * MONDAY.md r3 §2.4 recovery operations. Each clears **one** latch (§4.3.8).
 */
export type RecoveryOp = 'reactivate' | 'resume-after-unclean' | 'unquarantine';

/**
 * Frozen recovery targetId. r3/r4 embed `stateGeneration`, so a recovery whose
 * challenge predates a later kill can never match. The generation is rendered
 * with `toString(10)` — a canonical decimal string, never a JSON number.
 */
export function buildRecoveryTargetId(
  meshId: string,
  op: RecoveryOp,
  connectionId: string,
  recoveryChallengeId: string,
  stateGeneration: number | bigint,
): string {
  return `${meshId}:${op}:${connectionId}:${recoveryChallengeId}:${stateGeneration.toString(10)}`;
}

/** The exact `acr` accepted at login and at step-up (§2.4). No other value. */
export const passkeyFreshAcr = 'urn:sentropic:loa:passkey-fresh';

/** The exact `Origin`-free ACR comparison: strict string equality. */
export function isPasskeyFreshAcr(acr: string | undefined): boolean {
  return acr === passkeyFreshAcr;
}
