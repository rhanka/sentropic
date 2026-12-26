import { FEEDBACKS_WRITE_LIMIT_PER_MINUTE } from './contract.js';
import type { FeedbacksWriteLimiter } from './storage.js';

/** Fixed-window limiter: at most `limit` writes per account and per minute, by the injected clock. */
export const createFeedbacksWriteLimiter = (options: {
  readonly limit?: number;
  readonly now?: () => number;
} = {}): FeedbacksWriteLimiter & { forget(accountId: string): void } => {
  const limit = options.limit ?? FEEDBACKS_WRITE_LIMIT_PER_MINUTE;
  const now = options.now ?? Date.now;
  const counts = new Map<string, number>();
  let window = -Infinity;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const expire = (at: number, minimumDelay = 0): void => {
    const remaining = (window + 1) * 60_000 - at;
    if (Math.floor(at / 60_000) === window) {
      // An early tick can see a stalled clock. Back off without resetting the quota.
      expiry = setTimeout(() => expire(now(), 1_000), Math.max(remaining, minimumDelay));
      expiry.unref?.();
    } else {
      counts.clear();
      window = -Infinity;
    }
  };
  return Object.freeze({
    forget(accountId: string): void {
      counts.delete(accountId);
    },
    async consume(accountId: string): Promise<boolean> {
      const at = now();
      const minute = Math.floor(at / 60_000);
      if (minute !== window) {
        counts.clear();
        window = minute;
        clearTimeout(expiry);
        expire(at);
      }
      const count = counts.get(accountId) ?? 0;
      if (count >= limit) return false;
      counts.set(accountId, count + 1);
      return true;
    },
  });
};
