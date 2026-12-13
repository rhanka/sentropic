import { createHash } from 'node:crypto';

// WET-2.2 clause 2-4 domain types shared by the node-enrolment store, the
// ceremony engine and the authority. Public-repo safe: no client or
// customer identifiers.

export type EnrolmentUsage =
  | 'sessions.observe'
  | 'sessions.operate'
  | 'artifacts.publish';

export const ENROLMENT_USAGES: readonly EnrolmentUsage[] = [
  'sessions.observe',
  'sessions.operate',
  'artifacts.publish',
];

export type EnrolmentStatus =
  | 'live'
  | 'step-up-required'
  | 'hard-expired'
  | 'revoked';

export type EnrolmentActor =
  | 'user'
  | 'workspace-admin'
  | 'org-admin'
  | 'tenant-admin'
  | 'node'
  | 'anomaly-engine';

export type EnrolmentSignalSource = 'handshake' | 'refresh';

/**
 * Maximum number of instance sub-identities bound to one enrolment record,
 * counting revoked ones against the quota (clause 7).
 */
export const ENROLMENT_MAX_INSTANCES_PER_RECORD = 4096;

/**
 * Maximum number of clause 19 propagation user-grant tuples per attachment.
 */
export const PROPAGATION_MAX_GRANT_TUPLES = 256;

export interface ClientMetaTuple {
  readonly clientVersion: string;
  readonly platform: string;
  readonly arch: string;
}

/** Client family: the segment before the first '.' of clientVersion. */
export function clientFamilyOf(clientMeta: ClientMetaTuple): string {
  const dot = clientMeta.clientVersion.indexOf('.');
  return dot === -1
    ? clientMeta.clientVersion
    : clientMeta.clientVersion.substring(0, dot);
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/**
 * Clause 24 public-key fingerprint: SHA-256 over the raw 32-byte key, first
 * 10 digest bytes, RFC 4648 base32 (A-Z2-7, MSB first, no padding), grouped
 * in blocks of four: XXXX-XXXX-XXXX-XXXX.
 */
export function enrolmentFingerprint(rawPublicKey: Uint8Array): string {
  if (!(rawPublicKey instanceof Uint8Array) || rawPublicKey.length !== 32) {
    throw new TypeError('enrolment-fingerprint-input-invalid');
  }
  const digest = createHash('sha256').update(rawPublicKey).digest();
  let bits = 0;
  let bitCount = 0;
  let out = '';
  for (const byte of digest.subarray(0, 10)) {
    bits = (bits << 8) | byte;
    bitCount += 8;
    while (bitCount >= 5) {
      out += BASE32_ALPHABET[(bits >>> (bitCount - 5)) & 0x1f];
      bitCount -= 5;
    }
  }
  const chars = out.substring(0, 16);
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}-${chars.slice(12, 16)}`;
}

/** Adds whole days to an ISO-8601 UTC timestamp (same-ms precision). */
export function isoAddDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 86_400_000).toISOString();
}

export interface ApprovalRecord {
  readonly client: string;
  readonly acr: string;
  readonly amr: readonly string[];
  readonly authTime: string;
  readonly jti: string;
}

export interface NewInstanceIdentity {
  readonly instanceId: string;
  readonly instancePublicKey: string;
  readonly instanceFingerprint: string;
  readonly boundAt: string;
}

export interface InstanceIdentity extends NewInstanceIdentity {
  readonly status: 'live' | 'revoked';
  readonly revokedAt?: string;
  readonly revokedBy?: EnrolmentActor;
}

export interface StepUpSnapshot {
  readonly source: EnrolmentSignalSource;
  readonly signalCodes: readonly string[];
  readonly asn?: string;
  readonly country?: string;
  readonly clientMeta: ClientMetaTuple;
  readonly linkGeneration?: number;
  readonly observedAt: string;
}

export interface NewEnrolmentRecord {
  readonly enrolmentRef: string;
  readonly meshId: string;
  readonly endpoint: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly nodeId: string;
  readonly publicKey: string;
  readonly fingerprint: string;
  readonly deviceName: string;
  readonly usages: readonly EnrolmentUsage[];
  readonly workspaceScope: string;
  readonly approval: ApprovalRecord;
  readonly approvedAt: string;
  readonly hardExpiresAt: string;
  readonly lastRefreshedAt: string;
  readonly refreshExpiresAt: string;
  readonly linkAuthExpiresAt: string;
  readonly status: EnrolmentStatus;
  readonly stepUpRequired: boolean;
  readonly stepUpChallengeId?: string;
  readonly stepUpSetAt?: string;
  readonly stepUpSnapshot?: StepUpSnapshot;
  readonly anomalyAction?: 'step-up-2fa' | 'revoke-proven-custody';
  readonly anomalySignalCodes?: readonly string[];
  readonly anomalyLastEvaluatedAt?: string;
  readonly previousEnrolmentRef?: string;
  readonly instances: readonly NewInstanceIdentity[];
}

export interface EnrolmentRecord extends NewEnrolmentRecord {
  readonly revokedAt?: string;
  readonly revokedBy?: EnrolmentActor;
  readonly instances: readonly InstanceIdentity[];
}

export interface KnownNetworkEntry {
  readonly asn: string;
  readonly country: string;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
}

export interface KnownFingerprintEntry {
  readonly clientFamily: string;
  readonly platform: string;
  readonly arch: string;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
}

export interface LastObserved {
  readonly observedAt: string;
  readonly asn?: string;
  readonly country?: string;
  readonly clientMeta: ClientMetaTuple;
}

export interface HabitProfile {
  readonly knownNetworks: readonly KnownNetworkEntry[];
  readonly knownFingerprints: readonly KnownFingerprintEntry[];
  readonly lastObserved: LastObserved | null;
}

export interface PropagationAllowRule {
  readonly fromMeshId: string;
  readonly fromTenantId: string;
  readonly resourceKinds: readonly string[];
  readonly updatedAt: string;
}

export interface PropagationUserGrant {
  readonly fromMeshId: string;
  readonly fromTenantId: string;
  readonly validated: boolean;
  readonly updatedAt: string;
}

export interface ReviewClock {
  readonly firstEnrolledAt: string;
  readonly writeReviewAt: string;
}
