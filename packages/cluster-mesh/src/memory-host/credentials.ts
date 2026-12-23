// The identity of each CLI: a random token it presents, and a signed mandate the
// host applies for it. A key pair lives only for the time of one signature: the
// private half is never returned, written or logged, so nobody can sign again.
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { canonicalizeMemoryJcs } from '../engram-memory/codec.js';
import { WORKSPACE_ENROLLMENT_RIGHT } from '../engram-memory/enrollment.js';
import { MEMORY_CAPTURE_RIGHT, MEMORY_CONTEXT_ASSEMBLE_RIGHT } from '../memory/session-binding.js';
import { H2A_NHI_EXPORT_KEY_USE, h2aNhiSpiffeId, type H2ANhiTrustBundleKeyV1, type H2ANhiTrustBundleV1 } from '../nhi.js';
import {
  createInMemoryH2AMandateTrustRoot, type H2AMandateTrustRootPort, type VerifiedH2AMandateV1,
} from '../runtime/h2a-mandate-verifier.js';
import type { EnrolledWorkspaceV1 } from './registry.js';
import type { MemoryCli } from './wire.js';

export const OWNER_INSTANCE = 'memory:owner';
export const MEMORY_TRUST_DOMAIN = 'memory.workstation';
/** What a CLI may do: record its own turns, and be given its role for a recall. */
export const CLIENT_RIGHTS: readonly string[] = Object.freeze([MEMORY_CAPTURE_RIGHT, MEMORY_CONTEXT_ASSEMBLE_RIGHT]);
/** What only a decision of the owner may do: turn the recording on or off. */
export const LIFECYCLE_RIGHTS: readonly string[] = Object.freeze([WORKSPACE_ENROLLMENT_RIGHT]);

export const clientInstance = (cli: MemoryCli): string => `memory:${cli}`;
export const mintToken = (): string => randomBytes(32).toString('base64url');

export interface IssuedMandate {
  /** `{ wireEnvelope, envelopeDigest }`, as the mandate verifier reads it. */
  readonly carrier: Readonly<Record<string, unknown>>;
  /** The public half only. */
  readonly key: H2ANhiTrustBundleKeyV1;
}

/** Sign one mandate of the owner with a key made for it. */
export const issueMandate = (input: {
  readonly instance: string; readonly role: VerifiedH2AMandateV1['role']; readonly workspaceId: string;
  readonly rights: readonly string[]; readonly issuedAt: string; readonly expiresAt: string;
}): IssuedMandate => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const envelope = {
    protocol: 'sentropic.h2a', version: '0.1', id: `envelope:${randomUUID()}`, type: 'event', artifactKind: 'MANDATE', createdAt: input.issuedAt,
    actor: { instance: OWNER_INSTANCE, role: 'PRINCIPAL', scope: input.workspaceId },
    body: { kind: 'MANDATE', id: `mandate:${randomUUID()}`, instance: input.instance, role: input.role, scope: input.workspaceId,
      rights: [...input.rights], expiresAt: input.expiresAt },
  };
  const view = canonicalizeMemoryJcs(envelope);
  const signatures = [{ by: OWNER_INSTANCE, alg: 'ed25519', value: sign(null, Buffer.from(view, 'utf8'), privateKey).toString('base64') }];
  return Object.freeze({
    carrier: Object.freeze({ wireEnvelope: { ...envelope, signatures },
      envelopeDigest: `sha256:${createHash('sha256').update(view, 'utf8').digest('hex')}` }),
    key: Object.freeze({ kid: createHash('sha256').update(publicPem, 'utf8').digest('hex').slice(0, 32), kty: 'OKP',
      h2a_public_key_pem: publicPem, h2a_use: H2A_NHI_EXPORT_KEY_USE } as const),
  });
};

export const ownerSpiffeId = (): string => h2aNhiSpiffeId(MEMORY_TRUST_DOMAIN, OWNER_INSTANCE);
export const ownerTrustBundle = (keys: readonly H2ANhiTrustBundleKeyV1[]): H2ANhiTrustBundleV1 =>
  ({ spiffe_id: ownerSpiffeId(), trust_domain: MEMORY_TRUST_DOMAIN, keys: [...keys] });

/** The trust root of one workspace, read again at each verification: a
 * revocation needs no restart. No workspace, no key: nothing verifies. */
export const workspaceTrustRoot = (current: () => EnrolledWorkspaceV1 | undefined): H2AMandateTrustRootPort => Object.freeze({
  trustDomain: MEMORY_TRUST_DOMAIN,
  keys: (spiffeId: string) => {
    const trust = current()?.trust;
    return trust === undefined ? [] : createInMemoryH2AMandateTrustRoot({ trustDomain: MEMORY_TRUST_DOMAIN,
      bundles: [trust.bundle], revocations: trust.revocations }).keys(spiffeId);
  },
  authority: () => undefined,
});
