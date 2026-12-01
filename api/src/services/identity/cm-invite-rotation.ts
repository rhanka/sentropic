// Release A re-cut N5: one 72h window and one delivery disposition.
// The input counts the failure by ordinal: 1 is the first failure, 5 the
// fifth. Ordinals 1-4 retry at 1, 5, 30 and 120 minutes; the fifth failure
// stops for max attempts, and any retry at or after expiry stops as expired.
// A concurrent send or a late retry never extends `expiresAt`.

export const INVITE_WINDOW_MS = 72 * 3_600_000;
const RETRY_DELAYS_MS = [60_000, 300_000, 1_800_000, 7_200_000];

export const inviteExpiresAt = (enqueuedAtMs: number): number => {
  if (!Number.isInteger(enqueuedAtMs)) throw new Error('invalid_enqueue_time');
  return enqueuedAtMs + INVITE_WINDOW_MS;
};

export type InviteDeliveryStopReason = 'fifth-failure' | 'expired';

export type InviteDeliveryDisposition =
  | { readonly action: 'retry'; readonly delayMs: number; readonly nextAttemptAtMs: number }
  | { readonly action: 'stop'; readonly reason: InviteDeliveryStopReason };

export const inviteDeliveryDisposition = (input: {
  readonly failureOrdinal: number;
  readonly nowMs: number;
  readonly expiresAtMs: number;
}): InviteDeliveryDisposition => {
  const { failureOrdinal, nowMs, expiresAtMs } = input;
  if (!Number.isInteger(failureOrdinal) || failureOrdinal < 1) {
    throw new Error('invalid_failure_ordinal');
  }
  if (!Number.isInteger(nowMs) || !Number.isInteger(expiresAtMs)) throw new Error('invalid_time');
  const delayMs = RETRY_DELAYS_MS[failureOrdinal - 1];
  if (delayMs === undefined) return { action: 'stop', reason: 'fifth-failure' };
  if (nowMs + delayMs >= expiresAtMs) return { action: 'stop', reason: 'expired' };
  return { action: 'retry', delayMs, nextAttemptAtMs: nowMs + delayMs };
};
