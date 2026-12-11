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
