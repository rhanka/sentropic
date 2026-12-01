import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { clientHourKey, hashInviteAddress, inviterHourKey, inviteDayBucketStart,
  inviteHourBucketStart, pairDayKey, recipientDayKey } from '../../src/services/identity/cm-invite-quotas';

describe('N15 quota keys', () => {
  it('names inviters and clients literally and addresses only as SHA-256', () => {
    const hash = createHash('sha256').update('cedric@example.com').digest('hex');
    expect(hashInviteAddress('cedric@example.com')).toBe(hash);
    const now = Date.UTC(2026, 11, 1, 12, 30);
    expect(inviterHourKey('sub-1', now)).toBe(`inviter-hour:sub-1:${Date.UTC(2026, 11, 1, 12)}`);
    expect(pairDayKey('sub-1', hash, now)).toBe(`pair-day:sub-1:${hash}:${Date.UTC(2026, 11, 1)}`);
    expect(recipientDayKey(hash, now)).toBe(`recipient-day:${hash}:${Date.UTC(2026, 11, 1)}`);
    expect(clientHourKey('pages', now)).toBe(`client-hour:pages:${Date.UTC(2026, 11, 1, 12)}`);
    for (const key of [inviterHourKey('s', now), pairDayKey('s', hash, now),
      recipientDayKey(hash, now), clientHourKey('c', now)]) {
      expect(key).not.toContain('@');
      expect(key).not.toContain('cedric');
    }
  });

  it('buckets clock hours and UTC days', () => {
    expect(inviteHourBucketStart(Date.UTC(2026, 11, 1, 12, 59, 59))).toBe(Date.UTC(2026, 11, 1, 12));
    expect(inviteDayBucketStart(Date.UTC(2026, 11, 1, 23, 59))).toBe(Date.UTC(2026, 11, 1));
    expect(inviteDayBucketStart(Date.UTC(2026, 11, 2, 0, 0, 1))).toBe(Date.UTC(2026, 11, 2));
  });
});
