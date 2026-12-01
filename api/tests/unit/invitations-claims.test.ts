import { describe, expect, it } from 'vitest';
import { getTableName } from 'drizzle-orm';
import { bindClaimToOffer } from '../../src/services/identity/cm-invite-claims';
import { inviteClaims, inviteBrowserTx } from '../../src/db/schema';

describe('A2 invite claim binds an offer generation', () => {
  it('RED: binds hashed pre-cookie to the offer generation', () => {
    const claim = bindClaimToOffer({
      offerId: '0196a2f0-0000-7000-8000-0000000000a1',
      email: 'Cedric@Example.com',
      preCookieHash: 'b'.repeat(64),
      generation: 1,
    });
    expect(claim.offerId).toBe('0196a2f0-0000-7000-8000-0000000000a1');
    expect(claim.email).toBe('cedric@example.com');
    expect(claim.generation).toBe(1);
  });

  it('RED: exposes invite claim and browser-tx tables', () => {
    expect(getTableName(inviteClaims)).toBe('invite_claims');
    expect(getTableName(inviteBrowserTx)).toBe('invite_browser_tx');
  });
});
