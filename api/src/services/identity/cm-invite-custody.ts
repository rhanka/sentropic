// Release A lot A1: link an invite offer to its existing digest invitation.
// New offers use only `cm_identity.identity_invitation_digests`; unlinked
// digests keep their registration path. No legacy fallback.

export interface InviteOfferDigestLink {
  readonly invitationId: string;
  readonly email: string;
  readonly tokenHash: string;
  readonly digestInvitationId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX = /^[0-9a-f]{64}$/i;

export const linkInviteOfferToDigest = (input: {
  readonly invitationId: string;
  readonly email: string;
  readonly tokenHash: string;
  readonly digestInvitationId: string;
}): InviteOfferDigestLink => {
  if (!UUID.test(input.invitationId)) throw new Error('invalid_invitation_id');
  if (!UUID.test(input.digestInvitationId)) throw new Error('invalid_digest_link');
  const email = input.email.trim().toLowerCase();
  if (email.length === 0 || email.length > 254 || !email.includes('@')) throw new Error('invalid_email');
  if (!SHA256_HEX.test(input.tokenHash)) throw new Error('invalid_token_hash');
  return { invitationId: input.invitationId, email, tokenHash: input.tokenHash.toLowerCase(), digestInvitationId: input.digestInvitationId };
};
