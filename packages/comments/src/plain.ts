import type { BodyCodecDescriptor, DocumentaryAttribution } from './revisions.js';

/** Canonical descriptor for the bytes shipped in spec/plain-v1.txt. */
export const PLAIN_BODY_CODEC_V1 = Object.freeze({
  format: 'plain',
  codecId: 'plain-v1',
  specDigest: 'd95074f7f1d985e67088a49cc60808997bbc8b54c430ed2f25c43448f43f7fa5',
  extensions: Object.freeze([] as const),
} as const satisfies BodyCodecDescriptor);

/** Human authorship asserted by the submitting account holder. */
export const AUTHENTICATED_HUMAN_ATTRIBUTION = Object.freeze({
  variant: 'human',
  assertionClass: 'self-declared',
  evidence: 'user-account',
} as const satisfies DocumentaryAttribution);
