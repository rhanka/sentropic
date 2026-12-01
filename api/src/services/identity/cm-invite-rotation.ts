// Release A lot A5: the 72h rotation window is pinned at enqueue time.
// A concurrent rotate or a late retry never extends `expiresAt`; retries run
// at 1, 5, 30 and 120 minutes, then every 6 hours while actionable.

const HOUR_MS = 3_600_000;
export const INVITE_ROTATION_WINDOW_MS = 72 * HOUR_MS;
const RETRY_DELAYS_MS = [60_000, 300_000, 1_800_000, 7_200_000];
const STEADY_RETRY_MS = 21_600_000;

export const rotationExpiresAt = (enqueuedAtMs: number): number => {
  if (!Number.isInteger(enqueuedAtMs)) throw new Error('invalid_enqueue_time');
  return enqueuedAtMs + INVITE_ROTATION_WINDOW_MS;
};

export const rotationRetryDelayMs = (attempt: number): number => {
  if (!Number.isInteger(attempt) || attempt < 0) throw new Error('invalid_attempt');
  return attempt < RETRY_DELAYS_MS.length ? RETRY_DELAYS_MS[attempt] : STEADY_RETRY_MS;
};

// Release A lot A7: rotate only on transient/ambiguous retry. The fifth
// failure revokes the open proof and records declined/failed, so an
// ambiguous ack never resends a revoked generation.
export type RotationDisposition = { readonly action: 'retry'; readonly delayMs: number } | { readonly action: 'revoke' };

export const rotationDisposition = (failures: number): RotationDisposition => {
  if (!Number.isInteger(failures) || failures < 0) throw new Error('invalid_failures');
  if (failures >= RETRY_DELAYS_MS.length) return { action: 'revoke' };
  return { action: 'retry', delayMs: RETRY_DELAYS_MS[failures] };
};
