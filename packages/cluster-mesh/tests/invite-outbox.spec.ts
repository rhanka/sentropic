import { describe, expect, it } from 'vitest';
import { tryAcquireOutboxLease } from '../src/identity/invite-outbox.js';

const entry = {
  id: 'outbox-1',
  kind: 'mail' as const,
  offerId: 'offer-1',
  attempts: 0,
  leaseExpiresAt: null as string | null,
  nextAttemptAt: '2026-11-30T00:00:00.000Z',
};

describe('A4 leased grant and mail outbox', () => {
  it('RED: acquires a free lease', () => {
    const acquired = tryAcquireOutboxLease(entry, Date.parse('2026-11-30T01:00:00.000Z'), 60_000);
    expect(acquired).not.toBeNull();
    expect(acquired?.attempts).toBe(1);
  });

  it('RED: refuses a held lease', () => {
    const held = { ...entry, leaseExpiresAt: '2026-11-30T02:00:00.000Z' };
    expect(tryAcquireOutboxLease(held, Date.parse('2026-11-30T01:00:00.000Z'), 60_000)).toBeNull();
  });
});
