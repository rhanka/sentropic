// Enrolment authority (WET-2.2 clauses 9-12, 17-18, 23, 25-27): the
// ceremony router with library-wide request-bound per-workstation 2FA, the
// single HTTPS proof-of-possession refresh, hard-expiry lifecycle, anomaly
// evidence classes, policy admission and revocation. Trunk wire types are
// consumed through the minimal local signing interface in ./signing.js;
// RM-C's ./trunk verifier joins at publication time.
import { Buffer } from 'node:buffer';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { jcsCanonicalize } from '../sessions/relay-wire.js';
import {
  classifySoftSignals,
  evaluateDisplacementProbe,
  isProbeId,
  resolveCoarseNetwork,
} from './anomaly.js';
import {
  EnrolmentAuditError,
  sanitizeAuditEvent,
  type EnrolmentAuditEvent,
  type EnrolmentAuditPort,
} from './audit.js';
import {
  DEFAULT_ENROLMENT_SECURITY_CONFIG,
  parseEnrolmentSecurityConfig,
  type EnrolmentSecurityConfig,
} from './config.js';
import {
  canonicalPublicKeyBase64,
  decodePublicKey,
  effectiveHardExpiresAt,
  isBoundedClientMeta,
  isoAddMs,
  isoMin,
  verifyEnrolmentPayload,
} from './signing.js';
import type {
  CeremonyRecord,
  EnrolmentStore,
  MintedStepUpProof,
  TenantPolicy,
} from './store-contract.js';
import {
  clientFamilyOf,
  enrolmentFingerprint,
  isoAddDays,
  type ClientMetaTuple,
  type EnrolmentRecord,
  type EnrolmentUsage,
  type HabitProfile,
} from './types.js';
import { ENROLMENT_USAGES } from './types.js';
import {
  createProcessLocalReplayGuard,
  type ReplayGuardPort,
} from './replay-guard.js';
import {
  ANOMALY_STEP_UP_PURPOSE,
  anomalyStepUpTargetId,
  ceremonyOpenPayload as wireCeremonyOpenPayload,
  ceremonyPollPayload as wireCeremonyPollPayload,
  ENROL_APPROVE_PURPOSE,
  ENROL_DENY_PURPOSE,
  ENROL_REVOKE_PURPOSE,
  enrolApproveTargetId,
  enrolDenyTargetId,
  enrolRevokeInstanceTargetId,
  enrolRevokeTargetId,
  enrolmentStatusPayload as wireEnrolmentStatusPayload,
  instanceBindPayload as wireInstanceBindPayload,
  OWNER_STEP_UP_ACR,
  OWNER_STEP_UP_AMR,
  OWNER_STEP_UP_PURPOSES,
  parseEnrolmentStatusRequest,
  parseStepUpProof,
  refreshPayload as wireRefreshPayload,
  type CeremonyOpenInput,
  type EnrolmentStatusInput,
  type EnrolmentStatusOutcome,
  type RefreshInput,
  type RefreshOutcome,
  type StepUpAssurance,
  type StepUpProof,
} from './wire.js';

export interface EnrolmentBinding {
  readonly meshId: string;
  readonly endpoint: string;
}

/**
 * Authenticated site session identity, and nothing else. Human status is
 * never a caller-supplied classification: an owner act is authorized only by
 * a fresh single-use step-up proof that the trusted site-login adapter minted
 * from a verified ID token, with the assurance (`acr`/`amr`) re-checked here.
 * A service principal, a bearer session or an ambiguous identity therefore
 * cannot present an acceptable proof, and none of them is inferred from `sub`.
 */
export interface SiteSessionContext {
  readonly userId: string;
  readonly siteSessionId: string;
  /**
   * The assurance the trusted adapter verified from the ID token when it
   * resolved this session. Read paths require it; a self-declared `human`
   * flag is never accepted in its place.
   */
  readonly assurance?: StepUpAssurance;
}

/**
 * The canonical wire proof for a persisted mint row. Timestamps cross the
 * boundary as the epoch integers site-login mints, so a caller and this
 * authority compare the same values.
 */
const canonicalProofFromMinted = (minted: MintedStepUpProof): StepUpProof => ({
  jti: minted.jti,
  purpose: minted.purpose,
  targetId: minted.targetId,
  siteSessionId: minted.siteSessionId,
  userId: minted.userId,
  client: minted.client,
  tenantId: minted.tenantId,
  authTime: Math.floor(Date.parse(minted.authTime) / 1000),
  expiresAt: Date.parse(minted.expiresAt),
});

export type AuthorityResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly retryable?: boolean; readonly retryAfterSec?: number };

export interface EnrolmentAuthorityOptions {
  readonly store: EnrolmentStore;
  readonly binding: EnrolmentBinding;
  readonly config?: EnrolmentSecurityConfig | Record<string, unknown>;
  readonly siteClient: 'remote' | 'pages';
  /**
   * The RP client every owner step-up proof must be issued for (the verified
   * ID token's `client_id`). Required: without it the authority can only
   * compare a proof against its own persisted copy, which authorizes nothing.
   */
  readonly ownerClientId: string;
  readonly audit?: EnrolmentAuditPort;
  readonly now?: () => Date;
  readonly refreshNonceKey?: Uint8Array;
  readonly requiredAcr?: string;
  readonly requiredAmr?: readonly string[];
  readonly networkLookup?: import('./anomaly.js').NetworkLookupPort | null;
  readonly trustedProxyCidrs?: readonly string[];
  /**
   * Nonce replay protection for signed single-use requests. Defaults to the
   * bounded process-local guard; the cluster-mesh transverse `replay-guard`
   * capability replaces it for mesh-wide, restart-surviving coverage.
   */
  readonly replayGuard?: ReplayGuardPort;
  /** Test/preprod only: permits seeding the isolation-fixture tenant. */
  readonly allowIsolationFixtureTenant?: boolean;
  // Clause 1 tenant inventory for first-login bootstrap (default:
  // the production `sentropic` tenant only).
  readonly bootstrapTenantIds?: readonly string[];
  readonly onInstanceRevoked?: (event: {
    readonly enrolmentRef: string;
    readonly instanceId: string;
  }) => void | Promise<void>;
  readonly onLinkClose?: (event: {
    readonly enrolmentRef: string;
    readonly reason: 'revoked' | 'proven-custody' | 'hard-expired' | 'superseded' | 'link-auth-expired';
    /** The single link generation to close (superseded prior link). */
    readonly generation?: number;
    /** Both generations for a proven-custody close. */
    readonly linkGenerations?: readonly number[];
  }) => void | Promise<void>;
  /** Periodic sweep cadence for start(); 0 disables the timer. */
  readonly sweepIntervalMs?: number;
  // Clause 17 probe transport (RM-S sends ping on the prior link).
  readonly onDisplacementProbe?: (event: {
    readonly enrolmentRef: string;
    readonly priorGeneration: number;
    readonly probeId: string;
  }) => Promise<string | null | undefined>;
  /** Probe wait bound; clause 17 fixes 2 s (tests may shorten it). */
  readonly displacementProbeTimeoutMs?: number;
  readonly onLinkRefresh?: (event: {
    readonly enrolmentRef: string;
    readonly linkAuthExpiresAt: string;
  }) => void | Promise<void>;
  readonly onLifecycle?: (event: {
    readonly enrolmentRef: string;
    readonly kind: 'expiry-warning' | 'step-up-required' | 'step-up-cleared' | 'hard-expired';
    readonly hardExpiresAt: string;
    readonly thresholdDays?: number;
  }) => void | Promise<void>;
}

const CEREMONY_CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const randomId = (prefix: string): string =>
  `${prefix}${randomBytes(16).toString('base64url')}`;

const codeHash = (code: string): string =>
  createHash('sha256').update(code, 'utf8').digest('hex');

const newCeremonyCode = (): string => {
  let out = '';
  while (out.length < 10) {
    for (const byte of randomBytes(16)) {
      if (byte < 224 && out.length < 10) {
        out += CEREMONY_CODE_ALPHABET[byte % 32];
      }
    }
  }
  return out;
};

export const USAGE_OWNER_CLIENT: Readonly<Record<EnrolmentUsage, 'remote' | 'pages'>> = {
  'sessions.observe': 'remote',
  'sessions.operate': 'remote',
  'artifacts.publish': 'pages',
};

interface LiveLink {
  generation: number;
  observation: import('./anomaly.js').VerifiedObservation | null;
  linkAuthExpiresAt?: string;
}

export class EnrolmentAuthority {
  readonly store: EnrolmentStore;
  readonly binding: EnrolmentBinding;
  readonly config: EnrolmentSecurityConfig;
  readonly siteClient: 'remote' | 'pages';
  private readonly ownerClientId: string;
  private readonly auditPort: EnrolmentAuditPort | null;
  private readonly clock: () => Date;
  private readonly refreshNonceKey: Uint8Array | null;
  private readonly requiredAcr: string;
  private readonly requiredAmr: readonly string[];
  private readonly onLinkClose: EnrolmentAuthorityOptions['onLinkClose'];
  private readonly onLinkRefresh: EnrolmentAuthorityOptions['onLinkRefresh'];
  private readonly onLifecycle: EnrolmentAuthorityOptions['onLifecycle'];
  readonly networkLookup: import('./anomaly.js').NetworkLookupPort | null;
  readonly trustedProxyCidrs: readonly string[];
  readonly allowIsolationFixtureTenant: boolean;
  readonly bootstrapTenantIds: readonly string[];
  private readonly onInstanceRevoked: EnrolmentAuthorityOptions['onInstanceRevoked'];
  private readonly handshakeChallenges = new Map<string, {
    readonly meshId: string; readonly endpoint: string; readonly tenantId: string;
    readonly serverTime: string; readonly issuedAtMs: number; consumed: boolean;
    holdsPreAuthSlot: boolean;
  }>();
  private readonly liveLinks = new Map<string, LiveLink>();
  private readonly onDisplacementProbe: EnrolmentAuthorityOptions['onDisplacementProbe'];
  private readonly displacementProbeTimeoutMs: number;
  private readonly handshakeQueues = new Map<string, Promise<unknown>>();
  private readonly sweepIntervalMs: number;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private startPromise: Promise<void> | null = null;
  private readonly signatureRejections = new Map<string, { windowStartMs: number; count: number }>();
  private refreshInFlight = 0;
  private statusInFlight = 0;
  private readonly replayGuard: ReplayGuardPort;
  private preAuthInFlight = 0;
  private refreshChallengeInFlight = 0;

  constructor(options: EnrolmentAuthorityOptions) {
    this.store = options.store;
    this.binding = options.binding;
    this.config = options.config === undefined
      ? DEFAULT_ENROLMENT_SECURITY_CONFIG
      : parseEnrolmentSecurityConfig(options.config);
    this.siteClient = options.siteClient;
    this.ownerClientId = options.ownerClientId;
    this.auditPort = options.audit ?? null;
    this.clock = options.now ?? (() => new Date());
    this.refreshNonceKey = options.refreshNonceKey ?? null;
    this.requiredAcr = options.requiredAcr ?? OWNER_STEP_UP_ACR;
    this.requiredAmr = options.requiredAmr ?? OWNER_STEP_UP_AMR;
    this.onLinkClose = options.onLinkClose;
    this.onLinkRefresh = options.onLinkRefresh;
    this.onLifecycle = options.onLifecycle;
    this.networkLookup = options.networkLookup ?? null;
    this.trustedProxyCidrs = options.trustedProxyCidrs ?? [];
    this.replayGuard = options.replayGuard ?? createProcessLocalReplayGuard();
    this.allowIsolationFixtureTenant = options.allowIsolationFixtureTenant ?? false;
    this.bootstrapTenantIds = options.bootstrapTenantIds ?? ['sentropic'];
    this.onInstanceRevoked = options.onInstanceRevoked;
    this.onDisplacementProbe = options.onDisplacementProbe;
    this.displacementProbeTimeoutMs = Math.min(
      Math.max(options.displacementProbeTimeoutMs ?? 2000, 1), 2000,
    );
    this.sweepIntervalMs = options.sweepIntervalMs ?? 60_000;
  }

  nowIso(): string {
    return this.clock().toISOString();
  }

  nowMs(): number {
    return this.clock().getTime();
  }

  effectiveHard(record: EnrolmentRecord): string {
    return effectiveHardExpiresAt(record, this.config.maxEnrolmentAgeDays);
  }

  /** Fails closed when no audit port is configured or the sink rejects. */
  async audit(event: EnrolmentAuditEvent): Promise<void> {
    if (!this.auditPort) {
      throw new EnrolmentAuditError();
    }
    try {
      await this.auditPort.append(sanitizeAuditEvent(event));
    } catch (error) {
      throw new EnrolmentAuditError(error);
    }
  }

  /** Best-effort audit for refusals; mutations audit inside their transaction. */
  async auditBestEffort(event: EnrolmentAuditEvent): Promise<void> {
    try {
      await this.audit(event);
    } catch {
      // A refusal changes no state; the refusal itself is the returned value.
    }
  }

  /**
   * Clause 23 bounded signature-rejection sampling: at most 5 audit rows
   * per publicKey per 10 minutes, never refusing a later valid proof.
   */
  async noteSignatureRejected(input: {
    readonly meshId: string;
    readonly tenantId: string;
    readonly enrolmentRef?: string;
    readonly fingerprint: string;
    readonly code: string;
  }): Promise<void> {
    const nowMs = this.nowMs();
    const windowStartMs = Math.floor(nowMs / 600_000) * 600_000;
    for (const [staleKey, stale] of this.signatureRejections) {
      if (stale.windowStartMs < windowStartMs) {
        this.signatureRejections.delete(staleKey);
      }
    }
    const key = `${input.meshId}|${input.tenantId}|${input.fingerprint}`;
    const existing = this.signatureRejections.get(key);
    const entry = existing && existing.windowStartMs === windowStartMs
      ? existing
      : { windowStartMs, count: 0 };
    entry.count += 1;
    this.signatureRejections.set(key, entry);
    if (entry.count <= 5) {
      await this.auditBestEffort({
        kind: 'auth.signature_rejected',
        meshId: input.meshId,
        tenantId: input.tenantId,
        enrolmentRef: input.enrolmentRef,
        fingerprint: input.fingerprint,
        code: input.code,
      });
    }
  }

  // -- step-up proof validation (clause 12) ------------------------------------

  /**
   * Canonical proof shape, exact binding and freshness. Assurance is never read
   * from client fields: it is verified against the server-side mint.
   */
  validateStepUpProof(input: {
    readonly proof: StepUpProof | null | undefined;
    readonly expectedPurpose: string;
    readonly expectedTargetId: string;
    readonly session: SiteSessionContext;
  }): AuthorityResult<StepUpProof> {
    const { session } = input;
    if (!input.proof) {
      return { ok: false, code: 'step-up-required' };
    }
    const proof = parseStepUpProof(input.proof);
    if (!proof) {
      return { ok: false, code: 'step-up-proof-invalid' };
    }
    if (
      proof.purpose !== input.expectedPurpose
      || proof.targetId !== input.expectedTargetId
      || proof.siteSessionId !== session.siteSessionId
      || proof.userId !== session.userId
    ) {
      return { ok: false, code: 'step-up-target-mismatch' };
    }
    // The proof must authorize THIS application: a proof minted for another RP
    // client is refused even when the signature and every other field match.
    if (proof.client !== this.ownerClientId) {
      return { ok: false, code: 'step-up-client-mismatch' };
    }
    const nowSec = Math.floor(this.nowMs() / 1000);
    // 5 s inter-pod NTP skew leeway (clause 12).
    if (proof.authTime > nowSec + 5) {
      return { ok: false, code: 'step-up-auth-time-invalid' };
    }
    if (nowSec - proof.authTime > this.config.maxStepUpProofAgeSec) {
      return { ok: false, code: 'step-up-proof-expired' };
    }
    if (proof.expiresAt <= this.nowMs()) {
      return { ok: false, code: 'step-up-proof-expired' };
    }
    return { ok: true, value: proof };
  }

  /**
   * The exact passkey-fresh ACR and the required AMR superset, as verified
   * server-side from the ID token. A bearer session (`...loa:bearer`, `pwd`), a
   * client-credentials token (no `acr`/`amr`/`auth_time` at all) and any
   * ambiguous principal are refused here.
   */
  private assuranceRefusal(assurance: StepUpAssurance): string | null {
    if (assurance.acr !== this.requiredAcr) {
      return 'step-up-assurance-refused';
    }
    if (!this.requiredAmr.every((amr) => assurance.amr.includes(amr))) {
      return 'step-up-assurance-refused';
    }
    return null;
  }

  /**
   * Authoritative human-session gate (review MAJOR), independent of any
   * action-specific proof: the host resolved a site session whose ID token the
   * trusted adapter verified with the passkey-fresh ACR and the required AMR.
   * A service principal, a bearer or password session and an unclassified
   * legacy session are refused instead of inherited as trusted.
   */
  humanSessionRefusal(session: SiteSessionContext | null | undefined): string | null {
    if (
      !session
      || typeof session.userId !== 'string' || session.userId.length === 0
      || typeof session.siteSessionId !== 'string' || session.siteSessionId.length === 0
    ) {
      return 'owner-human-session-required';
    }
    const assurance = session.assurance;
    if (!assurance || typeof assurance.acr !== 'string' || !Array.isArray(assurance.amr)) {
      return 'owner-human-session-required';
    }
    return this.assuranceRefusal(assurance) === null ? null : 'owner-passkey-session-required';
  }

  /**
   * Records the proof the trusted site-login adapter minted after verifying the
   * fresh ID token, together with the assurance it verified there and the
   * instant it verified them (`issuedAt`). The browser never supplies assurance
   * or issuance metadata: a service or bearer principal cannot reach this call
   * with the passkey-fresh assurance, so no owner act can be unlocked.
   */
  async registerMintedStepUpProof(input: {
    readonly proof: StepUpProof;
    readonly assurance: StepUpAssurance;
    /** The trusted adapter's verified issuance instant (ISO-8601 UTC). */
    readonly issuedAt: string;
  }): Promise<AuthorityResult<{ registered: true }>> {
    const parsed = parseStepUpProof(input.proof);
    if (!parsed) {
      return { ok: false, code: 'step-up-proof-invalid' };
    }
    if (!OWNER_STEP_UP_PURPOSES.includes(parsed.purpose)) {
      return { ok: false, code: 'step-up-purpose-invalid' };
    }
    const refusedAssurance = this.assuranceRefusal(input.assurance);
    if (refusedAssurance) {
      return { ok: false, code: refusedAssurance };
    }
    const issuedMs = Date.parse(input.issuedAt);
    const nowMs = this.nowMs();
    if (
      typeof input.issuedAt !== 'string'
      || Number.isNaN(issuedMs)
      || new Date(issuedMs).toISOString() !== input.issuedAt
    ) {
      return { ok: false, code: 'step-up-issued-at-invalid' };
    }
    // Issuance metadata is authoritative only if it is itself current: a mint
    // claimed in the future (beyond the inter-pod skew) or older than the
    // accepted proof age vouches for nothing.
    if (issuedMs > nowMs + 5_000) {
      return { ok: false, code: 'step-up-issued-at-invalid' };
    }
    if (nowMs - issuedMs > this.config.maxStepUpProofAgeSec * 1_000) {
      return { ok: false, code: 'step-up-proof-expired' };
    }
    const checked = this.validateStepUpProof({
      proof: parsed,
      expectedPurpose: parsed.purpose,
      expectedTargetId: parsed.targetId,
      session: { userId: parsed.userId, siteSessionId: parsed.siteSessionId },
    });
    if (!checked.ok) {
      return checked;
    }
    const freshness = this.mintedFreshnessRefusal({
      stepUpIssuedAt: input.issuedAt,
      authTime: new Date(parsed.authTime * 1_000).toISOString(),
      expiresAt: new Date(parsed.expiresAt).toISOString(),
    }, nowMs);
    if (freshness) {
      return { ok: false, code: freshness };
    }
    const registered = await this.store.registerMintedStepUpProof({
      ...parsed,
      acr: input.assurance.acr,
      amr: [...input.assurance.amr],
      authTime: new Date(parsed.authTime * 1_000).toISOString(),
      stepUpIssuedAt: input.issuedAt,
      expiresAt: new Date(parsed.expiresAt).toISOString(),
    });
    if (!registered.ok) {
      return registered;
    }
    return { ok: true, value: { registered: true } };
  }

  /**
   * Clause 12 freshness invariants over a persisted mint, evaluated against one
   * authoritative clock instant: the authorization must still be inside its
   * proof age, its expiry and the 5 s inter-pod skew, and the authentication it
   * carries can never precede the issuance that vouches for it.
   */
  private mintedFreshnessRefusal(
    minted: Pick<MintedStepUpProof, 'stepUpIssuedAt' | 'authTime' | 'expiresAt'>,
    nowMs: number,
  ): string | null {
    const issuedMs = Date.parse(minted.stepUpIssuedAt);
    const authMs = Date.parse(minted.authTime);
    const expiresMs = Date.parse(minted.expiresAt);
    if (Number.isNaN(issuedMs) || Number.isNaN(authMs) || Number.isNaN(expiresMs)) {
      return 'step-up-proof-invalid';
    }
    if (nowMs >= expiresMs) {
      return 'step-up-proof-expired';
    }
    if (issuedMs > nowMs + 5_000) {
      return 'step-up-issued-at-invalid';
    }
    if (nowMs - issuedMs > this.config.maxStepUpProofAgeSec * 1_000) {
      return 'step-up-proof-expired';
    }
    // Retained skew bound: authentication more than 5 s before the issuance
    // that vouches for it is not the step-up this authority authorized.
    if (authMs < issuedMs - 5_000) {
      return 'step-up-auth-time-invalid';
    }
    if (nowMs - authMs > this.config.maxStepUpProofAgeSec * 1_000) {
      return 'step-up-proof-expired';
    }
    return null;
  }

  /**
   * Revalidates a verified mint inside the authorizing transaction: whatever
   * expires between verification and commit refuses the act, so a slow
   * transaction can never commit on an authorization that is no longer fresh.
   */
  private revalidateMintedStepUpProof(
    minted: MintedStepUpProof,
  ): { readonly ok: true } | { readonly ok: false; readonly code: string } {
    const refusal = this.mintedFreshnessRefusal(minted, this.nowMs());
    return refusal === null ? { ok: true } : { ok: false, code: refusal };
  }

  /** The server-minted record for a `jti`, or null; never client data. */
  private async loadMintedStepUpProof(jti: string): Promise<MintedStepUpProof | null> {
    if (typeof jti !== 'string' || jti.length === 0) {
      return null;
    }
    const minted: MintedStepUpProof | null = await this.store.findMintedStepUpProof(jti);
    if (!minted) {
      return null;
    }
    return this.mintedFreshnessRefusal(minted, this.nowMs()) === null ? minted : null;
    return minted;
  }

  /** The canonical proof for a `jti`, or null; the browser only names a `jti`. */
  async mintedStepUpProof(jti: string): Promise<StepUpProof | null> {
    const minted = await this.loadMintedStepUpProof(jti);
    return minted ? canonicalProofFromMinted(minted) : null;
  }

  /**
   * Canonical shape + exact binding + freshness, then an identical server-minted
   * row, its tenant and the assurance the mint verified. Owner acts consume the
   * `jti` in the same transaction as the act they authorize.
   */
  async verifyMintedStepUpProof(input: {
    readonly proof: StepUpProof | null | undefined;
    readonly expectedPurpose: string;
    readonly expectedTargetId: string;
    readonly expectedTenantId: string;
    readonly session: SiteSessionContext;
  }): Promise<AuthorityResult<{ proof: StepUpProof; minted: MintedStepUpProof }>> {
    const human = this.humanSessionRefusal(input.session);
    if (human) {
      return { ok: false, code: human };
    }
    const checked = this.validateStepUpProof(input);
    if (!checked.ok) {
      return checked;
    }
    const proof = checked.value;
    const minted = await this.loadMintedStepUpProof(proof.jti);
    if (!minted) {
      return { ok: false, code: 'step-up-proof-unregistered' };
    }
    const canonical = canonicalProofFromMinted(minted);
    const bound = canonical.purpose === proof.purpose
      && canonical.targetId === proof.targetId
      && canonical.siteSessionId === proof.siteSessionId
      && canonical.userId === proof.userId;
    if (!bound) {
      // A real jti presented for another purpose, target or session.
      return { ok: false, code: 'step-up-target-mismatch' };
    }
    const identical = canonical.client === proof.client
      && canonical.tenantId === proof.tenantId
      && canonical.authTime === proof.authTime
      && canonical.expiresAt === proof.expiresAt;
    if (!identical) {
      return { ok: false, code: 'step-up-proof-unregistered' };
    }
    if (minted.tenantId !== input.expectedTenantId) {
      return { ok: false, code: 'step-up-target-mismatch' };
    }
    const refusedAssurance = this.assuranceRefusal({ acr: minted.acr, amr: minted.amr });
    if (refusedAssurance) {
      return { ok: false, code: refusedAssurance };
    }
    return { ok: true, value: { proof: canonical, minted } };
  }

  // -- tenant bootstrap (clause 1, §5.2) ----------------------------------------

  async bootstrapFirstLogin(input: {
    readonly tenantId: string;
    readonly subjectUserId: string;
    readonly personalWorkspaceId?: string;
    readonly maxNodesPerUser?: number;
  }): Promise<AuthorityResult<{ created: boolean }>> {
    if (!input.tenantId || input.tenantId !== input.tenantId.trim()) {
      return { ok: false, code: 'invalid-tenant-id' };
    }
    if (input.tenantId === 'isolation-fixture' && !this.allowIsolationFixtureTenant) {
      return { ok: false, code: 'isolation-fixture-forbidden' };
    }
    if (input.tenantId !== 'isolation-fixture'
      && !this.bootstrapTenantIds.includes(input.tenantId)) {
      return { ok: false, code: 'tenant-not-in-inventory' };
    }
    const result = await this.store.bootstrapTenant({
      meshId: this.binding.meshId,
      tenantId: input.tenantId,
      subjectUserId: input.subjectUserId,
      nowIso: this.nowIso(),
      personalWorkspaceId: input.personalWorkspaceId ?? `personal:${input.subjectUserId}`,
      maxNodesPerUser: input.maxNodesPerUser,
    });
    return { ok: true, value: result };
  }

  async readTenantPolicy(tenantId: string): Promise<TenantPolicy | null> {
    return this.store.readTenantPolicy(this.binding.meshId, tenantId);
  }

  // -- ceremony (clauses 9-12, 23) ----------------------------------------------

  ceremonyOpenPayload(input: Omit<CeremonyOpenInput, 'sig'>): Record<string, unknown> {
    return wireCeremonyOpenPayload(input);
  }

  instanceBindPayload(input: {
    readonly meshId: string;
    readonly endpoint: string;
    readonly tenantId: string;
    readonly nodeId: string;
    readonly instanceId: string;
    readonly instancePublicKey: string;
  }): Record<string, unknown> {
    return wireInstanceBindPayload(input);
  }

  async openCeremony(
    input: CeremonyOpenInput,
    network?: { readonly asn: string; readonly country: string },
  ): Promise<AuthorityResult<{
    readonly ceremonyRef: string;
    readonly code: string;
    readonly pollNonce: string;
    readonly expiresAt: string;
    readonly fingerprint: string;
  }>> {
    if (input.meshId !== this.binding.meshId || input.endpoint !== this.binding.endpoint) {
      return { ok: false, code: 'binding-mismatch' };
    }
    if (!isBoundedClientMeta(input.clientMeta)) {
      return { ok: false, code: 'ceremony-client-meta-invalid' };
    }
    // The HTTP surface casts raw JSON to this input, so shape is
    // checked before any array or entry is dereferenced.
    if (
      !Array.isArray(input.usages)
      || input.usages.length === 0
      || !input.usages.every((usage) => ENROLMENT_USAGES.includes(usage))
      || new Set(input.usages).size !== input.usages.length
    ) {
      return { ok: false, code: 'ceremony-usages-invalid' };
    }
    if (input.instances !== undefined && (!Array.isArray(input.instances)
      || !input.instances.every((entry) => typeof entry === 'object' && entry !== null
        && typeof entry.instanceId === 'string'
        && typeof entry.instancePublicKey === 'string'
        && typeof entry.sig === 'string'))) {
      return { ok: false, code: 'ceremony-instances-invalid' };
    }
    const raw = decodePublicKey(input.publicKey);
    if (!raw) {
      return { ok: false, code: 'ceremony-public-key-invalid' };
    }
    const fingerprint = enrolmentFingerprint(raw);
    if (!verifyEnrolmentPayload(input.publicKey, this.ceremonyOpenPayload(input), input.sig)) {
      await this.noteSignatureRejected({
        meshId: input.meshId, tenantId: input.tenantId, fingerprint, code: 'ceremony-bad-signature',
      });
      return { ok: false, code: 'ceremony-bad-signature' };
    }
    const instances = input.instances ?? [];
    for (const instance of instances) {
      const payload = this.instanceBindPayload({
        meshId: input.meshId, endpoint: input.endpoint, tenantId: input.tenantId,
        nodeId: input.nodeId, instanceId: instance.instanceId,
        instancePublicKey: instance.instancePublicKey,
      });
      if (!verifyEnrolmentPayload(instance.instancePublicKey, payload, instance.sig)) {
        return { ok: false, code: 'instance-bind-bad-signature' };
      }
    }
    // Persist and count only the canonical raw-32 encoding (clause 18).
    const canonicalPublicKey = canonicalPublicKeyBase64(input.publicKey) as string;
    if (await this.store.isPublicKeyBlacklisted(canonicalPublicKey)) {
      await this.auditBestEffort({
        kind: 'enrolment.ceremony_refused', meshId: input.meshId, tenantId: input.tenantId,
        nodeId: input.nodeId, fingerprint, code: 'public-key-revoked',
      });
      return { ok: false, code: 'public-key-revoked' };
    }
    const nowIso = this.nowIso();
    return this.store.transaction(async (tx) => {
      await tx.sweepExpiredCeremonies(nowIso);
      const byKey = await tx.countPendingCeremonies({ nowIso, publicKey: canonicalPublicKey });
      const byUser = await tx.countPendingCeremonies({ nowIso, userId: input.userId });
      const byMesh = await tx.countPendingCeremonies({ nowIso, meshId: input.meshId });
      if (byKey >= 3 || byUser >= 10 || byMesh >= 1000) {
        return { ok: false as const, code: 'ceremony_busy' };
      }
      const ceremonyRef = randomId('cerem_');
      const code = newCeremonyCode();
      const pollNonce = randomBytes(16).toString('base64url');
      const expiresAt = isoAddMs(nowIso, 600_000);
      const inserted = await tx.insertCeremony({
        ceremonyRef,
        meshId: input.meshId,
        endpoint: input.endpoint,
        tenantId: input.tenantId,
        userId: input.userId,
        nodeId: input.nodeId,
        publicKey: canonicalPublicKey,
        fingerprint,
        deviceName: input.deviceName,
        clientMeta: input.clientMeta,
        requestedUsages: [...input.usages],
        workspaceScope: input.workspaceScope,
        instances: instances.map((entry) => {
          const instanceRaw = decodePublicKey(entry.instancePublicKey) as Uint8Array;
          return {
            instanceId: entry.instanceId,
            instancePublicKey: canonicalPublicKeyBase64(entry.instancePublicKey) as string,
            instanceFingerprint: enrolmentFingerprint(instanceRaw),
          };
        }),
        codeHash: codeHash(code),
        createdAt: nowIso,
        expiresAt,
        pollNonce,
        asn: network?.asn,
        country: network?.country,
      });
      if (!inserted.ok) {
        return { ok: false as const, code: 'ceremony_busy' };
      }
      return {
        ok: true as const,
        value: { ceremonyRef, code, pollNonce, expiresAt, fingerprint },
      };
    });
  }

  private async loadPendingCeremony(ceremonyRef: string): Promise<
    { ok: true; ceremony: CeremonyRecord } | { ok: false; code: string }
  > {
    const ceremony = await this.store.findCeremony(ceremonyRef);
    if (!ceremony || ceremony.status !== 'pending') {
      return { ok: false, code: 'ceremony-not-found' };
    }
    if (Date.parse(this.nowIso()) >= Date.parse(ceremony.expiresAt)) {
      await this.store.sweepExpiredCeremonies(this.nowIso());
      return { ok: false, code: 'ceremony-expired' };
    }
    return { ok: true, ceremony };
  }

  private async checkCeremonyCode(
    tx: EnrolmentStore,
    ceremony: CeremonyRecord,
    code: string,
  ): Promise<{ ok: true } | { ok: false; code: string }> {
    // Clause 10: at most 5 wrong entries per account per 10 minutes,
    // across every ceremony, in addition to 5 attempts per code.
    const nowIso = this.nowIso();
    const accountWrongs = await tx.countCeremonyWrongAttempts(
      ceremony.userId, isoAddMs(nowIso, -600_000),
    );
    if (accountWrongs >= 5) {
      return { ok: false, code: 'ceremony-code-locked' };
    }
    const digest = Buffer.from(codeHash(code), 'hex');
    const expected = Buffer.from(ceremony.codeHash, 'hex');
    const matches = digest.length === expected.length && timingSafeEqual(digest, expected);
    if (matches) {
      return { ok: true };
    }
    await tx.recordCeremonyWrongAttemptForUser(ceremony.userId, ceremony.ceremonyRef, nowIso);
    const wrong = await tx.recordCeremonyWrongAttempt(ceremony.ceremonyRef);
    if (wrong >= 5) {
      await tx.deleteCeremony(ceremony.ceremonyRef);
      return { ok: false, code: 'ceremony-code-locked' };
    }
    return { ok: false, code: 'ceremony-code-invalid' };
  }

  async ceremonyApprovalView(input: {
    readonly ceremonyRef: string;
    readonly code: string;
    readonly session: SiteSessionContext;
  }): Promise<AuthorityResult<{
    readonly ceremonyRef: string;
    readonly nodeRef: string;
    readonly fingerprint: string;
    readonly deviceName: string;
    readonly clientMeta: ClientMetaTuple;
    readonly clientFamily: string;
    readonly meshId: string;
    readonly tenantId: string;
    readonly usages: readonly string[];
    readonly workspaceScope: string;
    readonly maxEnrolmentAgeDays: number;
  }>> {
    const human = this.humanSessionRefusal(input.session);
    if (human) {
      return { ok: false, code: human };
    }
    const loaded = await this.loadPendingCeremony(input.ceremonyRef);
    if (!loaded.ok) {
      return { ok: false, code: loaded.code };
    }
    if (loaded.ceremony.userId !== input.session.userId) {
      return { ok: false, code: 'ceremony-user-mismatch' };
    }
    return this.store.transaction(async (tx) => {
      const ceremony = await tx.findCeremony(input.ceremonyRef);
      if (!ceremony || ceremony.status !== 'pending') {
        return { ok: false as const, code: 'ceremony-not-found' };
      }
      const checked = await this.checkCeremonyCode(tx, ceremony, input.code);
      if (!checked.ok) {
        return checked;
      }
      return {
        ok: true as const,
        value: {
          ceremonyRef: ceremony.ceremonyRef,
          nodeRef: ceremony.nodeId,
          fingerprint: ceremony.fingerprint,
          deviceName: ceremony.deviceName,
          clientMeta: ceremony.clientMeta,
          clientFamily: clientFamilyOf(ceremony.clientMeta),
          meshId: ceremony.meshId,
          tenantId: ceremony.tenantId,
          usages: ceremony.requestedUsages,
          workspaceScope: ceremony.workspaceScope,
          maxEnrolmentAgeDays: this.config.maxEnrolmentAgeDays,
        },
      };
    });
  }

  /**
   * Denying an enrolment is as consequential as approving it: it demands the
   * same fresh single-use proof, bound to `enrol-deny`, this exact ceremony, the
   * owner and the site session, and it consumes the `jti` inside the same
   * transaction that marks the ceremony denied.
   */
  async denyCeremony(input: {
    readonly ceremonyRef: string;
    readonly code: string;
    readonly session: SiteSessionContext;
    readonly proof: StepUpProof | null;
  }): Promise<AuthorityResult<{ denied: true }>> {
    const loaded = await this.loadPendingCeremony(input.ceremonyRef);
    if (!loaded.ok) {
      return { ok: false, code: loaded.code };
    }
    const ceremony = loaded.ceremony;
    if (ceremony.userId !== input.session.userId) {
      return { ok: false, code: 'ceremony-user-mismatch' };
    }
    const proofCheck = await this.verifyMintedStepUpProof({
      proof: input.proof,
      expectedPurpose: ENROL_DENY_PURPOSE,
      expectedTargetId: enrolDenyTargetId(input.ceremonyRef),
      expectedTenantId: ceremony.tenantId,
      session: input.session,
    });
    if (!proofCheck.ok) {
      return proofCheck;
    }
    const proof = proofCheck.value.minted;
    const nowIso = this.nowIso();
    try {
      return await this.store.transaction(async (tx) => {
        const current = await tx.findCeremony(input.ceremonyRef);
        if (!current || current.status !== 'pending') {
          return { ok: false as const, code: 'ceremony-not-found' };
        }
        const checked = await this.checkCeremonyCode(tx, current, input.code);
        if (!checked.ok) {
          return checked;
        }
        const revalidated = this.revalidateMintedStepUpProof(proof);
        if (!revalidated.ok) {
          return revalidated;
        }
        const consumed = await tx.consumeStepUpJti({
          jti: proof.jti,
          purpose: proof.purpose,
          targetId: proof.targetId,
          siteSessionId: proof.siteSessionId,
          userId: proof.userId,
          consumedAt: nowIso,
          expiresAt: proof.expiresAt,
        });
        if (!consumed.ok) {
          return consumed;
        }
        await tx.markCeremonyDenied(current.ceremonyRef);
        await this.audit({
          kind: 'enrolment.denied', meshId: current.meshId, tenantId: current.tenantId,
          nodeId: current.nodeId, fingerprint: current.fingerprint, actor: 'user',
        });
        return { ok: true as const, value: { denied: true as const } };
      });
    } catch (error) {
      if (error instanceof EnrolmentAuditError) {
        return { ok: false, code: 'audit-unavailable' };
      }
      throw error;
    }
  }

  async pollCeremony(input: {
    readonly ceremonyRef: string;
    readonly pollNonce: string;
    readonly sig: string;
  }): Promise<{
    readonly status: 'unknown' | 'pending' | 'enrolled' | 'denied' | 'expired';
    readonly pollNonce?: string;
    readonly enrolmentRef?: string;
    readonly hardExpiresAt?: string;
    readonly refreshExpiresAt?: string;
  }> {
    const ceremony = await this.store.findCeremony(input.ceremonyRef);
    if (!ceremony) {
      return { status: 'unknown' };
    }
    const payload = wireCeremonyPollPayload({
      ceremonyRef: input.ceremonyRef,
      pollNonce: input.pollNonce,
    });
    if (!verifyEnrolmentPayload(ceremony.publicKey, payload, input.sig)) {
      return { status: 'unknown' };
    }
    if (input.pollNonce !== ceremony.pollNonce) {
      return { status: 'unknown' };
    }
    const nextPollNonce = randomBytes(16).toString('base64url');
    await this.store.setCeremonyPollNonce(ceremony.ceremonyRef, nextPollNonce);
    if (ceremony.status === 'pending' && Date.parse(this.nowIso()) >= Date.parse(ceremony.expiresAt)) {
      await this.store.sweepExpiredCeremonies(this.nowIso());
      return { status: 'expired', pollNonce: nextPollNonce };
    }
    if (ceremony.status === 'denied') {
      return { status: 'denied', pollNonce: nextPollNonce };
    }
    if (ceremony.status === 'approved' && ceremony.approvedEnrolmentRef) {
      const record = await this.store.findEnrolment(ceremony.approvedEnrolmentRef);
      return {
        status: 'enrolled',
        pollNonce: nextPollNonce,
        enrolmentRef: ceremony.approvedEnrolmentRef,
        hardExpiresAt: record ? this.effectiveHard(record) : undefined,
        refreshExpiresAt: record?.refreshExpiresAt,
      };
    }
    return { status: 'pending', pollNonce: nextPollNonce };
  }

  statusPayload(input: Omit<EnrolmentStatusInput, 'sig'>): Record<string, unknown> {
    return wireEnrolmentStatusPayload(input);
  }

  noteStatusEnter(): boolean {
    if (this.statusInFlight >= 64) {
      return false;
    }
    this.statusInFlight += 1;
    return true;
  }

  noteStatusExit(): void {
    this.statusInFlight = Math.max(0, this.statusInFlight - 1);
  }

  /**
   * Replay protection for signed status requests (review BLOCKER/MAJOR): a
   * nonce is retained until the instant its OWN signed `clientTime` can no
   * longer pass the ±300 s window, plus the 5 s inter-pod skew — never from the
   * receipt instant, so a future-dated request cannot outlive its entry. The
   * guard is a port: the process-local default refuses a same-process replay
   * only, and the cluster-mesh `replay-guard` capability replaces it. It writes
   * no store row, so a status probe still performs zero store and audit writes.
   */
  private async consumeStatusNonce(nonce: string, clientMs: number): Promise<boolean> {
    const decision = await this.replayGuard.consume({
      namespace: `enrolment-status/${this.binding.meshId}/${this.binding.endpoint}`,
      nonce,
      acceptUntilMs: clientMs + 305_000,
      nowMs: this.nowMs(),
    });
    return decision === 'accepted';
  }

  /**
   * R22 read-only authoritative status: node-key signature over the JCS
   * payload with a fresh, never-replayed nonce (clientTime within 300 s) and
   * exact tuple binding. Zero store writes and zero audit on every path, so a
   * status probe can neither mutate nor be used as an unauthenticated oracle;
   * any shape, binding, freshness, signature or replay failure answers
   * `unknown`.
   */
  async enrolmentStatus(value: unknown): Promise<EnrolmentStatusOutcome> {
    const serverTime = this.nowIso();
    const unknown: EnrolmentStatusOutcome = { status: 'unknown', serverTime };
    const input = parseEnrolmentStatusRequest(value);
    if (!input) {
      return unknown;
    }
    if (input.meshId !== this.binding.meshId || input.endpoint !== this.binding.endpoint) {
      return unknown;
    }
    if (input.nonce.length < 16) {
      return unknown;
    }
    const clientMs = Date.parse(input.clientTime);
    if (Number.isNaN(clientMs) || Math.abs(this.nowMs() - clientMs) > 300_000) {
      return unknown;
    }
    const record = await this.store.findEnrolment(input.enrolmentRef);
    if (!record || record.meshId !== input.meshId
      || record.tenantId !== input.tenantId || record.nodeId !== input.nodeId) {
      return unknown;
    }
    if (!verifyEnrolmentPayload(record.publicKey, this.statusPayload(input), input.sig)) {
      return unknown;
    }
    if (!(await this.consumeStatusNonce(input.nonce, clientMs))) {
      return unknown;
    }
    if (record.status === 'revoked') {
      return {
        status: 'revoked',
        serverTime,
        enrolmentRef: record.enrolmentRef,
        revokedAt: record.revokedAt,
        reason: record.revokedBy ?? 'revoked',
        revokedBy: record.revokedBy,
      };
    }
    const hardExpiresAt = this.effectiveHard(record);
    if (record.status === 'hard-expired' || this.nowMs() >= Date.parse(hardExpiresAt)) {
      return {
        status: 'hard-expired',
        serverTime,
        enrolmentRef: record.enrolmentRef,
        hardExpiresAt,
        refreshExpiresAt: record.refreshExpiresAt,
      };
    }
    return {
      status: 'active',
      serverTime,
      enrolmentRef: record.enrolmentRef,
      stepUpRequired: record.stepUpRequired,
      hardExpiresAt,
      refreshExpiresAt: record.refreshExpiresAt,
    };
  }

  async approveCeremony(input: {
    readonly ceremonyRef: string;
    readonly code: string;
    readonly session: SiteSessionContext;
    readonly proof: StepUpProof | null;
  }): Promise<AuthorityResult<{ enrolment: EnrolmentRecord; reEnrolled: boolean }>> {
    const loaded = await this.loadPendingCeremony(input.ceremonyRef);
    if (!loaded.ok) {
      return { ok: false, code: loaded.code };
    }
    const ceremony = loaded.ceremony;
    if (ceremony.userId !== input.session.userId) {
      return { ok: false, code: 'ceremony-user-mismatch' };
    }
    const proofCheck = await this.verifyMintedStepUpProof({
      proof: input.proof,
      expectedPurpose: ENROL_APPROVE_PURPOSE,
      expectedTargetId: enrolApproveTargetId(input.ceremonyRef),
      expectedTenantId: ceremony.tenantId,
      session: input.session,
    });
    if (!proofCheck.ok) {
      return proofCheck;
    }
    const { proof, minted } = proofCheck.value;
    for (const usage of ceremony.requestedUsages) {
      if (USAGE_OWNER_CLIENT[usage as EnrolmentUsage] !== this.siteClient) {
        await this.auditBestEffort({
          kind: 'enrolment.refused', meshId: ceremony.meshId, tenantId: ceremony.tenantId,
          nodeId: ceremony.nodeId, fingerprint: ceremony.fingerprint, code: 'usage-client-mismatch',
        });
        return { ok: false, code: 'usage-client-mismatch' };
      }
    }
    // Clause 16 day 1: personal workspace only; shared scopes refuse.
    if (ceremony.workspaceScope !== 'personal'
      && ceremony.workspaceScope !== `personal:${ceremony.userId}`) {
      return { ok: false, code: 'workspace-scope-refused' };
    }
    const nowIso = this.nowIso();
    const hardExpiresAt = isoAddDays(nowIso, this.config.maxEnrolmentAgeDays);
    const refreshExpiresAt = isoMin(isoAddDays(nowIso, this.config.refreshWindowDays), hardExpiresAt);
    const linkAuthExpiresAt = isoMin(isoAddMs(nowIso, this.config.refreshIntervalHours * 3_600_000), hardExpiresAt);
    const enrolmentRef = randomId('er_');
    try {
      return await this.store.transaction(async (tx) => {
        const current = await tx.findCeremony(input.ceremonyRef);
        if (!current || current.status !== 'pending') {
          return { ok: false as const, code: 'ceremony-not-found' };
        }
        const checked = await this.checkCeremonyCode(tx, current, input.code);
        if (!checked.ok) {
          return checked;
        }
        if (!(await tx.hasTenant(current.meshId, current.tenantId))) {
          return { ok: false as const, code: 'tenant-not-found' };
        }
        const role = await tx.findTenantMemberRole(current.meshId, current.tenantId, current.userId);
        if (!role) {
          return { ok: false as const, code: 'user-not-approved-on-tenant' };
        }
        const policy = await tx.readTenantPolicy(current.meshId, current.tenantId);
        if (policy) {
          for (const usage of current.requestedUsages) {
            if (!policy.usagesEnabled.includes(usage)) {
              return { ok: false as const, code: 'usage-not-enabled-for-tenant' };
            }
          }
        }
        const revalidated = this.revalidateMintedStepUpProof(minted);
        if (!revalidated.ok) {
          return revalidated;
        }
        const consumed = await tx.consumeStepUpJti({
          jti: proof.jti,
          purpose: proof.purpose,
          targetId: proof.targetId,
          siteSessionId: proof.siteSessionId,
          userId: proof.userId,
          consumedAt: nowIso,
          expiresAt: minted.expiresAt,
        });
        if (!consumed.ok) {
          return consumed;
        }
        const existing = await tx.findEnrolmentByTuple({
          meshId: current.meshId, tenantId: current.tenantId,
          userId: current.userId, nodeId: current.nodeId,
        });
        const liveExisting = existing && existing.status !== 'revoked' ? existing : null;
        let carriedProfile: HabitProfile | null = null;
        if (liveExisting) {
          carriedProfile = await tx.readHabitProfile({
            meshId: current.meshId, tenantId: current.tenantId, enrolmentRef: liveExisting.enrolmentRef,
          });
          const superseded = await tx.supersedeEnrolmentRecord(liveExisting.enrolmentRef, {
            revokedAt: nowIso, revokedBy: 'node',
          });
          if (!superseded.ok) {
            return { ok: false as const, code: 'enrolment-supersede-refused' };
          }
        } else if (policy) {
          const records = await tx.listEnrolmentsForUser(current.meshId, current.tenantId, current.userId);
          const liveCount = records.filter((record) => record.status !== 'revoked').length;
          if (liveCount >= policy.maxNodesPerUser) {
            return { ok: false as const, code: 'node-quota-exceeded' };
          }
        }
        const inserted = await tx.insertEnrolment({
          enrolmentRef,
          meshId: current.meshId,
          endpoint: current.endpoint,
          tenantId: current.tenantId,
          userId: current.userId,
          nodeId: current.nodeId,
          publicKey: current.publicKey,
          fingerprint: current.fingerprint,
          deviceName: current.deviceName,
          usages: current.requestedUsages as EnrolmentUsage[],
          workspaceScope: current.workspaceScope,
          approval: {
            client: this.siteClient,
            acr: minted.acr,
            amr: [...minted.amr],
            authTime: minted.authTime,
            jti: proof.jti,
          },
          approvedAt: nowIso,
          hardExpiresAt,
          lastRefreshedAt: nowIso,
          refreshExpiresAt,
          linkAuthExpiresAt,
          status: 'live',
          stepUpRequired: false,
          previousEnrolmentRef: liveExisting?.enrolmentRef,
          instances: current.instances.map((instance) => ({
            instanceId: instance.instanceId,
            instancePublicKey: instance.instancePublicKey,
            instanceFingerprint: instance.instanceFingerprint,
            boundAt: nowIso,
          })),
        });
        if (!inserted.ok) {
          return { ok: false as const, code: inserted.code };
        }
        const scope = { meshId: current.meshId, tenantId: current.tenantId, enrolmentRef };
        if (carriedProfile) {
          for (const entry of carriedProfile.knownNetworks) {
            await tx.insertKnownNetwork(scope, entry);
          }
          for (const entry of carriedProfile.knownFingerprints) {
            await tx.insertKnownFingerprint(scope, entry);
          }
        }
        await tx.insertKnownFingerprint(scope, {
          clientFamily: clientFamilyOf(current.clientMeta),
          platform: current.clientMeta.platform,
          arch: current.clientMeta.arch,
          firstSeenAt: nowIso,
          lastSeenAt: nowIso,
        });
        if (current.asn && current.country) {
          await tx.insertKnownNetwork(scope, {
            asn: current.asn, country: current.country, firstSeenAt: nowIso, lastSeenAt: nowIso,
          });
        }
        await tx.recordFirstEnrolment(nowIso);
        await tx.markCeremonyApproved(current.ceremonyRef, enrolmentRef);
        await this.audit({
          kind: 'enrolment.approved', meshId: current.meshId, tenantId: current.tenantId,
          enrolmentRef, nodeId: current.nodeId, fingerprint: current.fingerprint,
          actor: 'user', jti: proof.jti,
        });
        if (liveExisting) {
          await this.audit({
            kind: 'enrolment.reenrolled', meshId: current.meshId, tenantId: current.tenantId,
            enrolmentRef, nodeId: current.nodeId, fingerprint: current.fingerprint,
            actor: 'user', previousEnrolmentRef: liveExisting.enrolmentRef,
            keyRotated: liveExisting.publicKey !== current.publicKey, habitCarriedOver: true,
          });
        }
        const record = await tx.findEnrolment(enrolmentRef);
        if (!record) {
          return { ok: false as const, code: 'enrolment-insert-failed' };
        }
        return { ok: true as const, value: { enrolment: record, reEnrolled: Boolean(liveExisting) } };
      });
    } catch (error) {
      if (error instanceof EnrolmentAuditError) {
        return { ok: false, code: 'audit-unavailable' };
      }
      throw error;
    }
  }

  // -- shared helpers for refresh / anomaly / authority (added in RM-E
  //    increments 3-5; exercised by their suites) ------------------------------

  refreshNonceKeyOrThrow(): Uint8Array {
    if (!this.refreshNonceKey) {
      throw new Error('refresh-nonce-key-not-configured');
    }
    return this.refreshNonceKey;
  }

  noteRefreshEnter(): boolean {
    if (this.refreshInFlight >= 64) {
      return false;
    }
    this.refreshInFlight += 1;
    return true;
  }

  noteRefreshExit(): void {
    this.refreshInFlight = Math.max(0, this.refreshInFlight - 1);
  }

  // Clause 23 endpoint bounds (per authority instance = per mesh
  // endpoint). The socket owner acquires a pre-auth slot on upgrade
  // and releases it on close or ready; each slot gets one live
  // challenge and therefore at most one auth attempt. A challenge
  // issued with no unmatched held slot borrows one until consumed
  // or expired, so both paths share the same 64 bound.
  acquirePreAuthSlot(): boolean {
    if (this.preAuthInFlight >= 64) {
      return false;
    }
    this.preAuthInFlight += 1;
    return true;
  }

  releasePreAuthSlot(): void {
    this.preAuthInFlight = Math.max(0, this.preAuthInFlight - 1);
  }

  noteRefreshChallengeEnter(): boolean {
    if (this.refreshChallengeInFlight >= 64) {
      return false;
    }
    this.refreshChallengeInFlight += 1;
    return true;
  }

  noteRefreshChallengeExit(): void {
    this.refreshChallengeInFlight = Math.max(0, this.refreshChallengeInFlight - 1);
  }

  liveLink(enrolmentRef: string): LiveLink | undefined {
    return this.liveLinks.get(enrolmentRef);
  }

  setLiveLink(enrolmentRef: string, link: LiveLink): void {
    this.liveLinks.set(enrolmentRef, link);
  }

  dropLiveLink(enrolmentRef: string): void {
    this.liveLinks.delete(enrolmentRef);
  }

  async emitLinkClose(enrolmentRef: string, reason: 'revoked' | 'proven-custody' | 'hard-expired' | 'superseded' | 'link-auth-expired'): Promise<void> {
    this.liveLinks.delete(enrolmentRef);
    if (this.onLinkClose) {
      await this.onLinkClose({ enrolmentRef, reason });
    }
  }

  async emitLifecycle(event: {
    readonly enrolmentRef: string;
    readonly kind: 'expiry-warning' | 'step-up-required' | 'step-up-cleared' | 'hard-expired';
    readonly hardExpiresAt: string;
    readonly thresholdDays?: number;
  }): Promise<void> {
    if (this.onLifecycle) {
      await this.onLifecycle(event);
    }
  }

  async emitLinkRefresh(enrolmentRef: string, linkAuthExpiresAt: string): Promise<void> {
    if (this.onLinkRefresh) {
      await this.onLinkRefresh({ enrolmentRef, linkAuthExpiresAt });
    }
  }

  handshakeChallengeStore(): Map<string, {
    meshId: string; endpoint: string; tenantId: string; serverTime: string; issuedAtMs: number; consumed: boolean; holdsPreAuthSlot: boolean;
  }> {
    return this.handshakeChallenges;
  }

  // -- clause 25 HTTPS refresh ---------------------------------------------------

  refreshTuple(): { readonly meshId: string; readonly endpoint: string } {
    return this.binding;
  }

  issueRefreshChallenge(tuple: {
    readonly meshId: string; readonly endpoint: string; readonly tenantId: string;
    readonly enrolmentRef: string; readonly nodeId: string;
  }): { refreshNonce: string; serverTime: string; expiresAt: string } {
    const key = this.refreshNonceKeyOrThrow();
    const id = randomBytes(16).toString('base64url');
    const issuedAtSec = Math.floor(this.nowMs() / 1000);
    const mac = createHmac('sha256', key)
      .update(Buffer.from(jcsCanonicalize([
        'wet-2.2/refresh-nonce/v1', tuple.meshId, tuple.endpoint, tuple.tenantId,
        tuple.enrolmentRef, tuple.nodeId, id, issuedAtSec,
      ]), 'utf8'))
      .digest('base64url');
    return {
      refreshNonce: `${id}.${issuedAtSec}.${mac}`,
      serverTime: this.nowIso(),
      expiresAt: new Date((issuedAtSec + 60) * 1000).toISOString(),
    };
  }

  private verifyRefreshNonce(nonce: string, tuple: {
    readonly meshId: string; readonly endpoint: string; readonly tenantId: string;
    readonly enrolmentRef: string; readonly nodeId: string;
  }): boolean {
    const key = this.refreshNonceKeyOrThrow();
    const match = /^([A-Za-z0-9_-]{22})\.(\d+)\.([A-Za-z0-9_-]{43})$/.exec(nonce);
    if (!match) {
      return false;
    }
    const [, id, issuedRaw, mac] = match;
    const issuedAtSec = Number(issuedRaw);
    const nowSec = Math.floor(this.nowMs() / 1000);
    if (issuedAtSec > nowSec || nowSec - issuedAtSec > 60) {
      return false;
    }
    const expected = createHmac('sha256', key)
      .update(Buffer.from(jcsCanonicalize([
        'wet-2.2/refresh-nonce/v1', tuple.meshId, tuple.endpoint, tuple.tenantId,
        tuple.enrolmentRef, tuple.nodeId, id, issuedAtSec,
      ]), 'utf8'))
      .digest();
    let presented: Buffer;
    try {
      presented = Buffer.from(mac, 'base64url');
    } catch {
      return false;
    }
    return presented.length === expected.length && timingSafeEqual(presented, expected);
  }

  refreshCore(input: RefreshInput): Record<string, unknown> {
    return wireRefreshPayload(input);
  }

  /** Coarse network for one verified event; raw IP never escapes. */
  coarseNetworkFor(peerIp?: string, xffHeader?: string | null): import('./anomaly.js').CoarseNetwork | undefined {
    return resolveCoarseNetwork({
      mode: this.config.edgeClientIpMode,
      peerIp,
      xffHeader: xffHeader ?? null,
      trustedProxyCidrs: this.trustedProxyCidrs,
      lookup: this.networkLookup,
    });
  }

  async refresh(
    input: RefreshInput,
    network?: import('./anomaly.js').CoarseNetwork,
  ): Promise<AuthorityResult<RefreshOutcome>> {
    if (input.meshId !== this.binding.meshId || input.endpoint !== this.binding.endpoint) {
      return { ok: false, code: 'binding-mismatch', retryable: false };
    }
    if (!this.noteRefreshEnter()) {
      return { ok: false, code: 'refresh-busy', retryable: true, retryAfterSec: 1 };
    }
    try {
      return await this.refreshInner(input, network);
    } finally {
      this.noteRefreshExit();
    }
  }

  private async refreshInner(
    input: RefreshInput,
    network?: import('./anomaly.js').CoarseNetwork,
  ): Promise<AuthorityResult<RefreshOutcome>> {
    if (!this.verifyRefreshNonce(input.refreshNonce, input)) {
      return { ok: false, code: 'refresh-nonce-invalid', retryable: true };
    }
    const record = await this.store.findEnrolment(input.enrolmentRef);
    if (!record) {
      return { ok: false, code: 'unknown-enrolment', retryable: false };
    }
    if (record.nodeId !== input.nodeId || record.tenantId !== input.tenantId) {
      return { ok: false, code: 'refresh-nonce-invalid', retryable: true };
    }
    if (!isBoundedClientMeta(input.clientMeta)) {
      return { ok: false, code: 'refresh-bad-signature', retryable: false };
    }
    if (!verifyEnrolmentPayload(record.publicKey, this.refreshCore(input), input.sig)) {
      await this.noteSignatureRejected({
        meshId: record.meshId, tenantId: record.tenantId,
        enrolmentRef: record.enrolmentRef, fingerprint: record.fingerprint,
        code: 'refresh-bad-signature',
      });
      return { ok: false, code: 'refresh-bad-signature', retryable: false };
    }
    // clientTime is a signed diagnostic only: never skew-refused (clause 25).
    const nowIso = this.nowIso();
    const nowMsPending = this.nowMs();
    void nowMsPending;
    let hardExpiredNow = false;
    let newlyStepUp: EnrolmentRecord | null = null;
    const result = await this.store.transaction(async (tx) => {
      if (!(await tx.lockEnrolment(input.enrolmentRef))) {
        return { ok: false as const, code: 'unknown-enrolment', retryable: false };
      }
      await tx.sweepExpiredRefreshNonces(nowIso);
      const committed = await tx.countCommittedRefreshes(
        input.enrolmentRef,
        new Date(Date.parse(nowIso) - 3_600_000).toISOString(),
      );
      if (committed >= 6) {
        await this.auditBestEffort({
          kind: 'enrolment.refresh_refused', meshId: record.meshId, tenantId: record.tenantId,
          enrolmentRef: record.enrolmentRef, nodeId: record.nodeId,
          fingerprint: record.fingerprint, code: 'refresh-rate-limited',
        });
        return { ok: false as const, code: 'refresh-rate-limited', retryable: true, retryAfterSec: 60 };
      }
      const current = await tx.findEnrolment(input.enrolmentRef);
      if (!current) {
        return { ok: false as const, code: 'unknown-enrolment', retryable: false };
      }
      if (current.status === 'revoked') {
        await this.auditBestEffort({
          kind: 'enrolment.refresh_refused', meshId: current.meshId, tenantId: current.tenantId,
          enrolmentRef: current.enrolmentRef, nodeId: current.nodeId,
          fingerprint: current.fingerprint, code: 'enrolment-revoked',
        });
        return { ok: false as const, code: 'enrolment-revoked', retryable: false };
      }
      const effectiveHard = this.effectiveHard(current);
      if (current.status === 'hard-expired' || Date.parse(nowIso) >= Date.parse(effectiveHard)) {
        if (current.status !== 'hard-expired') {
          await tx.updateEnrolmentFields(current.enrolmentRef, { status: 'hard-expired' });
          hardExpiredNow = true;
        }
        await this.auditBestEffort({
          kind: 'enrolment.refresh_refused', meshId: current.meshId, tenantId: current.tenantId,
          enrolmentRef: current.enrolmentRef, nodeId: current.nodeId,
          fingerprint: current.fingerprint, code: 'enrolment-hard-expired',
        });
        return { ok: false as const, code: 'enrolment-hard-expired', retryable: false };
      }
      if (Date.parse(nowIso) >= Date.parse(current.refreshExpiresAt)) {
        await this.auditBestEffort({
          kind: 'enrolment.refresh_refused', meshId: current.meshId, tenantId: current.tenantId,
          enrolmentRef: current.enrolmentRef, nodeId: current.nodeId,
          fingerprint: current.fingerprint, code: 'enrolment-refresh-expired',
        });
        return { ok: false as const, code: 'enrolment-refresh-expired', retryable: false };
      }
      const nonceId = input.refreshNonce.split('.')[0];
      const nonceInserted = await tx.insertRefreshNonce({
        enrolmentRef: current.enrolmentRef,
        nonceId,
        expiresAt: isoAddMs(input.refreshNonce.split('.')[1]
          ? new Date(Number(input.refreshNonce.split('.')[1]) * 1000).toISOString()
          : nowIso, 60_000),
        consumedAt: nowIso,
      });
      if (!nonceInserted.ok) {
        return { ok: false as const, code: 'refresh-nonce-invalid', retryable: true };
      }
      const observation: import('./anomaly.js').VerifiedObservation = {
        source: 'refresh',
        clientMeta: input.clientMeta,
        asn: network?.asn,
        country: network?.country,
        observedAt: nowIso,
      };
      const anomaly = await this.applyAnomalyEvent(tx, current, observation);
      if (anomaly.newlySet) {
        newlyStepUp = current;
      }
      const refreshExpiresAt = isoMin(isoAddDays(nowIso, this.config.refreshWindowDays), effectiveHard);
      const linkAuthExpiresAt = isoMin(
        isoAddMs(nowIso, this.config.refreshIntervalHours * 3_600_000),
        effectiveHard,
      );
      await tx.updateEnrolmentFields(current.enrolmentRef, {
        lastRefreshedAt: nowIso,
        refreshExpiresAt,
        linkAuthExpiresAt,
      });
      await this.audit({
        kind: 'enrolment.refreshed', meshId: current.meshId, tenantId: current.tenantId,
        enrolmentRef: current.enrolmentRef, nodeId: current.nodeId,
        fingerprint: current.fingerprint,
      });
      const stepUpRequired = current.stepUpRequired || anomaly.newlySet;
      return {
        ok: true as const,
        value: {
          serverTime: nowIso,
          lastRefreshedAt: nowIso,
          linkAuthExpiresAt,
          refreshExpiresAt,
          hardExpiresAt: effectiveHard,
          stepUpRequired,
        },
      };
    });
    if (hardExpiredNow && result.ok === false && result.code === 'enrolment-hard-expired') {
      const expiredRecord = await this.store.findEnrolment(input.enrolmentRef);
      if (expiredRecord) {
        try {
          await this.audit({
            kind: 'enrolment.hard_expired', meshId: expiredRecord.meshId,
            tenantId: expiredRecord.tenantId, enrolmentRef: expiredRecord.enrolmentRef,
            nodeId: expiredRecord.nodeId, fingerprint: expiredRecord.fingerprint,
            code: 'enrolment-hard-expired',
          });
        } catch {
          // The refusal already landed; lifecycle emission below still runs.
        }
        await this.emitLifecycle({
          enrolmentRef: expiredRecord.enrolmentRef, kind: 'hard-expired',
          hardExpiresAt: this.effectiveHard(expiredRecord),
        });
        await this.emitLinkClose(expiredRecord.enrolmentRef, 'hard-expired');
      }
    }
    if (result.ok && this.liveLinks.has(input.enrolmentRef)) {
      const link = this.liveLinks.get(input.enrolmentRef);
      if (link) {
        link.linkAuthExpiresAt = result.value.linkAuthExpiresAt;
      }
      await this.emitLinkRefresh(input.enrolmentRef, result.value.linkAuthExpiresAt);
    }
    if (result.ok && newlyStepUp) {
      await this.emitLifecycle({
        enrolmentRef: input.enrolmentRef, kind: 'step-up-required',
        hardExpiresAt: result.value.hardExpiresAt,
      });
    }
    return result;
  }

  // -- clause 17 handshake (reconnect refresh, exempt from the 6/h cap) -----------

  issueHandshakeChallenge(binding: { meshId: string; endpoint: string; tenantId: string }): Record<string, unknown> {
    // Clause 23: prune expired/consumed challenges, then enforce
    // one live challenge per pre-auth slot at the 64 bound. A live
    // challenge is never evicted, so a flood holds at most 64
    // challenges for their 60 s TTL — the socket bound itself.
    const nowMs = this.nowMs();
    for (const [nonce, challenge] of this.handshakeChallenges) {
      if (challenge.consumed || nowMs - challenge.issuedAtMs > 60_000) {
        this.handshakeChallenges.delete(nonce);
        if (challenge.holdsPreAuthSlot) {
          this.releasePreAuthSlot();
        }
      }
    }
    if (this.handshakeChallenges.size >= 64) {
      throw new Error('handshake_busy');
    }
    let holdsPreAuthSlot = false;
    if (this.handshakeChallenges.size >= this.preAuthInFlight) {
      if (!this.acquirePreAuthSlot()) {
        throw new Error('handshake_busy');
      }
      holdsPreAuthSlot = true;
    }
    const serverTime = this.nowIso();
    const nonce = randomBytes(16).toString('base64url');
    this.handshakeChallenges.set(nonce, {
      ...binding, serverTime, issuedAtMs: nowMs, consumed: false, holdsPreAuthSlot,
    });
    return {
      v: 1, t: 'hello', ch: 0, s: 0, nonce,
      meshId: binding.meshId, endpoint: binding.endpoint, tenantId: binding.tenantId,
      serverTime, protocolVersions: ['trunk/1'],
    };
  }

  // Serializes clause 17 handshakes per enrolmentRef so the probe,
  // superseded and ready decisions for one record never interleave.
  private runHandshakeSerialized<T>(enrolmentRef: string, operation: () => Promise<T>): Promise<T> {
    const prior = this.handshakeQueues.get(enrolmentRef) ?? Promise.resolve();
    const run = prior.then(operation, operation);
    const stored = run.catch(() => undefined);
    this.handshakeQueues.set(enrolmentRef, stored);
    // Release the queue slot once this run settles, unless a
    // later handshake for the same record already chained onto it.
    const cleanup = (): void => {
      if (this.handshakeQueues.get(enrolmentRef) === stored) {
        this.handshakeQueues.delete(enrolmentRef);
      }
    };
    void run.then(cleanup, cleanup);
    return run;
  }

  // Fresh 128-bit probe on the prior link, bounded at 2 s. Any
  // timeout, throw or non-matching pong is "not proven".
  private async probePriorLink(enrolmentRef: string, priorGeneration: number): Promise<boolean> {
    if (!this.onDisplacementProbe) {
      return false;
    }
    const probeId = randomBytes(16).toString('base64url');
    if (!isProbeId(probeId)) {
      return false;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pongProbeId = await Promise.race([
        this.onDisplacementProbe({ enrolmentRef, priorGeneration, probeId }),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), this.displacementProbeTimeoutMs);
        }),
      ]);
      return evaluateDisplacementProbe({
        probeId, pongProbeId: pongProbeId ?? null, pongAfterNewSocketOpened: true,
      }) !== null;
    } catch {
      return false;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  async verifyLinkHandshake(input: {
    readonly enrolmentRef: string;
    readonly authCore: {
      readonly nonce: string;
      readonly meshId: string;
      readonly endpoint: string;
      readonly tenantId: string;
      readonly serverTime: string;
      readonly nodeId: string;
      readonly enrolmentRef: string;
      readonly protocolVersions: readonly string[];
      readonly clientMeta: ClientMetaTuple;
      readonly clientTime: string;
    };
    readonly sig: string;
    readonly network?: import('./anomaly.js').CoarseNetwork;
    /**
     * @deprecated Caller assertions never prove custody (clause 17);
     * only the server-side probe does. Retained and ignored so older
     * callers fail safe (supersede) instead of revoking.
     */
    readonly displacement?: {
      readonly probeId: string;
      readonly pongProbeId?: string | null;
      readonly pongAfterNewSocketOpened: boolean;
    };
  }): Promise<AuthorityResult<HandshakeOutcome>> {
    return this.runHandshakeSerialized(
      input.enrolmentRef,
      () => this.verifyLinkHandshakeInner(input),
    );
  }

  private async verifyLinkHandshakeInner(input: Parameters<EnrolmentAuthority['verifyLinkHandshake']>[0]
  ): Promise<AuthorityResult<HandshakeOutcome>> {
    const record = await this.store.findEnrolment(input.enrolmentRef);
    if (!record) {
      return { ok: false, code: 'auth-bad-signature' };
    }
    // Signature first: an invalid signature mutates nothing (clause 17/23).
    if (!verifyEnrolmentPayload(record.publicKey, input.authCore, input.sig)) {
      await this.noteSignatureRejected({
        meshId: record.meshId, tenantId: record.tenantId,
        enrolmentRef: record.enrolmentRef, fingerprint: record.fingerprint,
        code: 'auth-bad-signature',
      });
      return { ok: false, code: 'auth-bad-signature' };
    }
    const challenge = this.handshakeChallenges.get(input.authCore.nonce);
    const wasConsumed = challenge ? challenge.consumed : false;
    if (challenge && !wasConsumed) {
      challenge.consumed = true;
      if (challenge.holdsPreAuthSlot) {
        challenge.holdsPreAuthSlot = false;
        this.releasePreAuthSlot();
      }
    }
    if (
      !challenge || wasConsumed
      || input.authCore.meshId !== challenge.meshId
      || input.authCore.endpoint !== challenge.endpoint
      || input.authCore.tenantId !== challenge.tenantId
      || input.authCore.serverTime !== challenge.serverTime
      || this.nowMs() - challenge.issuedAtMs > 60_000
      || input.authCore.enrolmentRef !== input.enrolmentRef
      || input.authCore.nodeId !== record.nodeId
    ) {
      return { ok: false, code: 'auth-bad-challenge' };
    }
    if (!isBoundedClientMeta(input.authCore.clientMeta)) {
      return { ok: false, code: 'auth-bad-signature' };
    }
    const priorLink = this.liveLinks.get(input.enrolmentRef);
    const nowIso = this.nowIso();
    // Clause 17: probe the prior link server-side before any outcome.
    // `input.displacement` is never consulted.
    if (priorLink && await this.probePriorLink(input.enrolmentRef, priorLink.generation)) {
      return this.revokeProvenCustody(record, priorLink.generation);
    }
    const effectiveHard = this.effectiveHard(record);
    if (record.status === 'revoked') {
      return { ok: false, code: 'enrolment-revoked', retryable: false };
    }
    if (record.status === 'hard-expired' || Date.parse(nowIso) >= Date.parse(effectiveHard)) {
      await this.markHardExpired(record.enrolmentRef);
      return { ok: false, code: 'enrolment-hard-expired', retryable: false };
    }
    if (Date.parse(nowIso) >= Date.parse(record.refreshExpiresAt)) {
      return { ok: false, code: 'enrolment-refresh-expired', retryable: false };
    }
    const newGeneration = (priorLink?.generation ?? 0) + 1;
    let newlyStepUp = false;
    let committedObservation: import('./anomaly.js').VerifiedObservation | null = null;
    let committedLinkAuthExpiresAt: string | undefined;
    const result = await this.store.transaction(async (tx) => {
      await tx.lockEnrolment(record.enrolmentRef);
      const current = await tx.findEnrolment(record.enrolmentRef);
      if (!current || current.status === 'revoked') {
        return { ok: false as const, code: 'enrolment-revoked', retryable: false };
      }
      const effHard = this.effectiveHard(current);
      if (Date.parse(nowIso) >= Date.parse(effHard)) {
        return { ok: false as const, code: 'enrolment-hard-expired', retryable: false };
      }
      if (Date.parse(nowIso) >= Date.parse(current.refreshExpiresAt)) {
        return { ok: false as const, code: 'enrolment-refresh-expired', retryable: false };
      }
      const observation: import('./anomaly.js').VerifiedObservation = {
        source: 'handshake',
        clientMeta: input.authCore.clientMeta,
        asn: input.network?.asn,
        country: input.network?.country,
        linkGeneration: newGeneration,
        observedAt: nowIso,
      };
      const anomaly = await this.applyAnomalyEvent(tx, current, observation);
      newlyStepUp = anomaly.newlySet;
      const refreshExpiresAt = isoMin(isoAddDays(nowIso, this.config.refreshWindowDays), effHard);
      const linkAuthExpiresAt = isoMin(
        isoAddMs(nowIso, this.config.refreshIntervalHours * 3_600_000),
        effHard,
      );
      await tx.updateEnrolmentFields(current.enrolmentRef, {
        lastRefreshedAt: nowIso,
        refreshExpiresAt,
        linkAuthExpiresAt,
      });
      committedObservation = observation;
      committedLinkAuthExpiresAt = linkAuthExpiresAt;
      return {
        ok: true as const,
        value: {
          serverTime: nowIso,
          linkGeneration: newGeneration,
          linkAuthExpiresAt,
          refreshExpiresAt,
          hardExpiresAt: effHard,
          stepUpRequired: current.stepUpRequired || anomaly.newlySet,
        },
      };
    });
    if (result.ok) {
      // Register the live link only after COMMIT (review MAJOR): a
      // rolled-back handshake must not leave a phantom live link.
      this.setLiveLink(input.enrolmentRef, {
        generation: newGeneration,
        observation: committedObservation,
        linkAuthExpiresAt: committedLinkAuthExpiresAt,
      });
      if (priorLink) {
        await this.emitLinkCloseSoon(input.enrolmentRef, 'superseded', priorLink.generation);
      }
      if (newlyStepUp) {
        await this.emitLifecycle({
          enrolmentRef: input.enrolmentRef, kind: 'step-up-required',
          hardExpiresAt: result.value.hardExpiresAt,
        });
      }
    } else if (result.code === 'enrolment-hard-expired') {
      await this.markHardExpired(input.enrolmentRef);
    }
    return result;
  }

  private async emitLinkCloseSoon(
    enrolmentRef: string,
    reason: 'superseded',
    priorGeneration: number,
  ): Promise<void> {
    // Close only the prior generation; the new link stays registered.
    // RM-S owns socket teardown and matches on `generation`.
    if (this.onLinkClose) {
      await this.onLinkClose({ enrolmentRef, reason, generation: priorGeneration });
    }
  }

  // -- hard expiry lifecycle (clause 26) -------------------------------------------

  async markHardExpired(enrolmentRef: string): Promise<boolean> {
    const record = await this.store.findEnrolment(enrolmentRef);
    if (!record || record.status === 'revoked' || record.status === 'hard-expired') {
      return false;
    }
    const nowIso = this.nowIso();
    const effectiveHard = this.effectiveHard(record);
    if (Date.parse(nowIso) < Date.parse(effectiveHard)) {
      return false;
    }
    const updated = await this.store.transaction(async (tx) => {
      await tx.lockEnrolment(enrolmentRef);
      const current = await tx.findEnrolment(enrolmentRef);
      if (!current || current.status === 'revoked' || current.status === 'hard-expired') {
        return false;
      }
      if (Date.parse(nowIso) < Date.parse(this.effectiveHard(current))) {
        return false;
      }
      await tx.updateEnrolmentFields(enrolmentRef, { status: 'hard-expired' });
      await this.audit({
        kind: 'enrolment.hard_expired', meshId: current.meshId, tenantId: current.tenantId,
        enrolmentRef, nodeId: current.nodeId, fingerprint: current.fingerprint,
        code: 'enrolment-hard-expired',
      });
      return true;
    });
    if (updated) {
      await this.emitLifecycle({
        enrolmentRef, kind: 'hard-expired', hardExpiresAt: effectiveHard,
      });
      await this.emitLinkClose(enrolmentRef, 'hard-expired');
    }
    return updated;
  }

  async sweepHardExpiries(): Promise<number> {
    const records = await this.store.listNonRevokedEnrolments();
    let swept = 0;
    for (const record of records) {
      if (await this.markHardExpired(record.enrolmentRef)) {
        swept += 1;
      }
    }
    return swept;
  }

  /**
   * Clause 26 startup rewrite: hard_expires_at = LEAST(stored, approved_at +
   * activeMaxEnrolmentAge) for every non-revoked record. Never lengthens.
   * Every predicate also computes the LEAST form, so a lowered config bites
   * even before this rewrite runs.
   */
  async applyStartupHardExpiryRewrite(): Promise<number> {
    let rewritten = 0;
    await this.store.transaction(async (tx) => {
      const records = await tx.listNonRevokedEnrolments();
      for (const record of records) {
        const effective = this.effectiveHard(record);
        if (Date.parse(effective) < Date.parse(record.hardExpiresAt)) {
          await tx.updateEnrolmentFields(record.enrolmentRef, { hardExpiresAt: effective });
          rewritten += 1;
        }
      }
    });
    return rewritten;
  }

  async evaluateExpiryWarnings(): Promise<Array<{ enrolmentRef: string; thresholdDays: number }>> {
    const records = await this.store.listNonRevokedEnrolments();
    const nowIso = this.nowIso();
    const fired: Array<{ enrolmentRef: string; thresholdDays: number }> = [];
    for (const record of records) {
      const effectiveHard = this.effectiveHard(record);
      for (const thresholdDays of this.config.expiryWarningThresholdsDays) {
        const thresholdAt = isoAddDays(effectiveHard, -thresholdDays);
        if (Date.parse(nowIso) < Date.parse(thresholdAt)) {
          continue;
        }
        const inserted = await this.store.markExpiryWarningFired(
          record.enrolmentRef, thresholdDays, nowIso,
        );
        if (!inserted) {
          continue;
        }
        fired.push({ enrolmentRef: record.enrolmentRef, thresholdDays });
        await this.auditBestEffort({
          kind: 'enrolment.expiry_warning', meshId: record.meshId, tenantId: record.tenantId,
          enrolmentRef: record.enrolmentRef, nodeId: record.nodeId,
          fingerprint: record.fingerprint, thresholdDays,
        });
        await this.emitLifecycle({
          enrolmentRef: record.enrolmentRef, kind: 'expiry-warning',
          hardExpiresAt: effectiveHard, thresholdDays,
        });
      }
    }
    return fired;
  }

  // Clause 25: an open link that misses refresh past
  // min(linkAuthExpiresAt + 5 min, effectiveHardExpiresAt) is closed.
  async closeStaleLinks(): Promise<number> {
    let closed = 0;
    for (const [enrolmentRef, link] of [...this.liveLinks]) {
      if (!link.linkAuthExpiresAt) {
        continue;
      }
      const record = await this.store.findEnrolment(enrolmentRef);
      if (!record || record.status === 'revoked') {
        // Revocation already emitted its close; drop registry residue.
        this.dropLiveLink(enrolmentRef);
        continue;
      }
      const bound = isoMin(isoAddMs(link.linkAuthExpiresAt, 300_000), this.effectiveHard(record));
      if (Date.parse(this.nowIso()) < Date.parse(bound)) {
        continue;
      }
      closed += 1;
      if (Date.parse(this.nowIso()) >= Date.parse(this.effectiveHard(record))) {
        const marked = await this.markHardExpired(enrolmentRef);
        if (!marked) {
          // Already hard-expired: its transition emitted the close,
          // so drop the stale entry once without signalling again.
          this.dropLiveLink(enrolmentRef);
        }
      } else {
        await this.emitLinkClose(enrolmentRef, 'link-auth-expired');
      }
    }
    return closed;
  }

  /** One full maintenance pass; safe to call on any cadence. */
  async runSweeps(): Promise<void> {
    const nowIso = this.nowIso();
    await this.store.sweepExpiredCeremonies(nowIso);
    await this.store.sweepExpiredRefreshNonces(nowIso);
    await this.store.sweepExpiredMintedStepUpProofs(nowIso);
    await this.store.sweepExpiredStepUpJtis(nowIso);
    await this.store.sweepHabitRetention(nowIso);
    await this.evaluateExpiryWarnings();
    await this.sweepHardExpiries();
    await this.closeStaleLinks();
  }

  // Wired startup (clause 26): rewrite stored expiries before serving,
  // run one sweep pass, then schedule the periodic sweeps.
  //
  // The pass is latched, so a host lifecycle and the assembled router share
  // exactly one initialization and any later caller awaits its completion
  // instead of returning early while the rewrite and sweeps are still running.
  // A failed pass unlatches: startup is retried, never silently skipped.
  start(): Promise<void> {
    this.startPromise ??= this.startOnce().catch((error: unknown) => {
      this.startPromise = null;
      this.started = false;
      throw error;
    });
    return this.startPromise;
  }

  private async startOnce(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;
    await this.applyStartupHardExpiryRewrite();
    await this.runSweeps();
    if (this.sweepIntervalMs > 0) {
      this.sweepTimer = setInterval(() => {
        void this.runSweeps().catch(() => undefined);
      }, this.sweepIntervalMs);
      this.sweepTimer.unref?.();
    }
  }

  stop(): void {
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.started = false;
    this.startPromise = null;
  }

  // -- anomaly application (clause 27; confirmation in increment 4) -----------------

  async applyAnomalyEvent(
    tx: EnrolmentStore,
    record: EnrolmentRecord,
    observation: import('./anomaly.js').VerifiedObservation,
  ): Promise<{ signals: string[]; newlySet: boolean; stepUpRequired: boolean }> {
    const scope = { meshId: record.meshId, tenantId: record.tenantId, enrolmentRef: record.enrolmentRef };
    const profile = await tx.readHabitProfile(scope);
    const signals = classifySoftSignals(profile, observation);
    const nowIso = observation.observedAt;
    await tx.updateEnrolmentFields(record.enrolmentRef, {
      anomalyAction: record.stepUpRequired || signals.length > 0 ? 'step-up-2fa' : null,
      anomalySignalCodes: signals.length > 0 ? signals : null,
      anomalyLastEvaluatedAt: nowIso,
    });
    if (record.stepUpRequired) {
      // Idempotent while pending: zero habit updates, snapshot untouched.
      await tx.recordLastObserved(scope, {
        observedAt: observation.observedAt,
        asn: observation.asn,
        country: observation.country,
        clientMeta: observation.clientMeta,
      });
      return { signals, newlySet: false, stepUpRequired: true };
    }
    if (signals.length > 0) {
      const snapshot: import('./types.js').StepUpSnapshot = {
        source: observation.source,
        signalCodes: signals,
        asn: observation.asn,
        country: observation.country,
        clientMeta: observation.clientMeta,
        ...(observation.source === 'handshake' ? { linkGeneration: observation.linkGeneration } : {}),
        observedAt: observation.observedAt,
      };
      await tx.updateEnrolmentFields(record.enrolmentRef, {
        status: 'step-up-required',
        stepUpRequired: true,
        stepUpChallengeId: randomBytes(16).toString('base64url'),
        stepUpSetAt: nowIso,
        stepUpSnapshot: snapshot,
        anomalyAction: 'step-up-2fa',
        anomalySignalCodes: signals,
        anomalyLastEvaluatedAt: nowIso,
      });
      await this.audit({
        kind: 'enrolment.anomaly.step_up_required', meshId: record.meshId,
        tenantId: record.tenantId, enrolmentRef: record.enrolmentRef,
        nodeId: record.nodeId, fingerprint: record.fingerprint,
        action: 'step-up-2fa', signalCodes: signals,
        networkSignalsMode: this.config.edgeClientIpMode,
      });
      await tx.recordLastObserved(scope, {
        observedAt: observation.observedAt,
        asn: observation.asn,
        country: observation.country,
        clientMeta: observation.clientMeta,
      });
      return { signals, newlySet: true, stepUpRequired: true };
    }
    // Clear event: only already-matching habit entries may be touched.
    const family = clientFamilyOf(observation.clientMeta);
    await tx.touchKnownFingerprint(scope, {
      clientFamily: family,
      platform: observation.clientMeta.platform,
      arch: observation.clientMeta.arch,
    }, nowIso);
    if (observation.asn !== undefined && observation.country !== undefined) {
      await tx.touchKnownNetwork(scope, { asn: observation.asn, country: observation.country }, nowIso);
    }
    await tx.recordLastObserved(scope, {
      observedAt: observation.observedAt,
      asn: observation.asn,
      country: observation.country,
      clientMeta: observation.clientMeta,
    });
    return { signals, newlySet: false, stepUpRequired: false };
  }

  /** Clause 27 held-action gate: step-up-required fences every usage but observe. */
  usageGate(record: EnrolmentRecord, usage: EnrolmentUsage): AuthorityResult<{ allowed: true }> {
    if (!record.usages.includes(usage)) {
      return { ok: false, code: 'usage-not-granted' };
    }
    if (record.stepUpRequired && usage !== 'sessions.observe') {
      return { ok: false, code: 'refused-step-up-required' };
    }
    return { ok: true, value: { allowed: true } };
  }

  // The exact snapshot the site must display before POST /auth/step-up
  // (clause 12). Owner-only; returns no profile entries.
  async stepUpConfirmationView(input: {
    readonly enrolmentRef: string;
    readonly session: SiteSessionContext;
  }): Promise<AuthorityResult<{
    readonly enrolmentRef: string;
    readonly deviceName: string;
    readonly stepUpChallengeId: string;
    readonly stepUpSetAt: string;
    readonly snapshot: import('./types.js').StepUpSnapshot;
  }>> {
    const human = this.humanSessionRefusal(input.session);
    if (human) {
      return { ok: false, code: human };
    }
    const record = await this.store.findEnrolment(input.enrolmentRef);
    if (!record) {
      return { ok: false, code: 'unknown-enrolment' };
    }
    if (record.userId !== input.session.userId) {
      return { ok: false, code: 'step-up-target-mismatch' };
    }
    if (!record.stepUpRequired || !record.stepUpChallengeId || !record.stepUpSnapshot || !record.stepUpSetAt) {
      return { ok: false, code: 'step-up-not-pending' };
    }
    return {
      ok: true,
      value: {
        enrolmentRef: record.enrolmentRef,
        deviceName: record.deviceName,
        stepUpChallengeId: record.stepUpChallengeId,
        stepUpSetAt: record.stepUpSetAt,
        snapshot: record.stepUpSnapshot,
      },
    };
  }

  /**
   * Snapshot-bound step-up confirmation (clauses 12/27): a NEW post-step-up
   * 2FA proof promotes exactly the displayed snapshot, then the current
   * link's retained handshake observation is re-classified before any held
   * action is released.
   */
  async confirmAnomalyStepUp(input: {
    readonly enrolmentRef: string;
    readonly session: SiteSessionContext;
    readonly proof: StepUpProof | null;
    readonly heldAction?: string;
  }): Promise<AuthorityResult<{
    readonly cleared: true;
    readonly heldActionReleased: boolean;
    readonly freshStepUp: boolean;
  }>> {
    const record = await this.store.findEnrolment(input.enrolmentRef);
    if (!record) {
      return { ok: false, code: 'unknown-enrolment' };
    }
    if (!record.stepUpRequired || !record.stepUpChallengeId || !record.stepUpSnapshot) {
      return { ok: false, code: 'step-up-not-pending' };
    }
    if (record.userId !== input.session.userId) {
      return { ok: false, code: 'step-up-target-mismatch' };
    }
    if (input.heldAction !== undefined
      && input.heldAction !== 'sessions.operate'
      && input.heldAction !== 'artifacts.publish') {
      return { ok: false, code: 'held-action-invalid' };
    }
    const proofCheck = await this.verifyMintedStepUpProof({
      proof: input.proof,
      expectedPurpose: ANOMALY_STEP_UP_PURPOSE,
      expectedTargetId: anomalyStepUpTargetId(input.enrolmentRef, record.stepUpChallengeId),
      expectedTenantId: record.tenantId,
      session: input.session,
    });
    if (!proofCheck.ok) {
      return proofCheck;
    }
    const { proof, minted } = proofCheck.value;
    if (!record.stepUpSetAt || Date.parse(minted.stepUpIssuedAt) <= Date.parse(record.stepUpSetAt)) {
      return { ok: false, code: 'step-up-proof-stale' };
    }
    const nowIso = this.nowIso();
    let freshStepUp = false;
    try {
      return await this.store.transaction(async (tx) => {
        await tx.lockEnrolment(input.enrolmentRef);
        const current = await tx.findEnrolment(input.enrolmentRef);
        if (!current || !current.stepUpRequired || !current.stepUpChallengeId || !current.stepUpSnapshot) {
          return { ok: false as const, code: 'step-up-not-pending' };
        }
        if (`${current.enrolmentRef}:${current.stepUpChallengeId}` !== proof.targetId) {
          return { ok: false as const, code: 'step-up-target-mismatch' };
        }
        // Fail before consuming the proof when promotion cannot fit;
        // silently dropping it would re-raise the same step-up.
        const snapshotEarly = current.stepUpSnapshot;
        const scopeEarly = { meshId: current.meshId, tenantId: current.tenantId, enrolmentRef: current.enrolmentRef };
        const profileEarly = await tx.readHabitProfile(scopeEarly);
        const familyEarly = clientFamilyOf(snapshotEarly.clientMeta);
        const needsFingerprint = !profileEarly.knownFingerprints.some(
          (entry) => entry.clientFamily === familyEarly
            && entry.platform === snapshotEarly.clientMeta.platform
            && entry.arch === snapshotEarly.clientMeta.arch,
        );
        if (needsFingerprint
          && profileEarly.knownFingerprints.length >= this.config.knownFingerprintsCapacity) {
          return { ok: false as const, code: 'habit-capacity-exceeded' };
        }
        if (snapshotEarly.asn !== undefined && snapshotEarly.country !== undefined) {
          const needsNetwork = !profileEarly.knownNetworks.some(
            (entry) => entry.asn === snapshotEarly.asn && entry.country === snapshotEarly.country,
          );
          if (needsNetwork && profileEarly.knownNetworks.length >= this.config.knownNetworksCapacity) {
            return { ok: false as const, code: 'habit-capacity-exceeded' };
          }
        }
        const revalidated = this.revalidateMintedStepUpProof(minted);
        if (!revalidated.ok) {
          return revalidated;
        }
        const consumed = await tx.consumeStepUpJti({
          jti: proof.jti,
          purpose: proof.purpose,
          targetId: proof.targetId,
          siteSessionId: proof.siteSessionId,
          userId: proof.userId,
          consumedAt: nowIso,
          expiresAt: minted.expiresAt,
        });
        if (!consumed.ok) {
          return consumed;
        }
        const snapshot = current.stepUpSnapshot;
        const scope = { meshId: current.meshId, tenantId: current.tenantId, enrolmentRef: current.enrolmentRef };
        // Promote exactly the displayed snapshot — never lastObserved.
        await tx.insertKnownFingerprint(scope, {
          clientFamily: clientFamilyOf(snapshot.clientMeta),
          platform: snapshot.clientMeta.platform,
          arch: snapshot.clientMeta.arch,
          firstSeenAt: snapshot.observedAt,
          lastSeenAt: nowIso,
        });
        if (snapshot.asn !== undefined && snapshot.country !== undefined) {
          await tx.insertKnownNetwork(scope, {
            asn: snapshot.asn, country: snapshot.country,
            firstSeenAt: snapshot.observedAt, lastSeenAt: nowIso,
          });
        }
        await tx.updateEnrolmentFields(current.enrolmentRef, {
          status: 'live',
          stepUpRequired: false,
          stepUpChallengeId: null,
          stepUpSetAt: null,
          stepUpSnapshot: null,
          anomalyAction: null,
          anomalySignalCodes: null,
          anomalyLastEvaluatedAt: nowIso,
        });
        await this.audit({
          kind: 'enrolment.anomaly.step_up_cleared', meshId: current.meshId,
          tenantId: current.tenantId, enrolmentRef: current.enrolmentRef,
          nodeId: current.nodeId, fingerprint: current.fingerprint,
          action: 'step-up-2fa', signalCodes: snapshot.signalCodes,
          networkSignalsMode: this.config.edgeClientIpMode, jti: proof.jti,
        });
        // Confirmation-time re-classification of the current link.
        const link = this.liveLinks.get(current.enrolmentRef);
        let heldActionReleased = false;
        if (link?.observation) {
          const profile = await tx.readHabitProfile(scope);
          const remaining = classifySoftSignals(profile, link.observation);
          if (remaining.length > 0) {
            freshStepUp = true;
            const freshSnapshot: import('./types.js').StepUpSnapshot = {
              source: link.observation.source,
              signalCodes: remaining,
              asn: link.observation.asn,
              country: link.observation.country,
              clientMeta: link.observation.clientMeta,
              ...(link.observation.source === 'handshake'
                ? { linkGeneration: link.observation.linkGeneration }
                : {}),
              observedAt: link.observation.observedAt,
            };
            await tx.updateEnrolmentFields(current.enrolmentRef, {
              status: 'step-up-required',
              stepUpRequired: true,
              stepUpChallengeId: randomBytes(16).toString('base64url'),
              stepUpSetAt: nowIso,
              stepUpSnapshot: freshSnapshot,
              anomalyAction: 'step-up-2fa',
              anomalySignalCodes: remaining,
              anomalyLastEvaluatedAt: nowIso,
            });
            await this.audit({
              kind: 'enrolment.anomaly.step_up_required', meshId: current.meshId,
              tenantId: current.tenantId, enrolmentRef: current.enrolmentRef,
              nodeId: current.nodeId, fingerprint: current.fingerprint,
              action: 'step-up-2fa', signalCodes: remaining,
              networkSignalsMode: this.config.edgeClientIpMode,
            });
          } else {
            heldActionReleased = true;
          }
        }
        return {
          ok: true as const,
          value: { cleared: true as const, heldActionReleased, freshStepUp },
        };
      });
    } catch (error) {
      if (error instanceof EnrolmentAuditError) {
        return { ok: false, code: 'audit-unavailable' };
      }
      throw error;
    }
  }

  /** Owner habit reset: wipes sets, snapshot and lastObserved (clause 27). */
  async resetHabits(input: {
    readonly enrolmentRef: string;
    readonly session: SiteSessionContext;
  }): Promise<AuthorityResult<{ reset: true }>> {
    const human = this.humanSessionRefusal(input.session);
    if (human) {
      return { ok: false, code: human };
    }
    const record = await this.store.findEnrolment(input.enrolmentRef);
    if (!record) {
      return { ok: false, code: 'unknown-enrolment' };
    }
    if (record.userId !== input.session.userId) {
      return { ok: false, code: 'habit-reader-refused' };
    }
    // A site session alone never clears a fence (clause 27): clearing
    // requires the snapshot-bound POST /auth/step-up confirmation.
    if (record.stepUpRequired) {
      return { ok: false, code: 'step-up-required' };
    }
    try {
      return await this.store.transaction(async (tx) => {
        await tx.lockEnrolment(input.enrolmentRef);
        const current = await tx.findEnrolment(input.enrolmentRef);
        if (!current || current.stepUpRequired) {
          return { ok: false as const, code: 'step-up-required' };
        }
        await tx.wipeHabitProfile({
          meshId: record.meshId, tenantId: record.tenantId, enrolmentRef: input.enrolmentRef,
        });
        await tx.updateEnrolmentFields(input.enrolmentRef, {
          stepUpRequired: false,
          stepUpChallengeId: null,
          stepUpSetAt: null,
          stepUpSnapshot: null,
        });
        await this.audit({
          kind: 'enrolment.habit_reset', meshId: record.meshId, tenantId: record.tenantId,
          enrolmentRef: input.enrolmentRef, nodeId: record.nodeId,
          fingerprint: record.fingerprint, actor: 'user',
        });
        return { ok: true as const, value: { reset: true as const } };
      });
    } catch (error) {
      if (error instanceof EnrolmentAuditError) {
        return { ok: false, code: 'audit-unavailable' };
      }
      throw error;
    }
  }

  // -- policy, admission and revocation (clauses 13-19) ----------------------------

  /**
   * Clause 16 revocation authority, day 1: the record's own user, a
   * tenant-administrator verified through the membership store, and the
   * verified owner of the record's workspace. Organisation and multi-user
   * workspace levels are schema-only on day 1, so no organisation revoke
   * exists and a workspace administrator is only ever the personal-workspace
   * owner. A membership is never read as a claim: an actor who does not ask for
   * a role gets the owner path alone.
   */
  private async authorizeRecordAct(input: {
    readonly record: EnrolmentRecord;
    readonly actorUserId: string;
    readonly actorRole?: 'tenant-admin' | 'org-admin' | 'workspace-admin';
    readonly actorTenantId?: string;
    readonly actorWorkspaceId?: string;
  }): Promise<AuthorityResult<{ revokedBy: string }>> {
    const { record } = input;
    if (input.actorTenantId !== undefined && input.actorTenantId !== record.tenantId) {
      return { ok: false, code: 'revoke-not-authorized' };
    }
    // Roles and scope resolve from the membership store only; the
    // recorded `revokedBy` is always the verified role.
    if (input.actorRole === 'tenant-admin') {
      const role = await this.store.findTenantMemberRole(record.meshId, record.tenantId, input.actorUserId);
      if (role !== 'tenant-admin') {
        return { ok: false, code: 'revoke-not-authorized' };
      }
      return { ok: true, value: { revokedBy: 'tenant-admin' } };
    }
    if (input.actorRole === 'org-admin') {
      // Clause 16 day 1: organisations are schema-only, so no
      // organisation scope can be verified and no org revoke runs.
      return { ok: false, code: 'revoke-not-authorized' };
    }
    if (input.actorRole === 'workspace-admin') {
      if (input.actorWorkspaceId === undefined || input.actorWorkspaceId !== record.workspaceScope) {
        return { ok: false, code: 'revoke-not-authorized' };
      }
      const workspaceId = record.workspaceScope === 'personal'
        ? `personal:${record.userId}`
        : record.workspaceScope;
      const owner = await this.store.findWorkspaceOwner(record.meshId, record.tenantId, workspaceId);
      if (owner === null || owner !== input.actorUserId) {
        return { ok: false, code: 'revoke-not-authorized' };
      }
      return { ok: true, value: { revokedBy: 'workspace-admin' } };
    }
    if (input.actorUserId === record.userId) {
      return { ok: true, value: { revokedBy: 'user' } };
    }
    return { ok: false, code: 'revoke-not-authorized' };
  }

  async setTenantUsageEnabled(input: {
    readonly tenantId: string;
    readonly usage: EnrolmentUsage;
    readonly enabled: boolean;
    readonly actorUserId: string;
  }): Promise<AuthorityResult<{ usagesEnabled: readonly string[] }>> {
    const role = await this.store.findTenantMemberRole(this.binding.meshId, input.tenantId, input.actorUserId);
    if (role !== 'tenant-admin') {
      return { ok: false, code: 'tenant-admin-required' };
    }
    const nowIso = this.nowIso();
    await this.store.transaction(async (tx) => {
      await tx.setTenantUsageEnabled(this.binding.meshId, input.tenantId, input.usage, input.enabled, nowIso);
      await tx.advanceStateRevision(this.binding.meshId, input.tenantId);
      await this.audit({
        kind: 'tenant.policy_changed', meshId: this.binding.meshId, tenantId: input.tenantId,
        actor: 'tenant-admin', code: input.enabled ? 'usage-enabled' : 'usage-disabled',
        action: input.usage,
      });
    });
    const policy = await this.store.readTenantPolicy(this.binding.meshId, input.tenantId);
    return { ok: true, value: { usagesEnabled: policy?.usagesEnabled ?? [] } };
  }

  async admitLink(input: {
    readonly meshId: string;
    readonly endpoint: string;
    readonly tenantId: string;
    readonly userId: string;
    readonly enrolmentRef: string;
    readonly nodeId: string;
    readonly usage: EnrolmentUsage;
  }): Promise<AuthorityResult<{ record: EnrolmentRecord }>> {
    if (input.meshId !== this.binding.meshId || input.endpoint !== this.binding.endpoint) {
      return { ok: false, code: 'binding-mismatch' };
    }
    if (!(await this.store.hasTenant(input.meshId, input.tenantId))) {
      return { ok: false, code: 'tenant-not-found' };
    }
    const record = await this.store.findEnrolment(input.enrolmentRef);
    if (!record) {
      return { ok: false, code: 'unknown-enrolment' };
    }
    if (
      record.meshId !== input.meshId || record.tenantId !== input.tenantId
      || record.userId !== input.userId || record.nodeId !== input.nodeId
    ) {
      return { ok: false, code: 'tuple-mismatch' };
    }
    if (record.status === 'revoked') {
      return { ok: false, code: 'enrolment-revoked' };
    }
    const nowIso = this.nowIso();
    if (record.status === 'hard-expired' || Date.parse(nowIso) >= Date.parse(this.effectiveHard(record))) {
      await this.markHardExpired(record.enrolmentRef);
      return { ok: false, code: 'enrolment-hard-expired' };
    }
    if (Date.parse(nowIso) >= Date.parse(record.refreshExpiresAt)) {
      return { ok: false, code: 'enrolment-refresh-expired' };
    }
    // Clause 16 day 1: only the personal workspace admits; shared
    // workspace sync levels (clause 14) stay schema-only and
    // refuse everything above none, as at approval.
    if (record.workspaceScope !== 'personal'
      && record.workspaceScope !== `personal:${record.userId}`) {
      return { ok: false, code: 'workspace-scope-refused' };
    }
    // Usage is mandatory (clauses 12/17): tenant switch, client
    // binding and the step-up gate always run for the named usage.
    if (!ENROLMENT_USAGES.includes(input.usage)) {
      return { ok: false, code: 'usage-required' };
    }
    if (USAGE_OWNER_CLIENT[input.usage] !== this.siteClient) {
      return { ok: false, code: 'usage-client-mismatch' };
    }
    const policy = await this.store.readTenantPolicy(input.meshId, input.tenantId);
    if (policy && !policy.usagesEnabled.includes(input.usage)) {
      return { ok: false, code: 'usage-not-enabled-for-tenant' };
    }
    const gate = this.usageGate(record, input.usage);
    if (!gate.ok) {
      return gate;
    }
    return { ok: true, value: { record } };
  }

  /**
   * Mandatory human context for a revocation: the authenticated site session,
   * bound to the acting user, plus a fresh single-use proof for exactly the
   * operation target. A claimed administrative role never replaces either.
   */
  private async ownerRevokeGate(input: {
    readonly session: SiteSessionContext;
    readonly proof: StepUpProof | null;
    readonly actorUserId: string;
    readonly expectedTargetId: string;
    readonly expectedTenantId: string;
  }): Promise<AuthorityResult<MintedStepUpProof>> {
    if (!input.session || input.session.userId !== input.actorUserId) {
      return { ok: false, code: 'owner-human-session-required' };
    }
    const proofCheck = await this.verifyMintedStepUpProof({
      proof: input.proof,
      expectedPurpose: ENROL_REVOKE_PURPOSE,
      expectedTargetId: input.expectedTargetId,
      expectedTenantId: input.expectedTenantId,
      session: input.session,
    });
    if (!proofCheck.ok) {
      return proofCheck;
    }
    return { ok: true, value: proofCheck.value.minted };
  }

  /**
   * R23 record revocation: an authenticated human session and a fresh proof
   * bound to `enrol-revoke` and this exact enrolment are always required, in
   * every capacity. The capacity itself is resolved from the membership store
   * afterwards; neither the proof nor a claimed role grants it. The only
   * non-human path is the deliberate anomaly-engine revocation
   * (`revokeProvenCustody`), which no HTTP route can reach.
   */
  async revokeRecord(input: {
    readonly enrolmentRef: string;
    readonly actorUserId: string;
    readonly actorRole?: 'tenant-admin' | 'org-admin' | 'workspace-admin';
    readonly actorTenantId?: string;
    readonly actorWorkspaceId?: string;
    readonly session: SiteSessionContext;
    readonly proof: StepUpProof | null;
  }): Promise<AuthorityResult<{ record: EnrolmentRecord }>> {
    const record = await this.store.findEnrolment(input.enrolmentRef);
    if (!record) {
      return { ok: false, code: 'unknown-enrolment' };
    }
    const gate = await this.ownerRevokeGate({
      session: input.session,
      proof: input.proof,
      actorUserId: input.actorUserId,
      expectedTargetId: enrolRevokeTargetId(input.enrolmentRef),
      expectedTenantId: record.tenantId,
    });
    if (!gate.ok) {
      return gate;
    }
    const minted = gate.value;
    const authorized = await this.authorizeRecordAct({ ...input, record });
    if (!authorized.ok) {
      return authorized;
    }
    const nowIso = this.nowIso();
    try {
      const outcome = await this.store.transaction(async (tx) => {
        const revalidated = this.revalidateMintedStepUpProof(minted);
        if (!revalidated.ok) {
          return revalidated;
        }
        const consumed = await tx.consumeStepUpJti({
          jti: minted.jti,
          purpose: minted.purpose,
          targetId: minted.targetId,
          siteSessionId: minted.siteSessionId,
          userId: minted.userId,
          consumedAt: nowIso,
          expiresAt: minted.expiresAt,
        });
        if (!consumed.ok) {
          return consumed;
        }
        const revoked = await tx.revokeEnrolmentRecord(input.enrolmentRef, {
          revokedAt: nowIso, revokedBy: authorized.value.revokedBy, reason: 'revoked',
        });
        if (!revoked.ok) {
          return revoked;
        }
        await this.audit({
          kind: 'enrolment.revoked', meshId: record.meshId, tenantId: record.tenantId,
          enrolmentRef: record.enrolmentRef, nodeId: record.nodeId,
          fingerprint: record.fingerprint, actor: authorized.value.revokedBy,
          code: 'revoked',
        });
        return { ok: true as const, record: revoked.record };
      });
      if (!outcome.ok) {
        return outcome;
      }
      await this.emitLinkClose(input.enrolmentRef, 'revoked');
      return { ok: true, value: { record: outcome.record } };
    } catch (error) {
      if (error instanceof EnrolmentAuditError) {
        return { ok: false, code: 'audit-unavailable' };
      }
      throw error;
    }
  }

  /**
   * R23 instance revocation: the same mandatory human gate, with the proof
   * bound to this enrolment and this exact instance id.
   */
  async revokeInstance(input: {
    readonly enrolmentRef: string;
    readonly instanceId: string;
    readonly actorUserId: string;
    readonly actorRole?: 'tenant-admin' | 'org-admin' | 'workspace-admin';
    readonly actorTenantId?: string;
    readonly actorWorkspaceId?: string;
    readonly session: SiteSessionContext;
    readonly proof: StepUpProof | null;
  }): Promise<AuthorityResult<{ revoked: true }>> {
    const record = await this.store.findEnrolment(input.enrolmentRef);
    if (!record) {
      return { ok: false, code: 'unknown-enrolment' };
    }
    const gate = await this.ownerRevokeGate({
      session: input.session,
      proof: input.proof,
      actorUserId: input.actorUserId,
      expectedTargetId: enrolRevokeInstanceTargetId(input.enrolmentRef, input.instanceId),
      expectedTenantId: record.tenantId,
    });
    if (!gate.ok) {
      return gate;
    }
    const minted = gate.value;
    const authorized = await this.authorizeRecordAct({ ...input, record });
    if (!authorized.ok) {
      return authorized;
    }
    const nowIso = this.nowIso();
    let outcome: AuthorityResult<{ revoked: true }>;
    try {
      outcome = await this.store.transaction(async (tx) => {
        const revalidated = this.revalidateMintedStepUpProof(minted);
        if (!revalidated.ok) {
          return revalidated;
        }
        const consumed = await tx.consumeStepUpJti({
          jti: minted.jti,
          purpose: minted.purpose,
          targetId: minted.targetId,
          siteSessionId: minted.siteSessionId,
          userId: minted.userId,
          consumedAt: nowIso,
          expiresAt: minted.expiresAt,
        });
        if (!consumed.ok) {
          return consumed;
        }
        const revoked = await tx.revokeInstance(
          input.enrolmentRef, input.instanceId, nowIso, authorized.value.revokedBy,
        );
        if (!revoked.ok) {
          return revoked;
        }
        await tx.advanceStateRevision(record.meshId, record.tenantId);
        await this.audit({
          kind: 'enrolment.instance_revoked', meshId: record.meshId, tenantId: record.tenantId,
          enrolmentRef: record.enrolmentRef, instanceId: input.instanceId,
          nodeId: record.nodeId, fingerprint: record.fingerprint,
          actor: authorized.value.revokedBy,
        });
        return { ok: true as const, value: { revoked: true as const } };
      });
    } catch (error) {
      if (error instanceof EnrolmentAuditError) {
        return { ok: false, code: 'audit-unavailable' };
      }
      throw error;
    }
    if (outcome.ok && this.onInstanceRevoked) {
      await this.onInstanceRevoked({
        enrolmentRef: input.enrolmentRef, instanceId: input.instanceId,
      });
    }
    return outcome;
  }

  async bindInstanceVerified(input: {
    readonly enrolmentRef: string;
    readonly instanceId: string;
    readonly instancePublicKey: string;
    readonly sig: string;
  }): Promise<AuthorityResult<{ bound: true }>> {
    const record = await this.store.findEnrolment(input.enrolmentRef);
    if (!record) {
      return { ok: false, code: 'unknown-enrolment' };
    }
    const payload = this.instanceBindPayload({
      meshId: record.meshId, endpoint: record.endpoint, tenantId: record.tenantId,
      nodeId: record.nodeId, instanceId: input.instanceId,
      instancePublicKey: input.instancePublicKey,
    });
    if (!verifyEnrolmentPayload(input.instancePublicKey, payload, input.sig)) {
      return { ok: false, code: 'instance-bind-bad-signature' };
    }
    const raw = decodePublicKey(input.instancePublicKey);
    if (!raw) {
      return { ok: false, code: 'instance-bind-bad-signature' };
    }
    const nowIso = this.nowIso();
    try {
      return await this.store.transaction(async (tx) => {
        const bound = await tx.bindInstance(input.enrolmentRef, {
          instanceId: input.instanceId,
          instancePublicKey: input.instancePublicKey,
          instanceFingerprint: enrolmentFingerprint(raw),
          boundAt: nowIso,
        });
        if (!bound.ok) {
          if (bound.code === 'instance-quota-exceeded') {
            await this.auditBestEffort({
              kind: 'enrolment.refused', meshId: record.meshId, tenantId: record.tenantId,
              enrolmentRef: record.enrolmentRef, instanceId: input.instanceId,
              nodeId: record.nodeId, fingerprint: record.fingerprint,
              code: 'instance-quota-exceeded',
            });
          }
          return bound;
        }
        await tx.advanceStateRevision(record.meshId, record.tenantId);
        await this.audit({
          kind: 'enrolment.instance_bound', meshId: record.meshId, tenantId: record.tenantId,
          enrolmentRef: record.enrolmentRef, instanceId: input.instanceId,
          nodeId: record.nodeId, fingerprint: record.fingerprint, actor: 'node',
        });
        return { ok: true as const, value: { bound: true as const } };
      });
    } catch (error) {
      if (error instanceof EnrolmentAuditError) {
        return { ok: false, code: 'audit-unavailable' };
      }
      throw error;
    }
  }

  // -- clause 19 propagation -------------------------------------------------------

  async validatePropagationFrom(input: {
    readonly tenantId: string;
    readonly userId: string;
    readonly fromMeshId: string;
    readonly fromTenantId: string;
  }): Promise<AuthorityResult<{ validated: true }>> {
    const rules = await this.store.readPropagationRules(this.binding.meshId, input.tenantId);
    const allowed = rules.some(
      (rule) => rule.fromMeshId === input.fromMeshId && rule.fromTenantId === input.fromTenantId,
    );
    if (!allowed) {
      return { ok: false, code: 'propagation-not-allowed' };
    }
    const upserted = await this.store.upsertPropagationUserGrant({
      meshId: this.binding.meshId, tenantId: input.tenantId, userId: input.userId,
      fromMeshId: input.fromMeshId, fromTenantId: input.fromTenantId,
      validated: true, updatedAt: this.nowIso(),
    });
    if (upserted !== 'ok') {
      return { ok: false, code: upserted };
    }
    return { ok: true, value: { validated: true } };
  }

  async checkPropagation(input: {
    readonly tenantId: string;
    readonly userId: string;
    readonly fromMeshId: string;
    readonly fromTenantId: string;
    readonly resourceKind: string;
  }): Promise<AuthorityResult<{ allowed: true }>> {
    const rules = await this.store.readPropagationRules(this.binding.meshId, input.tenantId);
    const rule = rules.find(
      (entry) => entry.fromMeshId === input.fromMeshId && entry.fromTenantId === input.fromTenantId,
    );
    if (!rule || !rule.resourceKinds.includes(input.resourceKind)) {
      return { ok: false, code: 'propagation-refused' };
    }
    const grants = await this.store.readPropagationUserGrants(
      this.binding.meshId, input.tenantId, input.userId,
    );
    const grant = grants.find(
      (entry) => entry.fromMeshId === input.fromMeshId && entry.fromTenantId === input.fromTenantId,
    );
    if (!grant?.validated) {
      return { ok: false, code: 'propagation-refused' };
    }
    return { ok: true, value: { allowed: true } };
  }

  // -- revisioned authority sync image (§7.2 supply side) ----------------------------

  async buildAuthoritySyncImage(input: {
    readonly tenantId: string;
    readonly userId: string;
  }): Promise<AuthoritySyncImage> {
    const records = await this.store.listEnrolmentsForUser(
      this.binding.meshId, input.tenantId, input.userId,
    );
    const rules = await this.store.readPropagationRules(this.binding.meshId, input.tenantId);
    const grants = await this.store.readPropagationUserGrants(
      this.binding.meshId, input.tenantId, input.userId,
    );
    const effective = grants
      .filter((grant) => grant.validated)
      .flatMap((grant) => {
        const rule = rules.find(
          (entry) => entry.fromMeshId === grant.fromMeshId && entry.fromTenantId === grant.fromTenantId,
        );
        return rule ? [{
          fromMeshId: grant.fromMeshId,
          fromTenantId: grant.fromTenantId,
          resourceKinds: rule.resourceKinds,
        }] : [];
      });
    return {
      meshId: this.binding.meshId,
      tenantId: input.tenantId,
      userId: input.userId,
      stateRevision: await this.store.readStateRevision(this.binding.meshId, input.tenantId),
      enrolments: records.map((record) => ({
        enrolmentRef: record.enrolmentRef,
        nodeId: record.nodeId,
        status: record.status,
        usages: [...record.usages],
        workspaceScope: record.workspaceScope,
        revokedAt: record.revokedAt,
        revokedBy: record.revokedBy,
        instances: record.instances.map((instance) => ({
          instanceId: instance.instanceId,
          status: instance.status,
          revokedAt: instance.revokedAt,
          revokedBy: instance.revokedBy,
        })),
      })),
      propagationGrants: effective,
    };
  }

  validateAuthoritySyncImage(
    image: AuthoritySyncImage,
    expectedRevision: number,
  ): AuthorityResult<{ valid: true }> {
    if (image.stateRevision !== expectedRevision) {
      return { ok: false, code: 'sync-state-invalid' };
    }
    if (image.meshId !== this.binding.meshId) {
      return { ok: false, code: 'sync-state-invalid' };
    }
    if (image.propagationGrants.length > 256) {
      return { ok: false, code: 'sync-state-invalid' };
    }
    const refs = new Set<string>();
    for (const enrolment of image.enrolments) {
      if (refs.has(enrolment.enrolmentRef)) {
        return { ok: false, code: 'sync-state-invalid' };
      }
      refs.add(enrolment.enrolmentRef);
    }
    return { ok: true, value: { valid: true } };
  }

  async revokeProvenCustody(
    record: EnrolmentRecord,
    priorGeneration: number,
  ): Promise<AuthorityResult<never>> {
    const nowIso = this.nowIso();
    const newGeneration = priorGeneration + 1;
    const revoked = await this.store.revokeEnrolmentRecord(record.enrolmentRef, {
      revokedAt: nowIso, revokedBy: 'anomaly-engine', reason: 'proven-custody',
    });
    if (!revoked.ok) {
      return { ok: false, code: revoked.code };
    }
    await this.auditBestEffort({
      kind: 'enrolment.anomaly.revoked', meshId: record.meshId, tenantId: record.tenantId,
      enrolmentRef: record.enrolmentRef, nodeId: record.nodeId,
      fingerprint: record.fingerprint, action: 'revoke-proven-custody',
      signalCodes: ['link.active_supersede'],
      networkSignalsMode: this.config.edgeClientIpMode,
      linkGenerations: [priorGeneration, newGeneration],
    });
    await this.auditBestEffort({
      kind: 'enrolment.revoked', meshId: record.meshId, tenantId: record.tenantId,
      enrolmentRef: record.enrolmentRef, nodeId: record.nodeId,
      fingerprint: record.fingerprint, actor: 'anomaly-engine',
      code: 'proven-custody', linkGenerations: [priorGeneration, newGeneration],
    });
    this.dropLiveLink(record.enrolmentRef);
    if (this.onLinkClose) {
      await this.onLinkClose({
        enrolmentRef: record.enrolmentRef, reason: 'proven-custody',
        linkGenerations: [priorGeneration, newGeneration],
      });
    }
    return { ok: false, code: 'proven-custody', retryable: false };
  }
}

export interface AuthoritySyncImage {
  readonly meshId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly stateRevision: number;
  readonly enrolments: readonly {
    readonly enrolmentRef: string;
    readonly nodeId: string;
    readonly status: string;
    readonly usages: readonly string[];
    readonly workspaceScope: string;
    readonly revokedAt?: string;
    readonly revokedBy?: string;
    readonly instances: readonly {
      readonly instanceId: string;
      readonly status: string;
      readonly revokedAt?: string;
      readonly revokedBy?: string;
    }[];
  }[];
  readonly propagationGrants: readonly {
    readonly fromMeshId: string;
    readonly fromTenantId: string;
    readonly resourceKinds: readonly string[];
  }[];
}

export interface HandshakeOutcome {
  readonly serverTime: string;
  readonly linkGeneration: number;
  readonly linkAuthExpiresAt: string;
  readonly refreshExpiresAt: string;
  readonly hardExpiresAt: string;
  readonly stepUpRequired: boolean;
}
