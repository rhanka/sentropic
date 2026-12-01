import { describe, expect, it } from 'vitest';
import { getTableName } from 'drizzle-orm';
import { linkInviteOfferToDigest } from '../../src/services/identity/cm-invite-custody';
import { inviteOffers, inviteProofs } from '../../src/db/schema';

describe('A1 invite custody keeps old digest and offer links', () => {
  it('RED: upgrade keeps digest link for an existing invitation', () => {
    const offer = linkInviteOfferToDigest({
      invitationId: '0196a2f0-0000-7000-8000-0000000000a1',
      email: 'cedric@example.com',
      tokenHash: 'a'.repeat(64),
      digestInvitationId: '0196a2f0-0000-7000-8000-0000000000d1',
    });
    expect(offer.invitationId).toBe('0196a2f0-0000-7000-8000-0000000000a1');
    expect(offer.digestInvitationId).toBe('0196a2f0-0000-7000-8000-0000000000d1');
    expect(offer.email).toBe('cedric@example.com');
  });
});

describe('A1 invite storage keeps digest-linked offers', () => {
  it('RED: exposes invite offer and proof tables', () => {
    expect(getTableName(inviteOffers)).toBe('invite_offers');
    expect(getTableName(inviteProofs)).toBe('invite_proofs');
  });
});
