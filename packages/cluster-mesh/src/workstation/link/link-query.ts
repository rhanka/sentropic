import { canonicalize } from '../shared/canonical.js';
import type { TrunkAuthPayload, TrunkAuthRecord, TrunkEnvelope } from './types.js';

export type LinkQueryRecord = Omit<TrunkAuthRecord, 't'> & { readonly t: 'link.query' };
export interface LinkStateRecord extends TrunkEnvelope {
  readonly t: 'link.state';
  readonly nonce: string;
  readonly state: 'clear' | 'occupied';
}

export function isLinkNonce(value: unknown): boolean {
  return typeof value === 'string' && value.length === 43 &&
    Buffer.from(value, 'base64url').toString('base64url') === value;
}

function validId(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

function validTime(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validIdentity({ nodeId, enrolmentRef, protocolVersions, clientTime }: Record<string, unknown>): boolean {
  return validId(nodeId) && validId(enrolmentRef) && validTime(clientTime) &&
    Array.isArray(protocolVersions) && protocolVersions.includes(2) &&
    protocolVersions.every(v => Number.isSafeInteger(v) && v > 0);
}

// Both workstation codecs have already validated the envelope. Counting the
// required keys also excludes echoes, metadata and other payload fields.
export function validLinkRecord(record: Record<string, unknown>): boolean {
  if (record.ch !== 0) return false;
  if (record.t === 'link.state') {
    return record.s === 2 && Object.keys(record).length === 6 && isLinkNonce(record.nonce) &&
      (record.state === 'clear' || record.state === 'occupied');
  }
  const { signature } = record;
  return record.t === 'link.query' && record.s === 1 && Object.keys(record).length === 9 &&
    validIdentity(record) && typeof signature === 'string' && signature.length === 88 &&
    Buffer.from(signature, 'base64').length === 64 && Buffer.from(signature, 'base64').toString('base64') === signature;
}

export function validLinkChallenge(payload: TrunkAuthPayload): boolean {
  return isLinkNonce(payload.nonce) && validTime(payload.serverTime) && validIdentity({ ...payload });
}

// Ordinary auth deliberately drops extra fields. Bind the question's type
// inside its own signed text so neither proof can stand in for the other.
export function canonicalLinkQueryBytes(payload: TrunkAuthPayload): Uint8Array {
  const { nonce, meshId, endpoint, tenantId, serverTime, nodeId, enrolmentRef, protocolVersions, clientTime } = payload;
  return Buffer.from(canonicalize({
    t: 'link.query', nonce, meshId, endpoint, tenantId, serverTime, nodeId, enrolmentRef, protocolVersions, clientTime,
  }), 'utf8');
}
