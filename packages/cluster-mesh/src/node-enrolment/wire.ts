// Public enrolment wire contract (RM-E2 R21/R23): the canonical step-up
// proof shared with `@sentropic/auth-hono/site-login`, request/outcome types
// with strict runtime codecs, JCS canonicalization, Ed25519 signing helpers,
// payload builders, route constants and approval URLs. Both sides replay the
// versioned corpus under tests/remote/conformance, so a workstation client
// never imports authority internals to speak the protocol.
import type { KeyObject } from 'node:crypto';
import { isBoundedClientMeta, signEnrolmentPayload } from './signing.js';
import { ENROLMENT_USAGES } from './types.js';
import type { ClientMetaTuple, EnrolmentUsage } from './types.js';

export { jcsCanonicalize } from '../sessions/relay-wire.js';
export {
  canonicalPublicKeyBase64, decodePublicKey, effectiveHardExpiresAt, isBoundedClientMeta,
  publicKeyObject, rawPublicKeyBase64, rawPublicKeyBytes, signEnrolmentPayload,
  verifyEnrolmentPayload,
} from './signing.js';
export {
  clientFamilyOf, enrolmentFingerprint, ENROLMENT_MAX_INSTANCES_PER_RECORD, ENROLMENT_USAGES,
  PROPAGATION_MAX_GRANT_TUPLES,
} from './types.js';
export type {
  ApprovalRecord, ClientMetaTuple, EnrolmentRecord, EnrolmentStatus, EnrolmentUsage,
} from './types.js';

/**
 * The one canonical clause-12 step-up proof: the exact record
 * `@sentropic/auth-hono/site-login` mints after verifying the fresh ID token
 * (`site-login/types.ts`). `authTime` is epoch seconds, `expiresAt` epoch
 * milliseconds. Assurance (`acr`/`amr`) is deliberately absent: it is verified
 * server-side from the ID token and never travels in the client record.
 */
export interface StepUpProof {
  readonly jti: string;
  readonly purpose: string;
  readonly targetId: string;
  readonly siteSessionId: string;
  readonly userId: string;
  readonly client: string;
  readonly tenantId: string;
  readonly authTime: number;
  readonly expiresAt: number;
}

const STEP_UP_PROOF_FIELDS = [
  'jti', 'purpose', 'targetId', 'siteSessionId', 'userId',
  'client', 'tenantId', 'authTime', 'expiresAt',
] as const;

/**
 * Server-side assurance verified from the ID token by the trusted site-login
 * adapter, returned alongside the proof at mint time. Never accepted from a
 * browser body and never inferred from `sub`.
 */
export interface StepUpAssurance {
  readonly acr: string;
  readonly amr: readonly string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isText = (value: unknown, max: number = 512): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max;

const isEpochSeconds = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

const isEpochMillis = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

const isIsoInstant = (value: unknown): value is string =>
  typeof value === 'string'
  && !Number.isNaN(Date.parse(value))
  && new Date(Date.parse(value)).toISOString() === value;

const isTextArray = (value: unknown, max: number): value is readonly string[] =>
  Array.isArray(value) && value.every((entry) => isText(entry, 64)) && value.length <= max;

const hasExactKeys = (record: Record<string, unknown>, fields: readonly string[]): boolean =>
  Object.keys(record).length === fields.length && fields.every((field) => field in record);

/**
 * Strict field gate for one wire record: every required field is present and
 * nothing outside `required` + `optional` exists. A body that carries an
 * unexpected field is refused instead of being silently narrowed, so a peer can
 * never smuggle data the receiver never validated (review MAJOR).
 */
const hasAllowedKeys = (
  record: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean =>
  required.every((field) => Object.hasOwn(record, field))
  && Object.keys(record).every((field) => required.includes(field) || optional.includes(field));

/**
 * Strict shape gate for the canonical proof (review BLOCKER): exactly the nine
 * typed fields, every string non-empty and bounded, `authTime` integer epoch
 * seconds, `expiresAt` integer epoch milliseconds. Anything else — a string
 * `amr`, a synthesized `acr`, a missing `jti`, an injected field — is refused
 * before any field is trusted.
 */
export function parseStepUpProof(value: unknown): StepUpProof | null {
  if (!isRecord(value) || !hasExactKeys(value, STEP_UP_PROOF_FIELDS)) {
    return null;
  }
  for (const field of STEP_UP_PROOF_FIELDS) {
    if (field === 'authTime' || field === 'expiresAt') {
      continue;
    }
    if (!isText(value[field])) {
      return null;
    }
  }
  if (!isEpochSeconds(value.authTime) || !isEpochMillis(value.expiresAt)) {
    return null;
  }
  return value as unknown as StepUpProof;
}

/**
 * The one exact ACR wire value a fresh passkey step-up carries
 * (`@sentropic/auth-hono/site-login` `PASSKEY_FRESH_ACR`). The bare word
 * `passkey-fresh` is a prose nickname and is never a wire value.
 */
export const OWNER_STEP_UP_ACR = 'urn:sentropic:loa:passkey-fresh' as const;

/** Step-up purpose for a ceremony approval proof (clause 12). */
export const ENROL_APPROVE_PURPOSE = 'enrol-approve';

/**
 * Step-up purpose for a ceremony denial proof. The RP site-login purpose
 * allowlist is extended with this value for the enrolment surface; the
 * authority compares the purpose exactly.
 */
export const ENROL_DENY_PURPOSE = 'enrol-deny';

/** Step-up purpose for a human revocation proof (record or instance). */
export const ENROL_REVOKE_PURPOSE = 'enrol-revoke';

/** Step-up purpose for an anomaly confirmation proof (clause 12/27). */
export const ANOMALY_STEP_UP_PURPOSE = 'anomaly-step-up';

/** The owner-act purposes a trusted site-login mint may issue. */
export const OWNER_STEP_UP_PURPOSES: readonly string[] = [
  ENROL_APPROVE_PURPOSE,
  ENROL_DENY_PURPOSE,
  ENROL_REVOKE_PURPOSE,
  ANOMALY_STEP_UP_PURPOSE,
];

/** The AMR superset a fresh passkey step-up carries (`hwk`, `user`, `mfa`). */
export const OWNER_STEP_UP_AMR: readonly string[] = ['hwk', 'user', 'mfa'];

/** Approval proofs bind to exactly this ceremony reference. */
export function enrolApproveTargetId(ceremonyRef: string): string {
  return ceremonyRef;
}

/** Denial proofs bind to exactly the same ceremony reference. */
export function enrolDenyTargetId(ceremonyRef: string): string {
  return ceremonyRef;
}

/** Record revocation proofs bind to exactly this enrolment. */
export function enrolRevokeTargetId(enrolmentRef: string): string {
  return enrolmentRef;
}

/** Instance revocation proofs bind to the enrolment and the instance. */
export function enrolRevokeInstanceTargetId(enrolmentRef: string, instanceId: string): string {
  return `${enrolmentRef}:${instanceId}`;
}

/** Anomaly step-up proofs bind to the enrolment and its challenge id. */
export function anomalyStepUpTargetId(enrolmentRef: string, stepUpChallengeId: string): string {
  return `${enrolmentRef}:${stepUpChallengeId}`;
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

export interface CeremonyOpenOutcome {
  readonly ceremonyRef: string;
  readonly code: string;
  readonly pollNonce: string;
  readonly expiresAt: string;
  readonly fingerprint: string;
  readonly approvalUrl?: string;
}

export interface CeremonyPollRequest {
  readonly ceremonyRef: string;
  readonly pollNonce: string;
  readonly sig: string;
}

export interface CeremonyPollOutcome {
  readonly status: 'unknown' | 'pending' | 'enrolled' | 'denied' | 'expired';
  readonly pollNonce?: string;
  readonly enrolmentRef?: string;
  readonly hardExpiresAt?: string;
  readonly refreshExpiresAt?: string;
}

export interface RefreshChallengeRequest {
  readonly meshId: string;
  readonly endpoint: string;
  readonly tenantId: string;
  readonly enrolmentRef: string;
  readonly nodeId: string;
}

export interface RefreshChallengeOutcome {
  readonly refreshNonce: string;
  readonly serverTime: string;
  readonly expiresAt: string;
}

export interface RefreshInput {
  readonly meshId: string;
  readonly endpoint: string;
  readonly tenantId: string;
  readonly enrolmentRef: string;
  readonly nodeId: string;
  readonly refreshNonce: string;
  readonly clientMeta: ClientMetaTuple;
  readonly clientTime: string;
  readonly sig: string;
}

export interface RefreshOutcome {
  readonly serverTime: string;
  readonly lastRefreshedAt: string;
  readonly refreshExpiresAt: string;
  readonly hardExpiresAt: string;
  readonly linkAuthExpiresAt: string;
  readonly stepUpRequired: boolean;
}

export interface EnrolmentStatusInput {
  readonly meshId: string;
  readonly endpoint: string;
  readonly tenantId: string;
  readonly enrolmentRef: string;
  readonly nodeId: string;
  readonly nonce: string;
  readonly clientTime: string;
  readonly sig: string;
}

export interface EnrolmentStatusOutcome {
  readonly status: 'active' | 'revoked' | 'hard-expired' | 'unknown';
  readonly serverTime: string;
  readonly enrolmentRef?: string;
  readonly revokedAt?: string;
  readonly reason?: string;
  readonly revokedBy?: string;
  readonly hardExpiresAt?: string;
  readonly refreshExpiresAt?: string;
  readonly stepUpRequired?: boolean;
}

export function ceremonyOpenPayload(input: Omit<CeremonyOpenInput, 'sig'>): Record<string, unknown> {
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

export function instanceBindPayload(input: {
  readonly meshId: string;
  readonly endpoint: string;
  readonly tenantId: string;
  readonly nodeId: string;
  readonly instanceId: string;
  readonly instancePublicKey: string;
}): Record<string, unknown> {
  return { action: 'instance.bind', ...input };
}

export function ceremonyPollPayload(input: {
  readonly ceremonyRef: string;
  readonly pollNonce: string;
}): Record<string, unknown> {
  return {
    action: 'enrol.ceremony-poll',
    ceremonyRef: input.ceremonyRef,
    pollNonce: input.pollNonce,
  };
}

export function refreshPayload(input: Omit<RefreshInput, 'sig'>): Record<string, unknown> {
  return {
    action: 'enrol.refresh',
    meshId: input.meshId,
    endpoint: input.endpoint,
    tenantId: input.tenantId,
    enrolmentRef: input.enrolmentRef,
    nodeId: input.nodeId,
    refreshNonce: input.refreshNonce,
    clientMeta: input.clientMeta,
    clientTime: input.clientTime,
  };
}

export function enrolmentStatusPayload(
  input: Omit<EnrolmentStatusInput, 'sig'>,
): Record<string, unknown> {
  return {
    action: 'enrol.status',
    meshId: input.meshId,
    endpoint: input.endpoint,
    tenantId: input.tenantId,
    enrolmentRef: input.enrolmentRef,
    nodeId: input.nodeId,
    nonce: input.nonce,
    clientTime: input.clientTime,
  };
}

// -- runtime codecs ---------------------------------------------------------
// Every exported wire type has a decoder: a client parses what it receives and
// the authority parses what it accepts, so a malformed or extended body can
// never slip through a structural cast.

const CEREMONY_INSTANCE_REQUEST_FIELDS = ['instanceId', 'instancePublicKey', 'sig'] as const;

const CEREMONY_OPEN_REQUEST_FIELDS = [
  'meshId', 'endpoint', 'tenantId', 'userId', 'nodeId', 'publicKey', 'deviceName',
  'clientMeta', 'usages', 'workspaceScope', 'sig',
] as const;

const parseCeremonyInstanceRequest = (value: unknown): CeremonyInstanceRequest | null => {
  if (!isRecord(value) || !hasAllowedKeys(value, CEREMONY_INSTANCE_REQUEST_FIELDS)) {
    return null;
  }
  const { instanceId, instancePublicKey, sig } = value;
  if (!isText(instanceId, 128) || !isText(instancePublicKey, 256) || !isText(sig, 256)) {
    return null;
  }
  return { instanceId, instancePublicKey, sig };
};

export function parseCeremonyOpenRequest(value: unknown): CeremonyOpenInput | null {
  if (
    !isRecord(value)
    || !hasAllowedKeys(value, CEREMONY_OPEN_REQUEST_FIELDS, ['instances'])
  ) {
    return null;
  }
  const {
    meshId, endpoint, tenantId, userId, nodeId, publicKey, deviceName,
    clientMeta, usages, workspaceScope, instances, sig,
  } = value;
  if (!isText(meshId, 128) || !isText(endpoint, 512) || !isText(tenantId, 128)
    || !isText(userId, 128) || !isText(nodeId, 128) || !isText(publicKey, 256)
    || !isText(deviceName, 128) || !isText(sig, 256) || !isText(workspaceScope, 128)) {
    return null;
  }
  if (!isBoundedClientMeta(clientMeta)) {
    return null;
  }
  if (!Array.isArray(usages) || usages.length === 0 || usages.length > 8) {
    return null;
  }
  const parsedUsages: EnrolmentUsage[] = [];
  for (const usage of usages) {
    // Enum membership, never a cast: an unknown usage is refused, not carried.
    if (!ENROLMENT_USAGES.includes(usage as EnrolmentUsage)) {
      return null;
    }
    parsedUsages.push(usage as EnrolmentUsage);
  }
  let parsedInstances: CeremonyInstanceRequest[] | undefined;
  if (instances !== undefined) {
    if (!Array.isArray(instances)) {
      return null;
    }
    const parsed = instances.map(parseCeremonyInstanceRequest);
    if (parsed.some((entry) => entry === null)) {
      return null;
    }
    parsedInstances = parsed as CeremonyInstanceRequest[];
  }
  const input: CeremonyOpenInput = {
    meshId,
    endpoint,
    tenantId,
    userId,
    nodeId,
    publicKey,
    deviceName,
    clientMeta,
    usages: parsedUsages,
    workspaceScope,
    sig,
    ...(parsedInstances === undefined ? {} : { instances: parsedInstances }),
  };
  return input;
}

const CEREMONY_OPEN_OUTCOME_FIELDS = [
  'ceremonyRef', 'code', 'pollNonce', 'expiresAt', 'fingerprint',
] as const;

export function parseCeremonyOpenOutcome(value: unknown): CeremonyOpenOutcome | null {
  if (!isRecord(value) || !hasAllowedKeys(value, CEREMONY_OPEN_OUTCOME_FIELDS, ['approvalUrl'])) {
    return null;
  }
  const { ceremonyRef, code, pollNonce, expiresAt, fingerprint, approvalUrl } = value;
  if (!isText(ceremonyRef, 128) || !isText(code, 128) || !isText(pollNonce, 128)
    || !isIsoInstant(expiresAt) || !isText(fingerprint, 128)) {
    return null;
  }
  if (approvalUrl !== undefined && !isText(approvalUrl, 2048)) {
    return null;
  }
  return {
    ceremonyRef, code, pollNonce, expiresAt, fingerprint,
    ...(approvalUrl === undefined ? {} : { approvalUrl }),
  };
}

const CEREMONY_POLL_REQUEST_FIELDS = ['ceremonyRef', 'pollNonce', 'sig'] as const;

export function parseCeremonyPollRequest(value: unknown): CeremonyPollRequest | null {
  if (!isRecord(value) || !hasAllowedKeys(value, CEREMONY_POLL_REQUEST_FIELDS)) {
    return null;
  }
  const { ceremonyRef, pollNonce, sig } = value;
  if (!isText(ceremonyRef, 128) || !isText(pollNonce, 128) || !isText(sig, 256)) {
    return null;
  }
  return { ceremonyRef, pollNonce, sig };
}

const CEREMONY_POLL_STATUSES = ['unknown', 'pending', 'enrolled', 'denied', 'expired'] as const;

// Each poll state carries exactly the fields the authority emits for it: a
// `pending` body with an `enrolmentRef`, an `enrolled` body without one, or an
// `unknown` body with anything at all is a different message and is refused.
const CEREMONY_POLL_OUTCOME_SHAPE: Record<
  (typeof CEREMONY_POLL_STATUSES)[number],
  { readonly required: readonly string[]; readonly optional: readonly string[] }
> = {
  unknown: { required: [], optional: [] },
  pending: { required: ['pollNonce'], optional: [] },
  enrolled: { required: ['pollNonce', 'enrolmentRef'], optional: ['hardExpiresAt', 'refreshExpiresAt'] },
  denied: { required: ['pollNonce'], optional: [] },
  expired: { required: ['pollNonce'], optional: [] },
};

export function parseCeremonyPollOutcome(value: unknown): CeremonyPollOutcome | null {
  if (!isRecord(value)) {
    return null;
  }
  const { status } = value;
  if (typeof status !== 'string'
    || !CEREMONY_POLL_STATUSES.includes(status as (typeof CEREMONY_POLL_STATUSES)[number])) {
    return null;
  }
  const shape = CEREMONY_POLL_OUTCOME_SHAPE[status as (typeof CEREMONY_POLL_STATUSES)[number]];
  if (!hasAllowedKeys(value, ['status', ...shape.required], shape.optional)) {
    return null;
  }
  // A required key carrying `undefined` (direct JavaScript callers) is not a
  // required value: presence alone never satisfies the shape (review N13).
  for (const field of shape.required) {
    if (value[field] === undefined) {
      return null;
    }
  }
  const { pollNonce, enrolmentRef, hardExpiresAt, refreshExpiresAt } = value;
  for (const field of [pollNonce, enrolmentRef]) {
    if (field !== undefined && !isText(field, 128)) {
      return null;
    }
  }
  for (const field of [hardExpiresAt, refreshExpiresAt]) {
    if (field !== undefined && !isIsoInstant(field)) {
      return null;
    }
  }
  return {
    status: status as CeremonyPollOutcome['status'],
    ...(pollNonce === undefined ? {} : { pollNonce: pollNonce as string }),
    ...(enrolmentRef === undefined ? {} : { enrolmentRef: enrolmentRef as string }),
    ...(hardExpiresAt === undefined ? {} : { hardExpiresAt: hardExpiresAt as string }),
    ...(refreshExpiresAt === undefined ? {} : { refreshExpiresAt: refreshExpiresAt as string }),
  };
}

const REFRESH_CHALLENGE_REQUEST_FIELDS = [
  'meshId', 'endpoint', 'tenantId', 'enrolmentRef', 'nodeId',
] as const;

export function parseRefreshChallengeRequest(value: unknown): RefreshChallengeRequest | null {
  if (!isRecord(value) || !hasAllowedKeys(value, REFRESH_CHALLENGE_REQUEST_FIELDS)) {
    return null;
  }
  const { meshId, endpoint, tenantId, enrolmentRef, nodeId } = value;
  if (!isText(meshId, 128) || !isText(endpoint, 512) || !isText(tenantId, 128)
    || !isText(enrolmentRef, 128) || !isText(nodeId, 128)) {
    return null;
  }
  return { meshId, endpoint, tenantId, enrolmentRef, nodeId };
}

const REFRESH_CHALLENGE_OUTCOME_FIELDS = ['refreshNonce', 'serverTime', 'expiresAt'] as const;

export function parseRefreshChallengeOutcome(value: unknown): RefreshChallengeOutcome | null {
  if (!isRecord(value) || !hasAllowedKeys(value, REFRESH_CHALLENGE_OUTCOME_FIELDS)) {
    return null;
  }
  const { refreshNonce, serverTime, expiresAt } = value;
  if (!isText(refreshNonce, 256) || !isIsoInstant(serverTime) || !isIsoInstant(expiresAt)) {
    return null;
  }
  return { refreshNonce, serverTime, expiresAt };
}

const REFRESH_REQUEST_FIELDS = [
  'meshId', 'endpoint', 'tenantId', 'enrolmentRef', 'nodeId',
  'refreshNonce', 'clientMeta', 'clientTime', 'sig',
] as const;

export function parseRefreshRequest(value: unknown): RefreshInput | null {
  if (!isRecord(value) || !hasAllowedKeys(value, REFRESH_REQUEST_FIELDS)) {
    return null;
  }
  const {
    meshId, endpoint, tenantId, enrolmentRef, nodeId,
    refreshNonce, clientMeta, clientTime, sig,
  } = value;
  if (!isText(meshId, 128) || !isText(endpoint, 512) || !isText(tenantId, 128)
    || !isText(enrolmentRef, 128) || !isText(nodeId, 128) || !isText(refreshNonce, 256)
    || !isIsoInstant(clientTime) || !isText(sig, 256) || !isBoundedClientMeta(clientMeta)) {
    return null;
  }
  return {
    meshId, endpoint, tenantId, enrolmentRef, nodeId,
    refreshNonce, clientMeta, clientTime, sig,
  };
}

const REFRESH_OUTCOME_FIELDS = [
  'serverTime', 'lastRefreshedAt', 'refreshExpiresAt', 'hardExpiresAt',
  'linkAuthExpiresAt', 'stepUpRequired',
] as const;

export function parseRefreshOutcome(value: unknown): RefreshOutcome | null {
  if (!isRecord(value) || !hasAllowedKeys(value, REFRESH_OUTCOME_FIELDS)) {
    return null;
  }
  const {
    serverTime, lastRefreshedAt, refreshExpiresAt, hardExpiresAt, linkAuthExpiresAt, stepUpRequired,
  } = value;
  for (const field of [serverTime, lastRefreshedAt, refreshExpiresAt, hardExpiresAt, linkAuthExpiresAt]) {
    if (!isIsoInstant(field)) {
      return null;
    }
  }
  if (typeof stepUpRequired !== 'boolean') {
    return null;
  }
  return {
    serverTime: serverTime as string,
    lastRefreshedAt: lastRefreshedAt as string,
    refreshExpiresAt: refreshExpiresAt as string,
    hardExpiresAt: hardExpiresAt as string,
    linkAuthExpiresAt: linkAuthExpiresAt as string,
    stepUpRequired,
  };
}

const ENROLMENT_STATUS_REQUEST_FIELDS = [
  'meshId', 'endpoint', 'tenantId', 'enrolmentRef', 'nodeId', 'nonce', 'clientTime', 'sig',
] as const;

export function parseEnrolmentStatusRequest(value: unknown): EnrolmentStatusInput | null {
  if (!isRecord(value) || !hasAllowedKeys(value, ENROLMENT_STATUS_REQUEST_FIELDS)) {
    return null;
  }
  const { meshId, endpoint, tenantId, enrolmentRef, nodeId, nonce, clientTime, sig } = value;
  if (!isText(meshId, 128) || !isText(endpoint, 512) || !isText(tenantId, 128)
    || !isText(enrolmentRef, 128) || !isText(nodeId, 128) || !isText(nonce, 256)
    || !isIsoInstant(clientTime) || !isText(sig, 256)) {
    return null;
  }
  return { meshId, endpoint, tenantId, enrolmentRef, nodeId, nonce, clientTime, sig };
}

const STATUS_OUTCOME_STATES = ['active', 'revoked', 'hard-expired', 'unknown'] as const;

// Discriminated status invariant: `unknown` is the bare pair, and each known
// state carries exactly the fields the authority fills for it.
const STATUS_OUTCOME_SHAPE: Record<
  (typeof STATUS_OUTCOME_STATES)[number],
  { readonly required: readonly string[]; readonly optional: readonly string[] }
> = {
  unknown: { required: [], optional: [] },
  active: {
    required: ['enrolmentRef', 'hardExpiresAt', 'refreshExpiresAt', 'stepUpRequired'],
    optional: [],
  },
  revoked: {
    required: ['enrolmentRef', 'revokedAt', 'reason'],
    optional: ['revokedBy'],
  },
  'hard-expired': {
    required: ['enrolmentRef', 'hardExpiresAt', 'refreshExpiresAt'],
    optional: [],
  },
};

export function parseEnrolmentStatusOutcome(value: unknown): EnrolmentStatusOutcome | null {
  if (!isRecord(value)) {
    return null;
  }
  const { status, serverTime } = value;
  if (typeof status !== 'string'
    || !STATUS_OUTCOME_STATES.includes(status as (typeof STATUS_OUTCOME_STATES)[number])
    || !isIsoInstant(serverTime)) {
    return null;
  }
  const shape = STATUS_OUTCOME_SHAPE[status as (typeof STATUS_OUTCOME_STATES)[number]];
  if (!hasAllowedKeys(value, ['status', 'serverTime', ...shape.required], shape.optional)) {
    return null;
  }
  for (const field of shape.required) {
    if (value[field] === undefined) {
      return null;
    }
  }
  const {
    enrolmentRef, revokedAt, reason, revokedBy, hardExpiresAt, refreshExpiresAt, stepUpRequired,
  } = value;
  for (const field of [enrolmentRef, reason, revokedBy]) {
    if (field !== undefined && !isText(field, 128)) {
      return null;
    }
  }
  for (const field of [revokedAt, hardExpiresAt, refreshExpiresAt]) {
    if (field !== undefined && !isIsoInstant(field)) {
      return null;
    }
  }
  if (stepUpRequired !== undefined && typeof stepUpRequired !== 'boolean') {
    return null;
  }
  return {
    status: status as EnrolmentStatusOutcome['status'],
    serverTime,
    ...(enrolmentRef === undefined ? {} : { enrolmentRef: enrolmentRef as string }),
    ...(revokedAt === undefined ? {} : { revokedAt: revokedAt as string }),
    ...(reason === undefined ? {} : { reason: reason as string }),
    ...(revokedBy === undefined ? {} : { revokedBy: revokedBy as string }),
    ...(hardExpiresAt === undefined ? {} : { hardExpiresAt: hardExpiresAt as string }),
    ...(refreshExpiresAt === undefined ? {} : { refreshExpiresAt: refreshExpiresAt as string }),
    ...(stepUpRequired === undefined ? {} : { stepUpRequired: stepUpRequired as boolean }),
  };
}

// -- signing helpers --------------------------------------------------------

export function signCeremonyOpenRequest(
  core: Omit<CeremonyOpenInput, 'sig'>,
  privateKey: KeyObject,
): CeremonyOpenInput {
  return { ...core, sig: signEnrolmentPayload(privateKey, ceremonyOpenPayload(core)) };
}

export function signCeremonyPollRequest(
  input: { readonly ceremonyRef: string; readonly pollNonce: string },
  privateKey: KeyObject,
): CeremonyPollRequest {
  return { ...input, sig: signEnrolmentPayload(privateKey, ceremonyPollPayload(input)) };
}

export function signRefreshRequest(
  core: Omit<RefreshInput, 'sig'>,
  privateKey: KeyObject,
): RefreshInput {
  return { ...core, sig: signEnrolmentPayload(privateKey, refreshPayload(core)) };
}

export function signEnrolmentStatusRequest(
  core: Omit<EnrolmentStatusInput, 'sig'>,
  privateKey: KeyObject,
): EnrolmentStatusInput {
  return { ...core, sig: signEnrolmentPayload(privateKey, enrolmentStatusPayload(core)) };
}

/** Externally reachable enrolment routes (the module mounts at the site root). */
export const ENROLMENT_WIRE_ROUTES = {
  ceremonyOpen: '/enrolment/v1/ceremony/open',
  ceremonyPoll: '/enrolment/v1/ceremony/poll',
  status: '/enrolment/v1/status',
  ceremonyApproveView: '/enrolment/v1/ceremony/approve-view',
  ceremonyApprove: '/enrolment/v1/ceremony/approve',
  ceremonyDeny: '/enrolment/v1/ceremony/deny',
  refreshChallenge: '/enrolment/v1/refresh/challenge',
  refresh: '/enrolment/v1/refresh',
  stepUpView: '/enrolment/v1/step-up/view',
  stepUpConfirm: '/enrolment/v1/step-up/confirm',
  habitReset: '/enrolment/v1/habit/reset',
  revoke: '/enrolment/v1/revoke',
  bootstrapFirstLogin: '/enrolment/v1/bootstrap/first-login',
} as const;

/** Default same-origin browser approval page path (owner opens this URL). */
export const ENROLMENT_APPROVAL_PAGE_PATH = '/enrolment/approve';

/** Approval URL template; only ceremonyRef is carried, never a secret. */
export const ENROLMENT_APPROVAL_URL_TEMPLATE = '/enrolment/approve?ceremonyRef={ceremonyRef}';

export const APPROVAL_URL_ERROR = 'approval-page-path-invalid';
export const APPROVAL_ORIGIN_ERROR = 'approval-origin-invalid';

/**
 * A configured approval page is a pathname only: leading slash, no authority,
 * no query, no fragment, no backslash and no dot segment. A path that would
 * smuggle `ceremonyRef` out of the query (for example `/enrol#fragment`) is
 * refused before any URL is built.
 */
export function validateApprovalPagePath(pagePath: string): string {
  if (
    typeof pagePath !== 'string'
    || !pagePath.startsWith('/')
    || pagePath.startsWith('//')
    || pagePath.includes('://')
    || pagePath.includes('?')
    || pagePath.includes('#')
    || pagePath.includes('\\')
    || pagePath.split('/').some((segment) => segment === '.' || segment === '..')
  ) {
    throw new Error(APPROVAL_URL_ERROR);
  }
  return pagePath;
}

/** The configured public origin must be a bare http(s) origin. */
export function validatePublicOrigin(publicOrigin: string): URL {
  let url: URL;
  try {
    url = new URL(publicOrigin);
  } catch {
    throw new Error(APPROVAL_ORIGIN_ERROR);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(APPROVAL_ORIGIN_ERROR);
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
    throw new Error(APPROVAL_ORIGIN_ERROR);
  }
  return url;
}

/**
 * Builds the owner browser approval URL from the configured site origin and a
 * validated pathname. The ceremony code is typed on the page, never placed in
 * the URL; exactly one `ceremonyRef` parameter exists after construction.
 */
export function buildEnrolmentApprovalUrl(
  publicOrigin: string,
  ceremonyRef: string,
  pagePath: string = ENROLMENT_APPROVAL_PAGE_PATH,
): string {
  const origin = validatePublicOrigin(publicOrigin);
  const path = validateApprovalPagePath(pagePath);
  const url = new URL(path, origin);
  if (url.origin !== origin.origin || url.pathname !== path) {
    throw new Error(APPROVAL_URL_ERROR);
  }
  url.search = '';
  url.hash = '';
  url.searchParams.set('ceremonyRef', ceremonyRef);
  return url.toString();
}
