import { describe, expect, it } from 'vitest';
import { getTableName } from 'drizzle-orm';
import { fingerprintInviteBody } from '../../src/services/identity/cm-invite-idempotency';
import { inviteLimits, inviteReceipts } from '../../src/db/schema';

const body = { email: 'cedric@example.com', registry: 'platform', client: 'pages-server', locale: 'fr' };

describe('N8 invite fingerprint pins registry, client and locale', () => {
  it('RED: fingerprints the normalized address with its scope', () => {
    const left = fingerprintInviteBody({ ...body, email: 'Cedric@Example.com ' });
    const right = fingerprintInviteBody(body);
    expect(left).toBe(right);
    expect(left).toMatch(/^[0-9a-f]{64}$/);
  });

  it('RED: a different registry, client or locale changes the fingerprint', () => {
    expect(fingerprintInviteBody({ ...body, registry: 'cm' })).not.toBe(fingerprintInviteBody(body));
    expect(fingerprintInviteBody({ ...body, client: 'other-client' })).not.toBe(fingerprintInviteBody(body));
    expect(fingerprintInviteBody({ ...body, locale: 'en' })).not.toBe(fingerprintInviteBody(body));
  });

  it('RED: exposes receipt and limit tables', () => {
    expect(getTableName(inviteReceipts)).toBe('invite_receipts');
    expect(getTableName(inviteLimits)).toBe('invite_limits');
  });
});
