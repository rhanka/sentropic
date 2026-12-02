import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { clientHourKey, hashInviteAddress, inviterHourKey, inviteDayBucketStart,
  inviteHourBucketStart, pairDayKey, recipientDayKey,
  reserveInviteQuota } from '../../src/services/identity/cm-invite-quotas';
import { CmConcurrentWriteRetry } from '../../src/services/identity/cm-transaction';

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

describe('N15 insert-race retries', () => {
  const pgError = (code: string): Error & { code: string } => {
    const error = new Error(`pg ${code}`) as Error & { code: string };
    error.code = code;
    return error;
  };

  it('a loser whose insert collides restarts instead of writing on an aborted transaction', async () => {
    // Faithful scripted Postgres for the statements the reservation issues:
    // a plain INSERT raises 23505 on a conflict and poisons the transaction
    // (every later statement then fails with 25P02), while INSERT with
    // ON CONFLICT swallows the conflict without aborting anything.
    let poisoned = false;
    const query = async (text: string): Promise<{ rows: Array<Record<string, string | number | null>> }> => {
      if (text.startsWith('INSERT')) {
        if (!text.includes('ON CONFLICT')) {
          poisoned = true;
          throw pgError('23505');
        }
        return { rows: [] };
      }
      if (text.startsWith('SELECT')) {
        if (poisoned) throw pgError('25P02');
        return { rows: [] };
      }
      throw new Error(`unexpected statement ${text.slice(0, 24)}`);
    };
    const outcome = await reserveInviteQuota(query, 'scope', 0, 3_600_000, 10, 0)
      .then(() => 'ok', (error) => error);
    expect(outcome).toBeInstanceOf(CmConcurrentWriteRetry);
  });
});
