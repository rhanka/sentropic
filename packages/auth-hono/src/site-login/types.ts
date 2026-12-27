import type { Hono } from 'hono';

/** Absolute, non-sliding site session. Never refreshed on read. */
export interface SiteLoginSession {
  readonly siteSessionId: string;
  readonly site: string;
  readonly meshId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly acr: string;
  readonly amr: readonly string[];
  readonly authTime: number; // epoch seconds
  readonly loginJti: string;
  readonly issuedAt: number; // epoch ms
  readonly expiresAt: number; // epoch ms — absolute 8h default, never sliding
}

/**
 * Request-bound step-up purposes. `site-login` is deliberately absent: an initial
 * login ceremony is never accepted as an approval or anomaly proof.
 */
export type StepUpPurpose = 'operate-acquire' | 'enrol-approve' | 'enrol-deny' | 'anomaly-step-up';

/**
 * What a step-up proof authorizes, beyond its own `{ purpose, targetId }`:
 * the exact browser connection (Monday) or the proof-of-possession key
 * thumbprint (reserved). A consumed proof is valid ONLY for the binding it was
 * consumed with — never for the whole site session.
 */
export type StepUpBinding =
  | { readonly kind: 'connection'; readonly value: string }
  | { readonly kind: 'pop-jkt'; readonly value: string };

/**
 * How a step-up ceremony may be initiated. `'route'` (default) keeps
 * `POST <mount>/step-up` accepting client bodies; `'programmatic'` disables
 * that route (`404 step_up_route_disabled`) so a ceremony can start only
 * through `SiteLoginHandle.beginStepUp` with server-derived input.
 */
export type StepUpInitiation = 'route' | 'programmatic';

/** Server-derived step-up initiation input for `beginStepUp`. */
export interface BeginStepUpInput {
  readonly purpose: StepUpPurpose;
  readonly targetId: string;
  readonly returnTo: string;
}

/** Single-use proof bound to `{ siteSessionId, userId, purpose, targetId }`. */
export interface StepUpProof {
  readonly jti: string;
  readonly purpose: StepUpPurpose;
  readonly targetId: string;
  readonly siteSessionId: string;
  readonly userId: string;
  readonly client: string;
  readonly tenantId: string;
  readonly authTime: number; // epoch seconds
  /** Verified ID token issuance for the enrollment authority, epoch seconds. */
  readonly tokenIssuedAt?: number;
  readonly expiresAt: number; // epoch ms
}

/** What the caller may grant once, for one binding, after consuming a proof. */
export interface StepUpAuthorization {
  readonly jti: string;
  readonly binding: StepUpBinding;
  readonly expiresAt: number; // epoch ms — never beyond the site session
}

/** Durable single-use row handed to the store alongside its `jti`. */
export interface ConsumedStepUpJtiRecord {
  readonly siteSessionId: string;
  readonly userId: string;
  readonly purpose: StepUpPurpose;
  readonly targetId: string;
  readonly binding: StepUpBinding;
  readonly consumedAtMs: number;
  readonly expiresAtMs: number;
}

export interface StepUpJtiStore {
  /** Atomically mark `jti` consumed. `false` means it was already consumed. */
  markConsumed(jti: string, record?: ConsumedStepUpJtiRecord): Promise<boolean>;
}

export interface SiteSessionRevocationStore {
  /** Retain the revocation through the absolute cookie expiry (epoch ms). */
  revoke(siteSessionId: string, expiresAt: number): Promise<void>;
  isRevoked(siteSessionId: string): Promise<boolean>;
}

export type StepUpProofErrorCode =
  | 'step-up-required'
  | 'step-up-target-mismatch'
  | 'step-up-already-consumed'
  | 'step-up-expired'
  | 'step-up-store-unavailable';

export interface ConsumeStepUpProofInput {
  readonly siteSessionId: string;
  readonly userId: string;
  readonly purpose: StepUpPurpose;
  readonly targetId: string;
  readonly binding: StepUpBinding;
}

export type ConsumeStepUpProofResult =
  | {
      readonly ok: true;
      readonly proof: StepUpProof;
      readonly authorization: StepUpAuthorization;
    }
  | { readonly ok: false; readonly code: StepUpProofErrorCode };

export interface SiteLoginPolicy {
  readonly site: string; // e.g. 'remote' | 'pages'
  readonly publicOrigin: string; // canonical https://<host>
  readonly meshId: string; // e.g. 'remote-preprod' | 'remote-prod'
  readonly tenantId: string; // 'sentropic'
  readonly issuer: string; // e.g. 'https://auth.sent-tech.ca'
  readonly clientId: string; // 'remote'
  readonly clientSecret: string;
  readonly redirectUri: string; // `${publicOrigin}/auth/callback`
  readonly cookieName: `__Host-${string}`; // '__Host-remote_session'
  readonly preauthCookieName?: `__Host-${string}`; // default `${cookieName}_preauth`
  readonly sessionKey: Uint8Array; // 32 bytes AES-256-GCM
  readonly previousSessionKey?: Uint8Array;
  readonly requiredAcr?: string; // default 'urn:sentropic:loa:passkey-fresh'
  readonly requiredAmr?: readonly string[]; // default ['hwk', 'user', 'mfa']
  readonly allowedUserIds?: readonly string[]; // mandatory non-empty when requireAllowlist !== false
  readonly requireAllowlist?: boolean; // default true (fail closed if allowedUserIds empty)
  readonly maxAuthAgeSeconds?: number; // default 600 (10 min), bounds 60..600
  readonly clockSkewSeconds?: number; // default 5 (inter-pod NTP leeway)
  readonly sessionTtlSeconds?: number; // default 28_800 (8 hours), absolute
  readonly preauthTtlSeconds?: number; // default 600 (10 minutes)
  /** Exact pathnames accepted as `returnTo` on `POST /auth/step-up`. */
  readonly allowedStepUpReturnPaths?: readonly string[];
  readonly maxStepUpProofAgeSeconds?: number; // default 300 (5 min), bounds 60..600
  /** Default 'route'; 'programmatic' disables `POST <mount>/step-up` (404 step_up_route_disabled). */
  readonly stepUpInitiation?: StepUpInitiation;
  readonly stepUpJtiStore?: StepUpJtiStore;
  readonly sessionRevocationStore?: SiteSessionRevocationStore;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number; // epoch ms
  readonly onLogout?: (siteSessionId: string, session: SiteLoginSession) => void | Promise<void>;
}

export interface SiteLoginMountSpec {
  readonly path: string; // '/auth'
  readonly stepUp?: { readonly method: 'POST'; readonly path: string };
}

/** Sealed-in-cookie OIDC correlation state for one in-flight ceremony. */
export interface PendingAuthorization {
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly returnTo: string;
  readonly exp: number; // epoch seconds
}

export interface PendingStepUpAuthorization extends PendingAuthorization {
  readonly siteSessionId: string;
  readonly userId: string;
  readonly purpose: StepUpPurpose;
  readonly targetId: string;
  readonly stepUpIssuedAt: number; // epoch seconds (RP clock)
  readonly loginJti: string; // login ceremony jti, refused as a step-up proof
}

/**
 * The policy view exposed on `SiteLoginHandle.policy`: identical to
 * `ResolvedSiteLoginPolicy` minus the secrets (`clientSecret`, `sessionKey`,
 * `previousSessionKey`) and the revocation store, which may hold DB credentials.
 */
export type PublicSiteLoginPolicy = Omit<
  ResolvedSiteLoginPolicy,
  'clientSecret' | 'sessionKey' | 'previousSessionKey' | 'sessionRevocationStore'
>;

export interface SiteLoginHandle {
  readonly router: Hono;
  readonly policy: PublicSiteLoginPolicy;
  mount(root: Hono, routes?: SiteLoginMountSpec): void;
  readSession(request: Request): Promise<SiteLoginSession | null>;
  /**
   * Use only for actions that can only restrict access, such as an emergency stop.
   * Never use for reading data, writing, granting, or reopening access.
   * The host must verify owner identity and exact Origin before acting.
   * Invalid, expired, duplicate, or known-revoked sessions return `null`.
   * `verified` means the store reported no revocation or no store is configured.
   * A store failure or timeout yields `unverified`, even for a signed-out cookie
   * that has yet to expire if its revocation is unknown to this instance.
   */
  readSessionForRestriction(request: Request): Promise<{ status: 'verified' | 'unverified'; session: SiteLoginSession } | null>;
  authorizeWebSocket(request: Request): Promise<SiteLoginSession | null>;
  verifyExactOrigin(request: Request): boolean;
  /**
   * Non-consuming inspection of the live proof for `{ purpose, targetId }`.
   * NOT an authorization check: a consumed proof is reported
   * `step-up-already-consumed`, never `ok`.
   */
  verifyStepUpProof(
    request: Request,
    expected: { readonly purpose: StepUpPurpose; readonly targetId: string },
  ): Promise<
    | { readonly ok: true; readonly session: SiteLoginSession; readonly proof: StepUpProof }
    | { readonly ok: false; readonly code: StepUpProofErrorCode }
  >;
  /** Atomically consumes a stored proof for this session through `stepUpJtiStore`. Single-use per proof `jti`. */
  consumeStepUpProof(input: ConsumeStepUpProofInput): Promise<ConsumeStepUpProofResult>;
  /**
   * Last live (unconsumed, unexpired) proof for a session, or `null`.
   * Inspection only — never an authorization check; consumed and expired
   * proofs are pruned and reported as absent.
   */
  peekStepUpProof(siteSessionId: string): StepUpProof | null;
  /**
   * Synchronously checks the live grant for this exact session and binding.
   * Returns false for locally revoked sessions and whenever a
   * `sessionRevocationStore` is configured. With a store, await
   * `checkStepUpAuthorized` before each privileged operation.
   */
  isStepUpAuthorized(siteSessionId: string, binding: StepUpBinding): boolean;
  /**
   * Checks for a live grant for this exact session and binding and consults
   * the revocation store when configured. Returns false if the session is
   * revoked or if the store check fails or times out.
   */
  checkStepUpAuthorized(siteSessionId: string, binding: StepUpBinding): Promise<boolean>;
  /**
   * Drops the authorization for the given binding, or every binding of the
   * session when omitted. Consumed proofs stay single-use.
   */
  revokeStepUpAuthorizations(siteSessionId: string, binding?: StepUpBinding): void;
  /**
   * Starts a step-up ceremony programmatically with server-derived input.
   * Shares the route's implementation: same exact-`Origin` guard, site-cookie
   * read, `returnTo` allowlist and `targetId` bounds (non-blank, ≤ 512 chars),
   * and the same `303` to the IdP authorize URL plus `Set-Cookie: __Host-<site>_stepup`.
   */
  beginStepUp(request: Request, input: BeginStepUpInput): Promise<Response>;
  /** Test/ops affordance: open the preauth cookie carried by a `GET /auth/login` response. */
  readPendingAuthorization(source: Request | Response): Promise<PendingAuthorization | null>;
  /** Test/ops affordance: open the step-up cookie carried by a `POST /auth/step-up` response. */
  readStepUpPendingAuthorization(source: Request | Response): Promise<PendingStepUpAuthorization | null>;
}

export interface ResolvedSiteLoginPolicy extends Omit<SiteLoginPolicy, 'allowedUserIds' | 'now' | 'fetchImpl'> {
  readonly allowedUserIds: readonly string[];
  readonly now: () => number;
  readonly fetchImpl: typeof fetch;
  readonly preauthCookieName: `__Host-${string}`;
  readonly requiredAcr: string;
  readonly requiredAmr: readonly string[];
  readonly requireAllowlist: boolean;
  readonly maxAuthAgeSeconds: number;
  readonly clockSkewSeconds: number;
  readonly sessionTtlSeconds: number;
  readonly preauthTtlSeconds: number;
  readonly allowedStepUpReturnPaths: readonly string[];
  readonly maxStepUpProofAgeSeconds: number;
  readonly stepUpInitiation: StepUpInitiation;
}

export interface SiteLoginErrorBody {
  readonly code: string;
}
