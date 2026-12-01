// Release A re-cut N5: one 72h window and one delivery disposition.
// A concurrent send or a late retry never extends `expiresAt`; failures 1-4
// retry at 1, 5, 30 and 120 minutes, the fifth failure stops, and nothing is
// scheduled at or after expiry.

export const INVITE_WINDOW_MS = 72 * 3_600_000;
const RETRY_DELAYS_MS = [60_000, 300_000, 1_800_000, 7_200_000];

export const inviteExpiresAt = (enqueuedAtMs: number): number => {
  if (!Number.isInteger(enqueuedAtMs)) throw new Error('invalid_enqueue_time');
  return enqueuedAtMs + INVITE_WINDOW_MS;
};

export type InviteDeliveryDisposition =
  | { readonly action: 'retry'; readonly delayMs: number; readonly nextAttemptAtMs: number }
  | { readonly action: 'stop' };

export const inviteDeliveryDisposition = (input: {
  readonly failures: number;
  readonly nowMs: number;
  readonly expiresAtMs: number;
}): InviteDeliveryDisposition => {
  const { failures, nowMs, expiresAtMs } = input;
  if (!Number.isInteger(failures) || failures < 0) throw new Error('invalid_failures');
  if (!Number.isInteger(nowMs) || !Number.isInteger(expiresAtMs)) throw new Error('invalid_time');
  if (failures >= RETRY_DELAYS_MS.length) return { action: 'stop' };
  const delayMs = RETRY_DELAYS_MS[failures];
  if (nowMs + delayMs >= expiresAtMs) return { action: 'stop' };
  return { action: 'retry', delayMs, nextAttemptAtMs: nowMs + delayMs };
};
