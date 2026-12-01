import { describe, expect, it } from 'vitest';
import { getTableName } from 'drizzle-orm';
import { fingerprintInviteBody } from '../../src/services/identity/cm-invite-idempotency';
import { inviteLimits, inviteReceipts } from '../../src/db/schema';

describe('A3 invite idempotency keys and quotas', () => {
  it('RED: fingerprints the normalized body', () => {
    const left = fingerprintInviteBody({ email: 'Cedric@Example.com ', workspace: 'ws-1', role: 'viewer' });
    const right = fingerprintInviteBody({ role: 'viewer', workspace: 'ws-1', email: 'cedric@example.com' });
    expect(left).toBe(right);
    expect(left).toMatch(/^[0-9a-f]{64}$/);
  });

  it('RED: exposes receipt and limit tables', () => {
    expect(getTableName(inviteReceipts)).toBe('invite_receipts');
    expect(getTableName(inviteLimits)).toBe('invite_limits');
  });
});
