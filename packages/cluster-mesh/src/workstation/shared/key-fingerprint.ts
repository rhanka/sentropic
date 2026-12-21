/**
 * WET-2 clause 24 key fingerprint, delegating formatting to
 * `enrolmentFingerprint` from `../../node-enrolment/types.js` so there is a
 * single canonical implementation.
 */

import { createPublicKey } from 'node:crypto';
import { enrolmentFingerprint } from '../../node-enrolment/types.js';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function extractRawEd25519PublicKeyBase64(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ format: 'der', type: 'spki' });
  if (der.length !== 44 || !der.subarray(0, 12).equals(ED25519_SPKI_PREFIX)) {
    throw new Error('not a valid Ed25519 SPKI public key');
  }
  return der.subarray(12).toString('base64');
}

export function formatWET2Fingerprint(rawPublicKeyBytes: Uint8Array): string {
  return enrolmentFingerprint(rawPublicKeyBytes);
}
