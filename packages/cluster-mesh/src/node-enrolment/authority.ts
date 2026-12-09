// Enrolment authority (WET-2.2 clauses 9-12, 17-18, 23, 25-27): the
// ceremony router with library-wide request-bound per-workstation 2FA, the
// single HTTPS proof-of-possession refresh, hard-expiry lifecycle, anomaly
// evidence classes, policy admission and revocation. Trunk wire types are
// consumed through the minimal local signing interface in ./signing.js;
// RM-C's ./trunk verifier joins at publication time.
import { Buffer } from 'node:buffer';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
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

export interface EnrolmentBinding {
  readonly meshId: string;
  readonly endpoint: string;
}

export interface SiteSessionContext {
  readonly userId: string;
  readonly siteSessionId: string;
}

export interface StepUpProof {
  readonly jti: string;
  readonly purpose: string;
  readonly targetId: string;
  readonly siteSessionId: string;
  readonly userId: string;
  readonly acr: string;
  readonly amr: readonly string[];
  readonly authTime: string;
  readonly stepUpIssuedAt: string;
}

export interface CeremonyInstanceRequest {
  readonly instanceId: string;
  readonly instancePublicKey: string;
  readonly sig: string;
}

export interface CeremonyOpenInput {
  readonly meshId: string;
  readonly endpoint: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly nodeId: string;
  readonly publicKey: string;
  readonly deviceName: string;
  readonly clientMeta: ClientMetaTuple;
  readonly usages: readonly EnrolmentUsage[];
  readonly workspaceScope: string;
  readonly instances?: readonly CeremonyInstanceRequest[];
  readonly sig: string;
}

export type AuthorityResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly retryable?: boolean; readonly retryAfterSec?: number };

export interface EnrolmentAuthorityOptions {
  readonly store: EnrolmentStore;
  readonly binding: EnrolmentBinding;
  readonly config?: EnrolmentSecurityConfig | Record<string, unknown>;
  readonly siteClient: 'remote' | 'pages';
  readonly audit?: EnrolmentAuditPort;
  readonly now?: () => Date;
  readonly refreshNonceKey?: Uint8Array;
  readonly requiredAcr?: string;
  readonly requiredAmr?: readonly string[];
  readonly networkLookup?: import('./anomaly.js').NetworkLookupPort | null;
  readonly trustedProxyCidrs?: readonly string[];
  readonly onLinkClose?: (event: {
    readonly enrolmentRef: string;
    readonly reason: 'revoked' | 'proven-custody' | 'hard-expired' | 'superseded';
  }) => void | Promise<void>;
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
}

export class EnrolmentAuthority {
  readonly store: EnrolmentStore;
  readonly binding: EnrolmentBinding;
  readonly config: EnrolmentSecurityConfig;
  readonly siteClient: 'remote' | 'pages';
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
  private readonly handshakeChallenges = new Map<string, {
    readonly meshId: string; readonly endpoint: string; readonly tenantId: string;
    readonly serverTime: string; readonly issuedAtMs: number; consumed: boolean;
  }>();
  private readonly liveLinks = new Map<string, LiveLink>();
  private readonly signatureRejections = new Map<string, { windowStartMs: number; count: number }>();
  private refreshInFlight = 0;

  constructor(options: EnrolmentAuthorityOptions) {
    this.store = options.store;
    this.binding = options.binding;
    this.config = options.config === undefined
      ? DEFAULT_ENROLMENT_SECURITY_CONFIG
      : parseEnrolmentSecurityConfig(options.config);
    this.siteClient = options.siteClient;
    this.auditPort = options.audit ?? null;
    this.clock = options.now ?? (() => new Date());
    this.refreshNonceKey = options.refreshNonceKey ?? null;
    this.requiredAcr = options.requiredAcr ?? 'passkey-fresh';
    this.requiredAmr = options.requiredAmr ?? ['hwk', 'user', 'mfa'];
    this.onLinkClose = options.onLinkClose;
    this.onLinkRefresh = options.onLinkRefresh;
    this.onLifecycle = options.onLifecycle;
    this.networkLookup = options.networkLookup ?? null;
    this.trustedProxyCidrs = options.trustedProxyCidrs ?? [];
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

  validateStepUpProof(input: {
    readonly proof: StepUpProof | null | undefined;
    readonly expectedPurpose: string;
    readonly expectedTargetId: string;
    readonly session: SiteSessionContext;
  }): AuthorityResult<StepUpProof> {
    const { proof, session } = input;
    if (!proof) {
      return { ok: false, code: 'step-up-required' };
    }
    if (
      proof.purpose !== input.expectedPurpose
      || proof.targetId !== input.expectedTargetId
      || proof.siteSessionId !== session.siteSessionId
      || proof.userId !== session.userId
    ) {
      return { ok: false, code: 'step-up-target-mismatch' };
    }
    if (proof.acr !== this.requiredAcr || !this.requiredAmr.every((amr) => proof.amr.includes(amr))) {
      return { ok: false, code: 'step-up-assurance-refused' };
    }
    const authMs = Date.parse(proof.authTime);
    const issuedMs = Date.parse(proof.stepUpIssuedAt);
    if (Number.isNaN(authMs) || Number.isNaN(issuedMs)) {
      return { ok: false, code: 'step-up-auth-time-invalid' };
    }
    const authSec = Math.floor(authMs / 1000);
    const issuedSec_floor = Math.floor(issuedMs / 1000);
    const nowSec = Math.floor(this.nowMs() / 1000);
    // 5 s inter-pod NTP skew leeway on both bounds (clause 12).
    if (authSec < issuedSec_floor - 5 || authSec > nowSec + 5) {
      return { ok: false, code: 'step-up-auth-time-invalid' };
    }
    if (nowSec - authSec > this.config.maxStepUpProofAgeSec) {
      return { ok: false, code: 'step-up-proof-expired' };
    }
    return { ok: true, value: proof };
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
    return {
      action: 'enrol.ceremony-open',
      meshId: input.meshId,
      endpoint: input.endpoint,
      tenantId: input.tenantId,
      userId: input.userId,
      nodeId: input.nodeId,
      publicKey: input.publicKey,
      deviceName: input.deviceName,
      clientMeta: input.clientMeta,
      usages: [...input.usages],
      workspaceScope: input.workspaceScope,
      instances: (input.instances ?? []).map((entry) => ({
        instanceId: entry.instanceId,
        instancePublicKey: entry.instancePublicKey,
        sig: entry.sig,
      })),
    };
  }

  instanceBindPayload(input: {
    readonly meshId: string;
    readonly endpoint: string;
    readonly tenantId: string;
    readonly nodeId: string;
    readonly instanceId: string;
    readonly instancePublicKey: string;
  }): Record<string, unknown> {
    return { action: 'instance.bind', ...input };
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
    if (
      input.usages.length === 0
      || !input.usages.every((usage) => ENROLMENT_USAGES.includes(usage))
      || new Set(input.usages).size !== input.usages.length
    ) {
      return { ok: false, code: 'ceremony-usages-invalid' };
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
    if (await this.store.isPublicKeyBlacklisted(input.publicKey)) {
      await this.auditBestEffort({
        kind: 'enrolment.ceremony_refused', meshId: input.meshId, tenantId: input.tenantId,
        nodeId: input.nodeId, fingerprint, code: 'public-key-revoked',
      });
      return { ok: false, code: 'public-key-revoked' };
    }
    const nowIso = this.nowIso();
    return this.store.transaction(async (tx) => {
      await tx.sweepExpiredCeremonies(nowIso);
      const byKey = await tx.countPendingCeremonies({ nowIso, publicKey: input.publicKey });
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
        publicKey: input.publicKey,
        fingerprint,
        deviceName: input.deviceName,
        clientMeta: input.clientMeta,
        requestedUsages: [...input.usages],
        workspaceScope: input.workspaceScope,
        instances: instances.map((entry) => {
          const instanceRaw = decodePublicKey(entry.instancePublicKey) as Uint8Array;
          return {
            instanceId: entry.instanceId,
            instancePublicKey: entry.instancePublicKey,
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
    const digest = Buffer.from(codeHash(code), 'hex');
    const expected = Buffer.from(ceremony.codeHash, 'hex');
    const matches = digest.length === expected.length && timingSafeEqual(digest, expected);
    if (matches) {
      return { ok: true };
    }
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
    readonly sessionUserId: string;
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
    const loaded = await this.loadPendingCeremony(input.ceremonyRef);
    if (!loaded.ok) {
      return { ok: false, code: loaded.code };
    }
    if (loaded.ceremony.userId !== input.sessionUserId) {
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

  async denyCeremony(input: {
    readonly ceremonyRef: string;
    readonly code: string;
    readonly session: SiteSessionContext;
  }): Promise<AuthorityResult<{ denied: true }>> {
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
      await tx.markCeremonyDenied(ceremony.ceremonyRef);
      await this.audit({
        kind: 'enrolment.denied', meshId: ceremony.meshId, tenantId: ceremony.tenantId,
        nodeId: ceremony.nodeId, fingerprint: ceremony.fingerprint, actor: 'user',
      });
      return { ok: true as const, value: { denied: true as const } };
    });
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
    const payload = {
      action: 'enrol.ceremony-poll',
      ceremonyRef: input.ceremonyRef,
      pollNonce: input.pollNonce,
    };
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
    const proofCheck = this.validateStepUpProof({
      proof: input.proof,
      expectedPurpose: 'enrol-approve',
      expectedTargetId: input.ceremonyRef,
      session: input.session,
    });
    if (!proofCheck.ok) {
      return proofCheck;
    }
    const proof = proofCheck.value;
    for (const usage of ceremony.requestedUsages) {
      if (USAGE_OWNER_CLIENT[usage as EnrolmentUsage] !== this.siteClient) {
        await this.auditBestEffort({
          kind: 'enrolment.refused', meshId: ceremony.meshId, tenantId: ceremony.tenantId,
          nodeId: ceremony.nodeId, fingerprint: ceremony.fingerprint, code: 'usage-client-mismatch',
        });
        return { ok: false, code: 'usage-client-mismatch' };
      }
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
        const consumed = await tx.consumeStepUpJti({
          jti: proof.jti,
          purpose: proof.purpose,
          targetId: proof.targetId,
          siteSessionId: proof.siteSessionId,
          userId: proof.userId,
          consumedAt: nowIso,
          expiresAt: isoAddMs(proof.authTime, this.config.maxStepUpProofAgeSec * 1000 + 600_000),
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
            acr: proof.acr,
            amr: [...proof.amr],
            authTime: proof.authTime,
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

  liveLink(enrolmentRef: string): LiveLink | undefined {
    return this.liveLinks.get(enrolmentRef);
  }

  setLiveLink(enrolmentRef: string, link: LiveLink): void {
    this.liveLinks.set(enrolmentRef, link);
  }

  dropLiveLink(enrolmentRef: string): void {
    this.liveLinks.delete(enrolmentRef);
  }

  async emitLinkClose(enrolmentRef: string, reason: 'revoked' | 'proven-custody' | 'hard-expired' | 'superseded'): Promise<void> {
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
    meshId: string; endpoint: string; tenantId: string; serverTime: string; issuedAtMs: number; consumed: boolean;
  }> {
    return this.handshakeChallenges;
  }
}
