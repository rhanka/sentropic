// Public enrolment wire contract (RM-E2 R21): types, JCS canonicalization,
// Ed25519 signing helpers and payload builders shared by the authority and
// workstation clients, exported at ./node-enrolment/wire so clients never
// import authority internals. Payload shapes mirror the authority builders
// exactly; the conformance vectors under tests/remote/conformance replay
// both sides byte-for-byte.
import type { KeyObject } from 'node:crypto';
import { ownerHumanSessionRefusal, parseStepUpProof } from './authority.js';
import type {
  CeremonyInstanceRequest, CeremonyOpenInput, EnrolmentStatusInput, RefreshInput, StepUpProof,
} from './authority.js';
import { signEnrolmentPayload } from './signing.js';

export { jcsCanonicalize } from '../sessions/relay-wire.js';
export { ownerHumanSessionRefusal, parseStepUpProof };
export type {
  CeremonyInstanceRequest, CeremonyOpenInput, EnrolmentPrincipalKind, EnrolmentStatusInput,
  EnrolmentStatusOutcome, RefreshInput, RefreshOutcome, StepUpProof,
} from './authority.js';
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

export interface CeremonyOpenOutcome {
  readonly ceremonyRef: string;
  readonly code: string;
  readonly pollNonce: string;
  readonly expiresAt: string;
  readonly fingerprint: string;
  readonly approvalUrl?: string;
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

/** Step-up purpose for a ceremony approval proof (clause 12). */
export const ENROL_APPROVE_PURPOSE = 'enrol-approve';

/** Step-up purpose for an anomaly confirmation proof (clause 12/27). */
export const ANOMALY_STEP_UP_PURPOSE = 'anomaly-step-up';

/** Approval proofs bind to exactly this ceremony reference. */
export function enrolApproveTargetId(ceremonyRef: string): string {
  return ceremonyRef;
}

/** Anomaly step-up proofs bind to the enrolment and its challenge id. */
export function anomalyStepUpTargetId(enrolmentRef: string, stepUpChallengeId: string): string {
  return `${enrolmentRef}:${stepUpChallengeId}`;
}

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

/**
 * Builds the owner browser approval URL from the configured site origin.
 * The ceremony code is typed on the page, never placed in the URL.
 */
export function buildEnrolmentApprovalUrl(
  publicOrigin: string,
  ceremonyRef: string,
  pagePath: string = ENROLMENT_APPROVAL_PAGE_PATH,
): string {
  const origin = publicOrigin.endsWith('/') ? publicOrigin.slice(0, -1) : publicOrigin;
  return `${origin}${pagePath}?ceremonyRef=${encodeURIComponent(ceremonyRef)}`;
}
