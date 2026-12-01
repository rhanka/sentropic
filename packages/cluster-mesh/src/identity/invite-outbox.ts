// Release A lot A4: leased grant and mail outbox. A worker holds a row only
// while its lease is live; an expired lease is free for another worker.

export interface InviteOutboxEntry {
  readonly id: string;
  readonly kind: 'mail' | 'grant';
  readonly offerId: string;
  readonly attempts: number;
  readonly leaseExpiresAt: string | null;
  readonly nextAttemptAt: string;
}

export interface AcquiredOutboxLease extends InviteOutboxEntry {
  readonly leaseExpiresAt: string;
}

export const tryAcquireOutboxLease = (
  entry: InviteOutboxEntry,
  nowMs: number,
  leaseMs: number,
): AcquiredOutboxLease | null => {
  if (!Number.isInteger(nowMs) || !Number.isInteger(leaseMs) || leaseMs <= 0) throw new Error('invalid_lease_input');
  if (entry.leaseExpiresAt !== null && Date.parse(entry.leaseExpiresAt) > nowMs) return null;
  if (Date.parse(entry.nextAttemptAt) > nowMs) return null;
  return { ...entry, attempts: entry.attempts + 1, leaseExpiresAt: new Date(nowMs + leaseMs).toISOString() };
};
